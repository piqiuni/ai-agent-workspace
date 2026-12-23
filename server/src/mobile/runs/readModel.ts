import type {
  JsonValue,
  StreamCursor,
  SubscribeParams,
} from "@sovrel/mobile-contracts";
import { MobileProtocolError } from "../protocol/errors.js";
import { BoundedReplayStream } from "../protocol/streams.js";
import type {
  MobileAuthContext,
  PersistentReplayStream,
  ReplayLogEntry,
  StreamResumeResolution,
} from "../protocol/types.js";
import {
  projectRunsSourceData,
  type MobileRunsSnapshotBody,
} from "./projection.js";
import { projectArtifactSourceData } from "./artifactProjection.js";
import {
  createGatewayMobileRunsSource,
} from "./source.js";
import {
  GatewayMobileRunsSourceError,
  type MobileRunsArtifactSnapshot,
  type MobileRunsDelegation,
  type MobileRunsSnapshot,
  type MobileRunsSource,
  type MobileRunsSwarm,
  type MobileRunsTask,
} from "./types.js";

export const MOBILE_RUNS_OVERVIEW_TOPIC = "runs.overview" as const;
export const MOBILE_RUNS_STREAM_ID = "runs.overview" as const;

const MAX_CACHED_STREAMS = 128;
const RUNS_REFRESH_MS = 10_000;
const MAX_DELTAS_PER_REFRESH = 64;

export interface MobileRunsReadModel {
  readRunsSnapshot(
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<MobileRunsSnapshot>;
  openRunsStream(
    params: SubscribeParams,
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<PersistentReplayStream>;
  readRunArtifacts(
    input: { readonly taskId: string; readonly sessionId: string },
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<MobileRunsArtifactSnapshot>;
}

interface RunsStreamState {
  readonly userId: string;
  readonly stream: BoundedReplayStream;
  exposed: PersistentReplayStream;
  latest: MobileRunsSnapshotBody;
  lastRefreshedAt: number;
  lastUsedAt: number;
  refreshPromise: Promise<void> | null;
}

export interface GatewayMobileRunsReadModelOptions {
  readonly source?: MobileRunsSource;
  readonly now?: () => number;
  readonly refreshMs?: number;
  readonly maxCachedStreams?: number;
  readonly randomUUID?: () => string;
  readonly streamLimits?: {
    readonly maxReplayEvents?: number;
    readonly maxReplayBytes?: number;
    readonly maxSnapshotPageBytes?: number;
  };
}

export class GatewayMobileRunsReadModel implements MobileRunsReadModel {
  private readonly source: MobileRunsSource;
  private readonly now: () => number;
  private readonly refreshMs: number;
  private readonly maxCachedStreams: number;
  private readonly randomUUID?: () => string;
  private readonly streamLimits: GatewayMobileRunsReadModelOptions["streamLimits"];
  private readonly streams = new Map<string, RunsStreamState>();

  constructor(options: GatewayMobileRunsReadModelOptions = {}) {
    this.source = options.source ?? createGatewayMobileRunsSource();
    this.now = options.now ?? Date.now;
    this.refreshMs = options.refreshMs ?? RUNS_REFRESH_MS;
    this.maxCachedStreams = Math.max(1, options.maxCachedStreams ?? MAX_CACHED_STREAMS);
    this.randomUUID = options.randomUUID;
    this.streamLimits = options.streamLimits;
  }

  async readRunsSnapshot(
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<MobileRunsSnapshot> {
    assertAuth(auth, signal);
    assertGrant(auth, "tasks.read");
    const state = await this.refreshState(auth, signal, true);
    return snapshotFromState(state);
  }

  async openRunsStream(
    params: SubscribeParams,
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<PersistentReplayStream> {
    assertAuth(auth, signal);
    assertGrant(auth, "tasks.read");
    if (params.topic !== MOBILE_RUNS_OVERVIEW_TOPIC) {
      throw conflict("mobile.error.unsupported_stream_topic");
    }
    const state = await this.refreshState(auth, signal, true);
    return state.exposed;
  }

  async readRunArtifacts(
    input: { readonly taskId: string; readonly sessionId: string },
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<MobileRunsArtifactSnapshot> {
    assertAuth(auth, signal);
    assertGrant(auth, "transcripts.read");
    try {
      const raw = await this.source.readArtifacts(
        auth.userId,
        input,
        auth.grants,
        signal,
      );
      signal.throwIfAborted();
      return projectArtifactSourceData(raw, input.sessionId);
    } catch (error) {
      if (signal.aborted) throw deadlineExceeded();
      throw mapSourceError(error);
    }
  }

  private async loadRuns(
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<MobileRunsSnapshotBody> {
    try {
      const raw = await this.source.readRuns(auth.userId, auth.grants, signal);
      signal.throwIfAborted();
      return projectRunsSourceData(raw, this.now());
    } catch (error) {
      if (signal.aborted) throw deadlineExceeded();
      throw mapSourceError(error);
    }
  }

  private async refreshState(
    auth: MobileAuthContext,
    signal: AbortSignal,
    force: boolean,
  ): Promise<RunsStreamState> {
    let state = this.streams.get(auth.userId);
    if (state) {
      const current = state;
      current.lastUsedAt = this.now();
      if (!force && this.now() - current.lastRefreshedAt < this.refreshMs) return current;
      if (current.refreshPromise) {
        await current.refreshPromise;
        return current;
      }
      current.refreshPromise = this.applyRefresh(current, auth, signal).finally(() => {
        current.refreshPromise = null;
      });
      await current.refreshPromise;
      return current;
    }
    const latest = await this.loadRuns(auth, signal);
    const stream = this.createStream([latest as unknown as JsonValue]);
    state = {
      userId: auth.userId,
      stream,
      exposed: undefined as unknown as PersistentReplayStream,
      latest,
      lastRefreshedAt: this.now(),
      lastUsedAt: this.now(),
      refreshPromise: null,
    };
    state.exposed = this.withPolling(
      stream,
      () => this.refreshState(
        { ...auth, grants: Object.freeze([...auth.grants]) },
        new AbortController().signal,
        true,
      ).then(() => undefined),
      this.refreshMs,
    );
    this.rememberStream(auth.userId, state);
    return state;
  }

  private async applyRefresh(
    state: RunsStreamState,
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<void> {
    const next = await this.loadRuns(auth, signal);
    const previousTasks = new Map(state.latest.tasks.map((task) => [task.id, task]));
    const nextTasks = new Map(next.tasks.map((task) => [task.id, task]));
    const previousDelegations = new Map(
      state.latest.delegations.map((item) => [item.id, item]),
    );
    const nextDelegations = new Map(next.delegations.map((item) => [item.id, item]));
    const previousSwarms = new Map(
      state.latest.swarms.map((item) => [item.conversationId, item]),
    );
    const nextSwarms = new Map(next.swarms.map((item) => [item.conversationId, item]));
    const resetRequired =
      JSON.stringify(next.capabilities) !== JSON.stringify(state.latest.capabilities) ||
      [...previousTasks.keys()].some((id) => !nextTasks.has(id)) ||
      [...previousDelegations.keys()].some((id) => !nextDelegations.has(id)) ||
      [...previousSwarms.keys()].some((id) => !nextSwarms.has(id));
    if (resetRequired) {
      state.stream.resetSnapshot([next as unknown as JsonValue]);
      state.latest = next;
      state.lastRefreshedAt = this.now();
      return;
    }
    const deltas: JsonValue[] = [];
    for (const [id, task] of nextTasks) {
      const previous = previousTasks.get(id);
      if (!previous || JSON.stringify(previous) !== JSON.stringify(task)) {
        deltas.push({
          type: "runs.task.upsert",
          task: task as unknown as JsonValue,
        });
      }
    }
    for (const [id, delegation] of nextDelegations) {
      const previous = previousDelegations.get(id);
      if (!previous || JSON.stringify(previous) !== JSON.stringify(delegation)) {
        deltas.push({
          type: "runs.delegation.upsert",
          delegation: delegation as unknown as JsonValue,
        });
      }
    }
    for (const [id, swarm] of nextSwarms) {
      const previous = previousSwarms.get(id);
      if (!previous || JSON.stringify(previous) !== JSON.stringify(swarm)) {
        deltas.push({
          type: "runs.swarm.upsert",
          swarm: swarm as unknown as JsonValue,
        });
      }
    }
    if (deltas.length > MAX_DELTAS_PER_REFRESH) {
      state.stream.resetSnapshot([next as unknown as JsonValue]);
    } else {
      for (const delta of deltas) state.stream.appendDelta(delta);
    }
    state.latest = next;
    state.lastRefreshedAt = this.now();
  }

  private createStream(snapshotPages: readonly JsonValue[]): BoundedReplayStream {
    return new BoundedReplayStream({
      streamId: MOBILE_RUNS_STREAM_ID,
      topic: MOBILE_RUNS_OVERVIEW_TOPIC,
      ...(this.randomUUID ? { randomUUID: this.randomUUID } : {}),
      ...this.streamLimits,
      snapshotPages,
    });
  }

  private withPolling(
    stream: BoundedReplayStream,
    refresh: () => Promise<void>,
    intervalMs: number,
  ): PersistentReplayStream {
    let listenerCount = 0;
    let timer: NodeJS.Timeout | null = null;
    let inFlight = false;
    const stop = (): void => {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
    };
    const start = (): void => {
      if (timer || intervalMs <= 0) return;
      timer = setInterval(() => {
        if (inFlight) return;
        inFlight = true;
        void refresh().catch(() => {}).finally(() => {
          inFlight = false;
        });
      }, intervalMs);
      timer.unref?.();
    };
    return {
      get topic() {
        return stream.topic;
      },
      get streamId() {
        return stream.streamId;
      },
      get target() {
        return stream.target;
      },
      get limits() {
        return stream.limits;
      },
      currentCursor: () => stream.currentCursor(),
      snapshotPages: (pageLimit?: number) => stream.snapshotPages(pageLimit),
      resolveResume: (fromCursor?: StreamCursor): StreamResumeResolution =>
        stream.resolveResume(fromCursor),
      entryAt: (seq: number): ReplayLogEntry | undefined => stream.entryAt(seq),
      subscribe: (listener: () => void) => {
        const unsubscribe = stream.subscribe(listener);
        listenerCount += 1;
        start();
        return () => {
          unsubscribe();
          listenerCount = Math.max(0, listenerCount - 1);
          if (listenerCount === 0) stop();
        };
      },
      appendDelta: (delta: JsonValue) => stream.appendDelta(delta),
      resetSnapshot: (pages: readonly JsonValue[]) => stream.resetSnapshot(pages),
    };
  }

  private rememberStream(userId: string, state: RunsStreamState): void {
    this.streams.set(userId, state);
    while (this.streams.size > this.maxCachedStreams) {
      const oldest = [...this.streams.entries()].sort(
        (left, right) => left[1].lastUsedAt - right[1].lastUsedAt,
      )[0];
      if (!oldest) break;
      this.streams.delete(oldest[0]);
    }
  }
}

function snapshotFromState(state: RunsStreamState): MobileRunsSnapshot {
  const cursor = state.stream.currentCursor();
  return Object.freeze({
    epoch: cursor.epoch,
    sequence: cursor.seq,
    ...state.latest,
  });
}

function assertAuth(auth: MobileAuthContext, signal: AbortSignal): void {
  if (!auth.userId || !auth.deviceId) {
    throw new MobileProtocolError({
      code: "unauthenticated",
      messageKey: "mobile.error.unauthenticated",
      safeToRetrySameOperation: false,
    });
  }
  try {
    signal.throwIfAborted();
  } catch {
    throw deadlineExceeded();
  }
}

function assertGrant(auth: MobileAuthContext, capability: string): void {
  if (auth.grants.includes(capability)) return;
  throw new MobileProtocolError({
    code: "forbidden",
    messageKey: "mobile.error.forbidden",
    safeToRetrySameOperation: false,
  });
}

function mapSourceError(error: unknown): MobileProtocolError {
  if (error instanceof MobileProtocolError) return error;
  if (error instanceof GatewayMobileRunsSourceError) {
    if (error.code === "not_found") return notFound();
    if (error.code === "invalid") {
      return new MobileProtocolError({
        code: "invalid_params",
        messageKey: "mobile.error.invalid_params",
        safeToRetrySameOperation: true,
      });
    }
    if (error.code === "conflict") return conflict("mobile.error.run_artifact_scope_mismatch");
  }
  if (error instanceof Error && /abort|deadline|cancel/i.test(error.name)) {
    return deadlineExceeded();
  }
  return new MobileProtocolError({
    code: "upstream_failed",
    messageKey: "mobile.error.upstream_failed",
    safeToRetrySameOperation: false,
  });
}

function deadlineExceeded(): MobileProtocolError {
  return new MobileProtocolError({
    code: "deadline_exceeded",
    messageKey: "mobile.error.deadline_exceeded",
    safeToRetrySameOperation: true,
  });
}

function notFound(): MobileProtocolError {
  return new MobileProtocolError({
    code: "not_found",
    messageKey: "mobile.error.not_found",
    safeToRetrySameOperation: false,
  });
}

function conflict(messageKey: string): MobileProtocolError {
  return new MobileProtocolError({
    code: "conflict",
    messageKey,
    safeToRetrySameOperation: false,
  });
}

export type {
  MobileRunsDelegation,
  MobileRunsSwarm,
  MobileRunsTask,
};
