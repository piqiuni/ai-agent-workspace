import {
  type JsonValue,
  type StreamCursor,
  type SubscribeParams,
} from "@sovrel/mobile-contracts";
import { ClaudeTranscriptError } from "../../claude.js";
import { LocalAgySessionError } from "../../sessions/localAgySessions.js";
import { BoundedReplayStream } from "./streams.js";
import {
  MOBILE_SESSION_TRANSCRIPT_TOPIC,
  MOBILE_WORK_OVERVIEW_TOPIC,
  type MobileSessionHistoryInput,
  type MobileSessionListInput,
  type MobileSessionListResult,
  type MobileSessionReadModel,
  type MobileSessionSnapshotInput,
  type MobileSessionSummary,
  type MobileSessionTranscriptHistoryPage,
  type MobileSessionTranscriptItem,
  type MobileSessionTranscriptSnapshot,
  type MobileWorkAttentionItem,
  type MobileWorkHostGroup,
  type MobileWorkSessionSummary,
  type MobileWorkSnapshot,
  type MobileWorkWorkspaceSummary,
} from "./sessionAdapter.js";
import { MobileProtocolError } from "./errors.js";
import {
  createGatewayMobileSessionSource,
  GatewaySessionSourceError,
  type GatewayMobileSessionSource,
} from "./gatewaySessionSource.js";
import {
  gatewaySessionId,
  mobileSessionStreamId,
  MOBILE_TRANSCRIPT_INITIAL_ITEMS,
  MOBILE_TRANSCRIPT_PAGE_MAX_BYTES,
  projectGatewayWorkSnapshot,
  projectTranscriptItems,
} from "./sessionProjection.js";
import type {
  MobileAuthContext,
  PersistentReplayStream,
  ReplayLogEntry,
  StreamResumeResolution,
} from "./types.js";

const MAX_CACHED_STREAMS = 128;
const WORK_REFRESH_MS = 10_000;
const TRANSCRIPT_REFRESH_MS = 3_000;
const TRANSCRIPT_SOURCE_TURNS = 500;
const MAX_DELTAS_PER_REFRESH = 64;
const WORK_STREAM_ID = "work.overview";
const PAGE_TOKEN_VERSION = 1;

export interface GatewayMobileSessionReadModelOptions {
  readonly source?: GatewayMobileSessionSource;
  readonly now?: () => number;
  readonly workRefreshMs?: number;
  readonly transcriptRefreshMs?: number;
  readonly maxCachedStreams?: number;
  readonly randomUUID?: () => string;
  readonly streamLimits?: {
    readonly maxReplayEvents?: number;
    readonly maxReplayBytes?: number;
    readonly maxSnapshotPageBytes?: number;
  };
}

interface WorkBody {
  readonly hosts: readonly MobileWorkHostGroup[];
  readonly attention: readonly MobileWorkAttentionItem[];
}

interface WorkStreamState {
  readonly userId: string;
  readonly stream: BoundedReplayStream;
  exposed: PersistentReplayStream;
  latest: WorkBody;
  lastRefreshedAt: number;
  lastUsedAt: number;
  refreshPromise: Promise<void> | null;
}

interface TranscriptStreamState {
  readonly userId: string;
  readonly sessionId: string;
  readonly stream: BoundedReplayStream;
  exposed: PersistentReplayStream;
  allItems: readonly MobileSessionTranscriptItem[];
  lastRefreshedAt: number;
  lastUsedAt: number;
  refreshPromise: Promise<void> | null;
}

interface WorkSessionLocation {
  readonly hostId: string;
  readonly workspaceId: string;
  readonly session: MobileWorkSessionSummary;
}

export class GatewayMobileSessionReadModel implements MobileSessionReadModel {
  private readonly source: GatewayMobileSessionSource;
  private readonly now: () => number;
  private readonly workRefreshMs: number;
  private readonly transcriptRefreshMs: number;
  private readonly maxCachedStreams: number;
  private readonly randomUUID?: () => string;
  private readonly streamLimits: GatewayMobileSessionReadModelOptions["streamLimits"];
  private readonly workStreams = new Map<string, WorkStreamState>();
  private readonly transcriptStreams = new Map<string, TranscriptStreamState>();

  constructor(options: GatewayMobileSessionReadModelOptions = {}) {
    this.source = options.source ?? createGatewayMobileSessionSource();
    this.now = options.now ?? Date.now;
    this.workRefreshMs = options.workRefreshMs ?? WORK_REFRESH_MS;
    this.transcriptRefreshMs = options.transcriptRefreshMs ?? TRANSCRIPT_REFRESH_MS;
    this.maxCachedStreams = Math.max(1, options.maxCachedStreams ?? MAX_CACHED_STREAMS);
    this.randomUUID = options.randomUUID;
    this.streamLimits = options.streamLimits;
  }

  async listSessions(
    input: MobileSessionListInput,
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<MobileSessionListResult> {
    assertAuth(auth, signal);
    const raw = await this.loadWork(auth.userId, signal);
    const snapshot = projectGatewayWorkSnapshot(raw, this.now());
    const updatedAtById = new Map(
      raw.sessions.map((session) => [
        gatewaySessionId(session.hostId, session.provider, session.nativeId),
        normalizeEpochMs(session.updatedAt),
      ]),
    );
    const query = (input.query ?? "").trim().toLocaleLowerCase();
    const all = flattenSessions(snapshot.hosts)
      .map((session) => ({
        session,
        updatedAt: updatedAtById.get(session.id) ?? 0,
      }))
      .filter(({ session }) => {
        if (!query) return true;
        return [
          session.title,
          session.providerLabel,
          session.modelLabel,
          session.workspaceName,
          session.hostName,
        ].some((value) => value.toLocaleLowerCase().includes(query));
      })
      .sort((left, right) => right.updatedAt - left.updatedAt || left.session.id.localeCompare(right.session.id));
    const offset = decodeOffset(input.cursor);
    const page = all.slice(offset, offset + input.limit);
    const nextOffset = offset + page.length;
    return {
      sessions: Object.freeze(page.map(({ session, updatedAt }) =>
        Object.freeze({
          id: session.id,
          title: session.title,
          provider: session.provider,
          status: listStatus(session.status),
          workspaceLabel: `${session.hostName} · ${session.workspaceName}`,
          updatedAt,
        }),
      )),
      ...(nextOffset < all.length ? { nextPageToken: encodeOffset(nextOffset) } : {}),
    };
  }

  async readWorkSnapshot(
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<MobileWorkSnapshot> {
    assertAuth(auth, signal);
    const state = await this.refreshWorkState(auth.userId, signal, true);
    return workSnapshotFromState(state);
  }

  async openWorkStream(
    params: SubscribeParams,
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<PersistentReplayStream> {
    assertAuth(auth, signal);
    if (params.topic !== MOBILE_WORK_OVERVIEW_TOPIC) {
      throw conflict("mobile.error.unsupported_stream_topic");
    }
    const state = await this.refreshWorkState(auth.userId, signal, true);
    return state.exposed;
  }

  async readTranscriptSnapshot(
    input: MobileSessionSnapshotInput,
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<MobileSessionTranscriptSnapshot> {
    assertAuth(auth, signal);
    const state = await this.refreshTranscriptState(auth.userId, input.sessionId, signal, true);
    const current = state.stream.currentCursor();
    const page = transcriptWindow(state.allItems, input.sessionId, state.allItems.length);
    return {
      sessionId: input.sessionId,
      cursor: current,
      items: page.items,
      olderPageToken: page.olderPageToken,
    };
  }

  async readTranscriptHistory(
    input: MobileSessionHistoryInput,
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<MobileSessionTranscriptHistoryPage> {
    assertAuth(auth, signal);
    const end = decodePageToken(input.pageToken, input.sessionId);
    const state = await this.ensureTranscriptState(auth.userId, input.sessionId, signal);
    if (end > state.allItems.length) throw pageTokenExpired();
    const page = transcriptWindow(state.allItems, input.sessionId, end);
    return {
      sessionId: input.sessionId,
      items: page.items,
      olderPageToken: page.olderPageToken,
    };
  }

  async openTranscriptStream(
    params: SubscribeParams,
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<PersistentReplayStream> {
    assertAuth(auth, signal);
    if (
      params.topic !== MOBILE_SESSION_TRANSCRIPT_TOPIC ||
      !params.target ||
      params.target.kind !== "session"
    ) {
      throw conflict("mobile.error.unsupported_stream_topic");
    }
    const state = await this.refreshTranscriptState(
      auth.userId,
      params.target.id,
      signal,
      true,
    );
    return state.exposed;
  }

  private async loadWork(
    userId: string,
    signal: AbortSignal,
  ): Promise<Awaited<ReturnType<GatewayMobileSessionSource["listWork"]>>> {
    try {
      const data = await this.source.listWork(userId, signal);
      signal.throwIfAborted();
      return data;
    } catch (error) {
      throw mapSourceError(error);
    }
  }

  private async refreshWorkState(
    userId: string,
    signal: AbortSignal,
    force: boolean,
  ): Promise<WorkStreamState> {
    let state = this.workStreams.get(userId);
    if (state) {
      const current = state;
      current.lastUsedAt = this.now();
      if (!force && this.now() - current.lastRefreshedAt < this.workRefreshMs) return current;
      if (current.refreshPromise) {
        await current.refreshPromise;
        return current;
      }
      current.refreshPromise = this.applyWorkRefresh(current, userId, signal).finally(() => {
        current.refreshPromise = null;
      });
      await current.refreshPromise;
      return current;
    }
    const raw = await this.loadWork(userId, signal);
    const body = projectGatewayWorkSnapshot(raw, this.now());
    const stream = this.createStream({
      streamId: WORK_STREAM_ID,
      topic: MOBILE_WORK_OVERVIEW_TOPIC,
      snapshotPages: [body as unknown as JsonValue],
    });
    state = {
      userId,
      stream,
      exposed: undefined as unknown as PersistentReplayStream,
      latest: body,
      lastRefreshedAt: this.now(),
      lastUsedAt: this.now(),
      refreshPromise: null,
    };
    state.exposed = this.withPolling(stream, () =>
      this.refreshWorkState(userId, new AbortController().signal, true).then(() => undefined),
      this.workRefreshMs,
    );
    this.rememberStream(this.workStreams, userId, state);
    return state;
  }

  private async applyWorkRefresh(
    state: WorkStreamState,
    userId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const raw = await this.loadWork(userId, signal);
    const next = projectGatewayWorkSnapshot(raw, this.now());
    if (structureSignature(next.hosts) !== structureSignature(state.latest.hosts)) {
      state.stream.resetSnapshot([next as unknown as JsonValue]);
      state.latest = next;
      state.lastRefreshedAt = this.now();
      return;
    }
    const previousSessions = sessionLocationMap(state.latest.hosts);
    const nextSessions = sessionLocationMap(next.hosts);
    const deltas: JsonValue[] = [];
    for (const [id, previous] of previousSessions) {
      if (!nextSessions.has(id)) {
        deltas.push({ type: "session.remove", sessionId: id });
      }
    }
    for (const [id, location] of nextSessions) {
      const previous = previousSessions.get(id);
      if (previous && JSON.stringify(previous.session) === JSON.stringify(location.session)) {
        continue;
      }
      deltas.push({
        type: "session.upsert",
        hostId: location.hostId,
        workspaceId: location.workspaceId,
        session: location.session as unknown as JsonValue,
      });
    }
    const previousAttention = new Map(state.latest.attention.map((item) => [item.id, item]));
    const nextAttention = new Map(next.attention.map((item) => [item.id, item]));
    for (const id of previousAttention.keys()) {
      if (!nextAttention.has(id)) deltas.push({ type: "attention.remove", attentionId: id });
    }
    for (const [id, item] of nextAttention) {
      const previous = previousAttention.get(id);
      if (!previous || JSON.stringify(previous) !== JSON.stringify(item)) {
        deltas.push({ type: "attention.upsert", item: item as unknown as JsonValue });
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

  private async ensureTranscriptState(
    userId: string,
    sessionId: string,
    signal: AbortSignal,
  ): Promise<TranscriptStreamState> {
    const key = `${userId}\u0000${sessionId}`;
    const existing = this.transcriptStreams.get(key);
    if (existing) {
      existing.lastUsedAt = this.now();
      return existing;
    }
    return this.refreshTranscriptState(userId, sessionId, signal, true);
  }

  private async refreshTranscriptState(
    userId: string,
    sessionId: string,
    signal: AbortSignal,
    force: boolean,
  ): Promise<TranscriptStreamState> {
    const key = `${userId}\u0000${sessionId}`;
    let state = this.transcriptStreams.get(key);
    if (state) {
      const current = state;
      current.lastUsedAt = this.now();
      if (!force && this.now() - current.lastRefreshedAt < this.transcriptRefreshMs) return current;
      if (current.refreshPromise) {
        await current.refreshPromise;
        return current;
      }
      current.refreshPromise = this.applyTranscriptRefresh(current, userId, sessionId, signal).finally(() => {
        current.refreshPromise = null;
      });
      await current.refreshPromise;
      return current;
    }
    const items = await this.loadTranscriptItems(userId, sessionId, signal);
    const page = transcriptWindow(items, sessionId, items.length);
    const stream = this.createStream({
      streamId: mobileSessionStreamId(sessionId),
      topic: MOBILE_SESSION_TRANSCRIPT_TOPIC,
      target: { kind: "session", id: sessionId },
      snapshotPages: [{
        sessionId,
        items: page.items as unknown as JsonValue,
        olderPageToken: page.olderPageToken,
      }],
    });
    state = {
      userId,
      sessionId,
      stream,
      exposed: undefined as unknown as PersistentReplayStream,
      allItems: items,
      lastRefreshedAt: this.now(),
      lastUsedAt: this.now(),
      refreshPromise: null,
    };
    state.exposed = this.withPolling(stream, () =>
      this.refreshTranscriptState(userId, sessionId, new AbortController().signal, true)
        .then(() => undefined),
      this.transcriptRefreshMs,
    );
    this.rememberStream(this.transcriptStreams, key, state);
    return state;
  }

  private async loadTranscriptItems(
    userId: string,
    sessionId: string,
    signal: AbortSignal,
  ): Promise<readonly MobileSessionTranscriptItem[]> {
    try {
      const result = await this.source.readTranscript(userId, sessionId, {
        turns: TRANSCRIPT_SOURCE_TURNS,
        signal,
      });
      signal.throwIfAborted();
      return projectTranscriptItems(result.turns, this.now()).items;
    } catch (error) {
      throw mapSourceError(error);
    }
  }

  private async applyTranscriptRefresh(
    state: TranscriptStreamState,
    userId: string,
    sessionId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const next = await this.loadTranscriptItems(userId, sessionId, signal);
    const previousById = new Map(state.allItems.map((item) => [item.id, item]));
    const nextById = new Map(next.map((item) => [item.id, item]));
    const deltas: JsonValue[] = [];
    for (const id of previousById.keys()) {
      if (!nextById.has(id)) deltas.push({ kind: "item.remove", itemId: id });
    }
    for (const item of next) {
      const previous = previousById.get(item.id);
      if (!previous || JSON.stringify(previous) !== JSON.stringify(item)) {
        deltas.push({ kind: "item.upsert", item: item as unknown as JsonValue });
      }
    }
    if (deltas.length > MAX_DELTAS_PER_REFRESH) {
      const page = transcriptWindow(next, sessionId, next.length);
      state.stream.resetSnapshot([{
        sessionId,
        items: page.items as unknown as JsonValue,
        olderPageToken: page.olderPageToken,
      }]);
    } else {
      for (const delta of deltas) state.stream.appendDelta(delta);
    }
    state.allItems = next;
    state.lastRefreshedAt = this.now();
  }

  private createStream(options: {
    readonly streamId: string;
    readonly topic: string;
    readonly target?: { readonly kind: string; readonly id: string };
    readonly snapshotPages: readonly JsonValue[];
  }): BoundedReplayStream {
    return new BoundedReplayStream({
      ...options,
      ...(this.randomUUID ? { randomUUID: this.randomUUID } : {}),
      ...this.streamLimits,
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

  private rememberStream<T extends { readonly lastUsedAt: number }>(
    map: Map<string, T>,
    key: string,
    state: T,
  ): void {
    map.set(key, state);
    while (map.size > this.maxCachedStreams) {
      const oldest = [...map.entries()].sort(
        (left, right) => left[1].lastUsedAt - right[1].lastUsedAt,
      )[0];
      if (!oldest) break;
      map.delete(oldest[0]);
    }
  }
}

function workSnapshotFromState(state: WorkStreamState): MobileWorkSnapshot {
  const cursor = state.stream.currentCursor();
  return {
    streamId: cursor.streamId,
    epoch: cursor.epoch,
    seq: cursor.seq,
    hosts: state.latest.hosts,
    attention: state.latest.attention,
  };
}

function flattenSessions(hosts: readonly MobileWorkHostGroup[]): MobileWorkSessionSummary[] {
  return hosts.flatMap((host) =>
    host.workspaces.flatMap((workspace) => workspace.sessions),
  );
}

function sessionLocationMap(
  hosts: readonly MobileWorkHostGroup[],
): Map<string, WorkSessionLocation> {
  const map = new Map<string, WorkSessionLocation>();
  for (const host of hosts) {
    for (const workspace of host.workspaces) {
      for (const session of workspace.sessions) {
        map.set(session.id, {
          hostId: host.id,
          workspaceId: workspace.id,
          session,
        });
      }
    }
  }
  return map;
}

function structureSignature(hosts: readonly MobileWorkHostGroup[]): string {
  return JSON.stringify(hosts.map((host) => ({
    id: host.id,
    name: host.name,
    health: host.health,
    workspaces: host.workspaces.map((workspace: MobileWorkWorkspaceSummary) => ({
      id: workspace.id,
      name: workspace.name,
      kind: workspace.kind,
      branchLabel: workspace.branchLabel ?? null,
    })),
  })));
}

function transcriptWindow(
  items: readonly MobileSessionTranscriptItem[],
  sessionId: string,
  end: number,
): {
  readonly items: readonly MobileSessionTranscriptItem[];
  readonly olderPageToken: string | null;
} {
  let start = end;
  let selected: MobileSessionTranscriptItem[] = [];
  for (
    let index = end - 1;
    index >= 0 && selected.length < MOBILE_TRANSCRIPT_INITIAL_ITEMS;
    index -= 1
  ) {
    const candidate = [items[index]!, ...selected];
    const bytes = Buffer.byteLength(
      JSON.stringify({ sessionId, items: candidate, olderPageToken: null }),
      "utf8",
    );
    if (bytes > MOBILE_TRANSCRIPT_PAGE_MAX_BYTES) {
      if (selected.length === 0) {
        selected = candidate;
        start = index;
      }
      break;
    }
    selected = candidate;
    start = index;
  }
  return {
    items: Object.freeze(selected),
    olderPageToken: start > 0 ? encodePageToken(sessionId, start) : null,
  };
}

function listStatus(
  status: MobileWorkSessionSummary["status"],
): MobileSessionSummary["status"] {
  return status === "completed" || status === "outcome-unknown" ? "idle" : status;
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
    throw new MobileProtocolError({
      code: "deadline_exceeded",
      messageKey: "mobile.error.deadline_exceeded",
      safeToRetrySameOperation: true,
    });
  }
}

function mapSourceError(error: unknown): MobileProtocolError {
  if (error instanceof MobileProtocolError) return error;
  if (error instanceof GatewaySessionSourceError) {
    if (error.code === "not_found") return notFound();
    if (error.code === "invalid") {
      return new MobileProtocolError({
        code: "invalid_params",
        messageKey: "mobile.error.invalid_params",
        safeToRetrySameOperation: true,
      });
    }
    return upstreamFailed();
  }
  if (error instanceof ClaudeTranscriptError || error instanceof LocalAgySessionError) {
    if (error.status === 404) return notFound();
    if (error.status === 400) {
      return new MobileProtocolError({
        code: "invalid_params",
        messageKey: "mobile.error.invalid_params",
        safeToRetrySameOperation: true,
      });
    }
    return upstreamFailed();
  }
  if (error instanceof Error && /abort|deadline|cancel/i.test(error.name)) {
    return new MobileProtocolError({
      code: "deadline_exceeded",
      messageKey: "mobile.error.deadline_exceeded",
      safeToRetrySameOperation: true,
    });
  }
  return upstreamFailed();
}

function notFound(): MobileProtocolError {
  return new MobileProtocolError({
    code: "not_found",
    messageKey: "mobile.error.not_found",
    safeToRetrySameOperation: false,
  });
}

function upstreamFailed(): MobileProtocolError {
  return new MobileProtocolError({
    code: "upstream_failed",
    messageKey: "mobile.error.upstream_failed",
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

function pageTokenExpired(): MobileProtocolError {
  return new MobileProtocolError({
    code: "page_token_expired",
    messageKey: "mobile.error.page_token_expired",
    safeToRetrySameOperation: true,
  });
}

function encodeOffset(offset: number): string {
  return Buffer.from(JSON.stringify({ v: 1, offset }), "utf8").toString("base64url");
}

function decodeOffset(token: string | undefined): number {
  if (!token) return 0;
  try {
    const parsed = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as {
      v?: unknown;
      offset?: unknown;
    };
    if (
      parsed.v !== 1 ||
      !Number.isSafeInteger(parsed.offset) ||
      Number(parsed.offset) < 0
    ) {
      throw new Error("invalid offset");
    }
    return Number(parsed.offset);
  } catch {
    throw pageTokenExpired();
  }
}

function encodePageToken(sessionId: string, endIndex: number): string {
  return Buffer.from(JSON.stringify({
    v: PAGE_TOKEN_VERSION,
    sessionId,
    endIndex,
  }), "utf8").toString("base64url");
}

function decodePageToken(token: string, sessionId: string): number {
  try {
    const parsed = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as {
      v?: unknown;
      sessionId?: unknown;
      endIndex?: unknown;
    };
    if (
      parsed.v !== PAGE_TOKEN_VERSION ||
      parsed.sessionId !== sessionId ||
      !Number.isSafeInteger(parsed.endIndex) ||
      Number(parsed.endIndex) < 0
    ) {
      throw new Error("invalid page token");
    }
    return Number(parsed.endIndex);
  } catch {
    throw pageTokenExpired();
  }
}

function normalizeEpochMs(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return parsed < 1e11 ? Math.round(parsed * 1000) : Math.round(parsed);
}
