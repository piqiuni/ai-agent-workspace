import crypto from "node:crypto";
import { InputWriteError } from "../../codexInput.js";
import type { ObservedCodexEvent } from "../../codexProtocolObserver.js";
import type { HostRow } from "../../db.js";
import type { Notification, ServerRequest } from "../../rpc/transport.js";
import type { PendingRequest, RequestResponseOutcome } from "../../rpc/host-connection.js";
import {
  TurnLeaseBusyError,
  turnLeaseCoordinator,
  turnLeaseKey,
  type TurnLeaseCoordinator,
} from "../../sessions/turnLease.js";
import { recordSpeedEvent } from "../../usage/speedTracker.js";
import { notifySessionUsageChanged } from "../../usage/sync.js";
import {
  emitEphemeralEvent,
  isTerminalTurnNotification,
  recordEphemeralNotificationMetrics,
  setEphemeralObservedForwarder,
  subscribeEphemeralCodexEvents,
  terminalTurnStatus,
} from "./ephemeralEvents.js";
import {
  DEFAULT_GRACEFUL_EXIT_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  EphemeralStdioClient,
  spawnAndInitializeEphemeralClient,
  type EphemeralCodexSpawnFn,
  type EphemeralSpawnConfig,
} from "./ephemeralStdio.js";
import { inspectLocalCodexExternalBusy } from "./writerLock.js";
import {
  codexRuntimePermissionFromPolicy,
  preflightCodexCommandRunner,
} from "./commandRunnerCapability.js";

export {
  setEphemeralObservedForwarder,
  subscribeEphemeralCodexEvents,
  type EphemeralCodexSpawnFn,
};

const DEFAULT_INTERRUPT_EXIT_TIMEOUT_MS = 5_000;
const DEFAULT_PENDING_THREAD_IDLE_MS = 120_000;

export interface EphemeralCodexRuntime extends EphemeralSpawnConfig {
  leaseCoordinator?: TurnLeaseCoordinator;
  inspectExternalBusy?: typeof inspectLocalCodexExternalBusy;
  interruptExitTimeoutMs?: number;
  requestTimeoutMs?: number;
  commandRunnerPreflightTimeoutMs?: number;
  pendingThreadIdleMs?: number;
  onObservedNotification?: (userId: string, hostId: string, observed: ObservedCodexEvent) => void;
}

export interface EphemeralTurnStartOptions {
  userId: string;
  host: HostRow;
  threadId: string;
  clientId: string;
  items: unknown[];
  mode?: string;
  hasAttachments?: boolean;
  model?: string | null;
  effort?: string | null;
  approvalPolicy?: string;
  sandboxPolicy?: Record<string, unknown>;
  cwd?: string | null;
  dispatch?: <T>(operation: () => Promise<T>) => Promise<T>;
  beforeWrite?: () => void;
  runtime?: EphemeralCodexRuntime;
}

export interface EphemeralTurnStartResult {
  mode: "start" | "steer" | "queue";
  turnId: string | null;
  queued?: boolean;
}

interface QueuedFollowUp {
  clientId: string;
  turnParams: Record<string, unknown>;
  model: string | null;
  beforeWrite?: () => void;
}

interface EphemeralPendingRequestEntry {
  request: PendingRequest;
  nativeId: ServerRequest["id"];
  worker: EphemeralCodexWorker;
}

interface PendingNewThreadEntry {
  userId: string;
  host: HostRow;
  threadId: string;
  leaseKey: string;
  client: EphemeralStdioClient;
  idleTimer: NodeJS.Timeout;
  runtime: EphemeralCodexRuntime;
}

const activeWorkers = new Map<string, EphemeralCodexWorker>();
const pendingNewThreads = new Map<string, PendingNewThreadEntry>();
const ephemeralPendingRequests = new Map<string, EphemeralPendingRequestEntry>();

export function listEphemeralPendingRequests(
  userId: string,
  hostId: string,
  threadId?: string,
): PendingRequest[] {
  const out: PendingRequest[] = [];
  for (const entry of ephemeralPendingRequests.values()) {
    if (entry.request.userId !== userId || entry.request.hostId !== hostId) continue;
    if (threadId && String(entry.request.params.threadId ?? "") !== threadId) continue;
    if (entry.worker.client.closed) continue;
    out.push(entry.request);
  }
  return out;
}

export function respondEphemeralRequest(
  userId: string,
  hostId: string,
  requestId: string,
  result: unknown,
  expectedThreadId?: string,
): RequestResponseOutcome {
  const entry = ephemeralPendingRequests.get(requestId);
  if (!entry) return "stale";
  if (entry.request.userId !== userId || entry.request.hostId !== hostId) return "stale";
  if (expectedThreadId && String(entry.request.params.threadId ?? "") !== expectedThreadId) {
    return "stale";
  }
  if (entry.worker.client.closed) {
    entry.worker.invalidatePendingRequest(requestId);
    return "stale";
  }
  let outcome: RequestResponseOutcome = "accepted";
  try {
    entry.worker.client.respond(entry.nativeId, result);
    if (entry.worker.client.closed) outcome = "outcome_unknown";
  } catch {
    outcome = "outcome_unknown";
  } finally {
    entry.worker.invalidatePendingRequest(requestId);
  }
  return outcome;
}

class EphemeralCodexWorker {
  activeTurnId: string | null = null;
  model: string | null = null;
  interrupted = false;
  shuttingDown = false;
  readonly queuedMessages: QueuedFollowUp[] = [];
  private readonly pendingRequestIds = new Set<string>();
  private interruptTimer: NodeJS.Timeout | null = null;
  private finishPromise: Promise<void> | null = null;
  private readonly exitCompletionPromise: Promise<void>;
  private resolveExit!: () => void;
  private speedStopped = false;

  constructor(
    readonly userId: string,
    readonly host: HostRow,
    readonly threadId: string,
    readonly leaseKey: string,
    readonly leaseId: string,
    readonly client: EphemeralStdioClient,
    readonly leaseCoordinator: TurnLeaseCoordinator,
    readonly runtime: EphemeralCodexRuntime,
  ) {
    this.exitCompletionPromise = new Promise<void>((resolve) => {
      this.resolveExit = resolve;
    });
    client.onNotification = (notification) => this.handleNotification(notification);
    client.onServerRequest = (request) => this.handleServerRequest(request);
    client.onExit = () => {
      void this.finishAndExit();
    };
  }

  get exitPromise(): Promise<void> {
    return this.exitCompletionPromise;
  }

  private handleServerRequest(native: ServerRequest): void {
    if (this.shuttingDown || this.client.closed) return;
    const params: Record<string, unknown> = {
      ...native.params,
      threadId: String(native.params.threadId ?? this.threadId),
    };
    for (const id of [...this.pendingRequestIds]) {
      const existing = ephemeralPendingRequests.get(id);
      if (existing && existing.nativeId === native.id) this.invalidatePendingRequest(id);
    }
    const request: PendingRequest = {
      ...native,
      params,
      id: crypto.randomUUID(),
      hostId: this.host.id,
      userId: this.userId,
      at: Date.now(),
    };
    this.pendingRequestIds.add(request.id);
    ephemeralPendingRequests.set(request.id, { request, nativeId: native.id, worker: this });
    emitEphemeralEvent(this.userId, this.host.id, this.threadId, request);
  }

  invalidatePendingRequest(requestId: string): void {
    const entry = ephemeralPendingRequests.get(requestId);
    this.pendingRequestIds.delete(requestId);
    if (!entry) return;
    ephemeralPendingRequests.delete(requestId);
    emitEphemeralEvent(this.userId, this.host.id, this.threadId, {
      method: "hub/requestInvalidated",
      params: { requestId, threadId: this.threadId },
    });
  }

  private handleNotification(notification: Notification): void {
    const params: Record<string, unknown> = {
      ...notification.params,
      ...(notification.params.threadId ? {} : { threadId: this.threadId }),
    };
    const scoped: Notification = { method: notification.method, params };

    if (notification.method === "serverRequest/resolved") {
      const requestId = params.requestId;
      for (const id of [...this.pendingRequestIds]) {
        const entry = ephemeralPendingRequests.get(id);
        if (entry && entry.nativeId === requestId) this.invalidatePendingRequest(id);
      }
      return;
    }

    recordEphemeralNotificationMetrics({
      userId: this.userId,
      host: this.host,
      threadId: this.threadId,
      model: this.model,
      shuttingDown: this.shuttingDown,
      notification: scoped,
      onObserved: this.runtime.onObservedNotification,
      onTurnStarted: (turnId) => {
        this.activeTurnId = turnId;
        this.speedStopped = false;
      },
      onSpeedStopped: () => {
        this.speedStopped = true;
      },
    });
    emitEphemeralEvent(this.userId, this.host.id, this.threadId, scoped);
    if (isTerminalTurnNotification(scoped.method)) {
      this.handleTerminalTurn(scoped.method, params);
    }
  }

  private handleTerminalTurn(method: string, params: Record<string, unknown>): void {
    if (this.interruptTimer) {
      clearTimeout(this.interruptTimer);
      this.interruptTimer = null;
    }
    this.activeTurnId = null;
    const status = terminalTurnStatus(method, params);
    const aborted = this.interrupted || status === "interrupted";
    if (!aborted && this.queuedMessages.length > 0 && !this.shuttingDown) {
      const next = this.queuedMessages.shift()!;
      try {
        next.beforeWrite?.();
      } catch {
        this.queuedMessages.length = 0;
        void this.finishAndExit();
        return;
      }
      this.model = next.model ?? this.model;
      void this.client
        .request<{ turn?: { id?: string } }>(
          "turn/start",
          next.turnParams,
          this.runtime.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
        )
        .then((turn) => {
          this.activeTurnId = turn?.turn?.id ?? null;
        })
        .catch(() => {
          this.queuedMessages.length = 0;
          void this.finishAndExit();
        });
      return;
    }
    this.queuedMessages.length = 0;
    void this.finishAndExit();
  }

  scheduleInterruptFallback(): void {
    if (this.interruptTimer) clearTimeout(this.interruptTimer);
    this.interruptTimer = setTimeout(() => {
      this.interruptTimer = null;
      void this.finishAndExit();
    }, this.runtime.interruptExitTimeoutMs ?? DEFAULT_INTERRUPT_EXIT_TIMEOUT_MS);
  }

  finishAndExit(): Promise<void> {
    if (this.finishPromise) return this.finishPromise;
    this.shuttingDown = true;
    this.queuedMessages.length = 0;
    if (this.interruptTimer) {
      clearTimeout(this.interruptTimer);
      this.interruptTimer = null;
    }
    for (const id of [...this.pendingRequestIds]) {
      this.invalidatePendingRequest(id);
    }
    if (!this.speedStopped) {
      this.speedStopped = true;
      recordSpeedEvent({
        userId: this.userId,
        hostId: this.host.id,
        hostName: this.host.config.name,
        provider: "codex",
        sessionId: this.threadId,
        model: this.model,
        active: false,
      });
    }
    void notifySessionUsageChanged({
      userId: this.userId,
      hostId: this.host.id,
      provider: "codex",
      sessionId: this.threadId,
    });
    this.finishPromise = (async () => {
      try {
        await this.client.shutdownGracefully(
          this.runtime.gracefulExitTimeoutMs ?? DEFAULT_GRACEFUL_EXIT_TIMEOUT_MS,
        );
      } finally {
        if (activeWorkers.get(this.leaseKey) === this) activeWorkers.delete(this.leaseKey);
        this.leaseCoordinator.release(this.leaseKey, this.leaseId);
        this.resolveExit();
      }
    })();
    return this.finishPromise;
  }
}

export function isLocalCodexThreadHubOwned(
  hostId: string,
  threadId: string,
  leaseCoordinator: TurnLeaseCoordinator = turnLeaseCoordinator,
): boolean {
  const key = turnLeaseKey(hostId, threadId);
  return leaseCoordinator.isHubLeased(key) || pendingNewThreads.has(key);
}

export function hasActiveEphemeralCodexWorker(hostId: string, threadId: string): boolean {
  return activeWorkers.has(turnLeaseKey(hostId, threadId));
}

export async function waitForEphemeralCodexWorkerExit(
  hostId: string,
  threadId: string,
): Promise<void> {
  const worker = activeWorkers.get(turnLeaseKey(hostId, threadId));
  if (worker) await worker.exitPromise;
}

/**
 * Starts a brand-new local Codex thread inside an ephemeral stdio worker so
 * the long-lived local HostConnection never acquires or pins `<tid>.lock`.
 */
export async function startLocalEphemeralCodexThread(options: {
  userId: string;
  host: HostRow;
  params: Record<string, unknown>;
  runtime?: EphemeralCodexRuntime;
}): Promise<{ thread: unknown; sessionId: string }> {
  const runtime = options.runtime ?? {};
  const cwd = typeof options.params.cwd === "string" ? options.params.cwd : null;
  const client = await spawnAndInitializeEphemeralClient(options.host, cwd, runtime);
  try {
    const sandboxPolicy =
      options.params.sandboxPolicy
      && typeof options.params.sandboxPolicy === "object"
      && !Array.isArray(options.params.sandboxPolicy)
        ? options.params.sandboxPolicy as Record<string, unknown>
        : undefined;
    await preflightCodexCommandRunner({
      request: client,
      host: options.host,
      permission: codexRuntimePermissionFromPolicy(options.params.sandbox, sandboxPolicy),
      cwd,
      timeoutMs: runtime.commandRunnerPreflightTimeoutMs,
    });
    const result = await client.request<{ thread?: unknown }>(
      "thread/start",
      options.params,
      runtime.requestTimeoutMs ?? 90_000,
    );
    const thread = result?.thread;
    const sessionId = String((thread as Record<string, unknown> | undefined)?.id ?? "");
    if (!sessionId) throw new Error("Codex did not return a new thread ID");
    const key = turnLeaseKey(options.host.id, sessionId);
    const idleTimer = setTimeout(() => {
      const parked = pendingNewThreads.get(key);
      if (!parked || parked.client !== client) return;
      pendingNewThreads.delete(key);
      void client.shutdownGracefully(runtime.gracefulExitTimeoutMs);
    }, runtime.pendingThreadIdleMs ?? DEFAULT_PENDING_THREAD_IDLE_MS);
    const entry: PendingNewThreadEntry = {
      userId: options.userId,
      host: options.host,
      threadId: sessionId,
      leaseKey: key,
      client,
      idleTimer,
      runtime,
    };
    client.onExit = () => {
      const parked = pendingNewThreads.get(key);
      if (parked?.client === client) {
        clearTimeout(parked.idleTimer);
        pendingNewThreads.delete(key);
      }
    };
    pendingNewThreads.set(key, entry);
    return { thread, sessionId };
  } catch (error) {
    await client.shutdownGracefully(runtime.gracefulExitTimeoutMs);
    throw error;
  }
}

export async function sendLocalCodexEphemeralMessage(
  options: EphemeralTurnStartOptions,
): Promise<EphemeralTurnStartResult> {
  const runtime = options.runtime ?? {};
  const leaseCoordinator = runtime.leaseCoordinator ?? turnLeaseCoordinator;
  const inspectBusy = runtime.inspectExternalBusy ?? inspectLocalCodexExternalBusy;
  const dispatch = options.dispatch ?? (<T>(op: () => Promise<T>) => op());
  const key = turnLeaseKey(options.host.id, options.threadId);
  const mode = options.mode ?? "auto";

  const turnParams: Record<string, unknown> = {
    threadId: options.threadId,
    clientUserMessageId: options.clientId,
    input: options.items,
  };
  if (options.model) turnParams.model = options.model;
  if (options.effort) turnParams.effort = options.effort;
  if (options.approvalPolicy) turnParams.approvalPolicy = options.approvalPolicy;
  if (options.sandboxPolicy) turnParams.sandboxPolicy = options.sandboxPolicy;
  const permission = codexRuntimePermissionFromPolicy(undefined, options.sandboxPolicy);

  const existing = activeWorkers.get(key);
  if (existing && !existing.shuttingDown) {
    await preflightCodexCommandRunner({
      request: existing.client,
      host: options.host,
      permission,
      cwd: options.cwd,
      timeoutMs: runtime.commandRunnerPreflightTimeoutMs,
    });
    if (existing.activeTurnId && (mode === "steer" || options.hasAttachments)) {
      options.beforeWrite?.();
      await dispatch(() =>
        existing.client.request("turn/steer", {
          threadId: options.threadId,
          expectedTurnId: existing.activeTurnId,
          clientUserMessageId: options.clientId,
          input: options.items,
        }),
      );
      return { mode: "steer", turnId: existing.activeTurnId };
    }
    existing.queuedMessages.push({
      clientId: options.clientId,
      turnParams,
      model: options.model ?? null,
      ...(options.beforeWrite ? { beforeWrite: options.beforeWrite } : {}),
    });
    return { mode: "queue", queued: true, turnId: existing.activeTurnId };
  }
  if (existing?.shuttingDown) await existing.exitPromise;

  const parked = pendingNewThreads.get(key);
  if (parked) {
    clearTimeout(parked.idleTimer);
    pendingNewThreads.delete(key);
  } else {
    const inspection = inspectBusy(options.threadId, {
      hubOwned: leaseCoordinator.isHubLeased(key),
      codexHome: runtime.codexHomeOverride ?? options.host.config.codexHome,
    });
    if (inspection.externalBusy) {
      throw new TurnLeaseBusyError({
        key,
        ownerHint: "external_codex_writer",
        message:
          "This Codex session is currently busy in an external process (such as Paseo or Codex CLI). Wait for it to finish before sending a message.",
      });
    }
  }

  const lease = leaseCoordinator.acquire(key, {
    kind: "hub",
    label: "codex-ephemeral",
    provider: "codex",
    userId: options.userId,
  });

  let client: EphemeralStdioClient | null = null;
  let worker: EphemeralCodexWorker | null = null;
  recordSpeedEvent({
    userId: options.userId,
    hostId: options.host.id,
    hostName: options.host.config.name,
    provider: "codex",
    sessionId: options.threadId,
    model: options.model ?? null,
    active: true,
    lifecycle: true,
    activeReason: "thinking",
  });
  try {
    client =
      parked && !parked.client.closed
        ? parked.client
        : await spawnAndInitializeEphemeralClient(options.host, options.cwd, runtime);

    await preflightCodexCommandRunner({
      request: client,
      host: options.host,
      permission,
      cwd: options.cwd,
      timeoutMs: runtime.commandRunnerPreflightTimeoutMs,
    });
    worker = new EphemeralCodexWorker(
      options.userId,
      options.host,
      options.threadId,
      key,
      lease.leaseId,
      client,
      leaseCoordinator,
      runtime,
    );
    worker.model = options.model ?? null;
    activeWorkers.set(key, worker);

    if (!parked) {
      try {
        await client.request("thread/resume", { threadId: options.threadId }, 30_000);
      } catch (error) {
        if (/active writer/i.test((error as Error).message)) {
          throw new TurnLeaseBusyError({
            key,
            ownerHint: "external_codex_writer",
            message:
              "Codex reported another active writer on this thread. Wait for the external client to finish.",
          });
        }
        throw error;
      }
    }

    options.beforeWrite?.();
    const turn = await dispatch(() =>
      worker!.client.request<{ turn?: { id?: string } }>(
        "turn/start",
        turnParams,
        runtime.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      ),
    );
    worker.activeTurnId = turn?.turn?.id ?? null;
    recordSpeedEvent({
      userId: options.userId,
      hostId: options.host.id,
      hostName: options.host.config.name,
      provider: "codex",
      sessionId: options.threadId,
      model: options.model ?? null,
      active: true,
      lifecycle: true,
      activeReason: "thinking",
    });
    return { mode: "start", turnId: worker.activeTurnId };
  } catch (error) {
    if (worker) {
      await worker.finishAndExit();
    } else {
      recordSpeedEvent({
        userId: options.userId,
        hostId: options.host.id,
        hostName: options.host.config.name,
        provider: "codex",
        sessionId: options.threadId,
        model: options.model ?? null,
        active: false,
      });
      if (client) await client.shutdownGracefully(runtime.gracefulExitTimeoutMs);
      leaseCoordinator.release(key, lease.leaseId);
    }
    throw error;
  }
}

export async function interruptLocalCodexEphemeralTurn(options: {
  userId: string;
  host: HostRow;
  threadId: string;
  turnId?: string;
  dispatch?: <T>(operation: () => Promise<T>) => Promise<T>;
  beforeWrite?: () => void;
  runtime?: EphemeralCodexRuntime;
}): Promise<{ turnId: string }> {
  const runtime = options.runtime ?? {};
  const leaseCoordinator = runtime.leaseCoordinator ?? turnLeaseCoordinator;
  const inspectBusy = runtime.inspectExternalBusy ?? inspectLocalCodexExternalBusy;
  const dispatch = options.dispatch ?? (<T>(op: () => Promise<T>) => op());
  const key = turnLeaseKey(options.host.id, options.threadId);

  const worker = activeWorkers.get(key);
  if (!worker || worker.shuttingDown) {
    const inspection = inspectBusy(options.threadId, {
      hubOwned: leaseCoordinator.isHubLeased(key),
      codexHome: runtime.codexHomeOverride ?? options.host.config.codexHome,
    });
    if (inspection.externalBusy) {
      throw new TurnLeaseBusyError({
        key,
        ownerHint: "external_codex_writer",
        message:
          "This Codex session is currently controlled by an external process and cannot be interrupted from here.",
      });
    }
    throw new InputWriteError("conflict", "no running turn");
  }

  const target = (options.turnId ?? "").trim() || worker.activeTurnId;
  if (!target) throw new InputWriteError("conflict", "no running turn");
  worker.interrupted = true;
  worker.queuedMessages.length = 0;
  try {
    options.beforeWrite?.();
    await dispatch(() =>
      worker.client.request("turn/interrupt", { threadId: options.threadId, turnId: target }, 60_000),
    );
  } catch (error) {
    if (/no active turn/i.test((error as Error).message)) {
      void worker.finishAndExit();
      return { turnId: target };
    }
    throw error;
  }
  worker.scheduleInterruptFallback();
  return { turnId: target };
}

export async function closeAllEphemeralCodexTurns(): Promise<void> {
  const shutdowns: Promise<void>[] = [];
  for (const [key, parked] of pendingNewThreads.entries()) {
    clearTimeout(parked.idleTimer);
    pendingNewThreads.delete(key);
    shutdowns.push(parked.client.shutdownGracefully(parked.runtime.gracefulExitTimeoutMs));
  }
  for (const worker of [...activeWorkers.values()]) {
    shutdowns.push(worker.finishAndExit());
  }
  await Promise.allSettled(shutdowns);
}
