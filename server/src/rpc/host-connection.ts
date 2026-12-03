import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import net from "node:net";
import { StdioTransport, WebSocketTransport, type Notification, type ServerRequest, type Transport } from "./transport.js";
import { env } from "../env.js";
import {
  getHost,
  markHostTurnActivityUnknown,
  markQueuedMessagesDelivered,
  recordHostEvent,
  recordTurnActivity,
  recordTurnFailure,
  revokeHostRuntimeCapabilityEvidence,
  type HostConfig,
  type HostRow,
} from "../db.js";
import { agentHostState, agentTransportFor, agentVersionFor } from "../agents.js";
import { classifyHostError, redactAbsolutePaths, type HostErrorKind } from "../probe.js";
import { ensureHostEnabled } from "../hostDisabled.js";
import { quote, remoteCommand, sshArgs, sshOptions } from "./ssh.js";
import { SshForwardManager } from "./sshForwardManager.js";
import { terminalTurnFailureFromNotification } from "../turnEvents.js";
import {
  SSH_DIAGNOSTIC_MAX_CHARS,
  classifySshFailure,
  classifySshStderr,
  sshFailureMessage,
  type SshFailureKind,
} from "../sshFailure.js";
import {
  observeCodexNotification,
  type ObservedCodexEvent,
} from "../codexProtocolObserver.js";
import { resolveGatewayCodexBinary } from "../codexTerminalPrereq.js";

export interface HostConnectionRuntime {
  spawn: typeof spawn;
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  availablePort: () => Promise<number>;
  createWebSocketTransport: (url: string, headers: Record<string, string>) => WebSocketTransport;
}

export type HostStatus = "unknown" | "online" | "offline" | "auth-required";

const SSH_CLEANUP_CONNECT_TIMEOUT_SECONDS = 15;
const REMOTE_TERM_WINDOW_SECONDS = 5;
const REMOTE_KILL_MARGIN_MS = 3_000;
/**
 * One cleanup attempt must be able to reach the host, deliver TERM, wait the
 * full TERM window, and still have room to KILL. A shorter local timeout would
 * abandon an SSH session that is still winding down remotely.
 */
export const MANAGED_REMOTE_CLEANUP_BUDGET_MS =
  (SSH_CLEANUP_CONNECT_TIMEOUT_SECONDS + REMOTE_TERM_WINDOW_SECONDS) * 1_000 +
  REMOTE_KILL_MARGIN_MS;
const MAX_REMOTE_CLEANUP_ATTEMPTS = 2;
const MAX_RETAINED_REMOTE_CLEANUPS = 4;

export interface ManagedRemoteCleanup {
  pidFile: string;
  tokenHash: string;
  attempts: number;
  lastAttemptAt: number | null;
}

function logManagedDiagnostic(message: string): void {
  try {
    process.stderr.write(`[host-connection] ${message}\n`);
  } catch {
    /* diagnostics must never alter connection state */
  }
}

/** Error identity only: never include `message`, which may embed a path. */
function managedDiagnosticCode(error: unknown): string {
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" || typeof code === "number") return String(code).slice(0, 40);
    const name = (error as { name?: unknown }).name;
    if (typeof name === "string" && name) return name.slice(0, 40);
  }
  return typeof error === "string" ? error.slice(0, 40) : "unknown";
}

export interface HostState {
  status: HostStatus;
  lastSeenAt: number | null;
  lastAttemptAt: number | null;
  lastErrorAt: number | null;
  errorKind: HostErrorKind | null;
  error: string | null;
  serverVersion: string | null;
  codexHome: string | null;
}

export type HostEvent = Notification | ServerRequest;

/**
 * Transport-level result of answering a pending server request. `accepted`
 * means the frame was written to the live transport, not that the Provider
 * executed or confirmed the requested action.
 */
export type RequestResponseOutcome = "accepted" | "stale" | "outcome_unknown";

export interface PendingRequest extends ServerRequest {
  id: string;
  hostId: string;
  userId: string;
  at: number;
}

export const MAX_OBSERVED_REPLAY_EVENTS = 200;

export type ObservedReplayStatus = "initial" | "replayed" | "reset";
export type ObservedReplayResetReason =
  | "invalid_cursor"
  | "connection_replaced"
  | "future_cursor"
  | "buffer_overrun";

export interface ObservedReplayEntry {
  event: ObservedCodexEvent;
  cursor: string;
}

export interface ObservedReplayResult {
  status: ObservedReplayStatus;
  reason: ObservedReplayResetReason | null;
  cursor: string;
  events: ObservedReplayEntry[];
}

type ObservedCodexListener = (event: ObservedCodexEvent, cursor: string) => void;

const INIT_TIMEOUT_MS = Number(process.env.CODEX_HUB_INIT_TIMEOUT_MS || 25_000);

export function managedCodexAppServerPort(hostId: string): number {
  return 20_000 + (
    parseInt(crypto.createHash("sha1").update(hostId).digest("hex").slice(0, 6), 16) % 20_000
  );
}

export function runRemote(
  config: HostConfig,
  command: string[],
  timeoutMs = 30_000,
): { ok: boolean; stdout: string; stderr: string; code: number | null } {
  ensureHostEnabled(config);
  if (config.kind !== "ssh") {
    const result = spawnSync(command[0]!, command.slice(1), {
      timeout: timeoutMs,
      encoding: "utf8",
      windowsHide: true,
      env: { ...process.env, ...(config.codexHome ? { CODEX_HOME: config.codexHome } : {}) },
    });
    return {
      ok: result.status === 0,
      stdout: result.stdout || "",
      stderr: result.stderr || "",
      code: result.status,
    };
  }
  const result = spawnSync(
    "ssh",
    [...sshArgs(config), remoteCommand(config, command)],
    { timeout: timeoutMs, encoding: "utf8", windowsHide: true },
  );
  return {
    ok: result.status === 0,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
    code: result.status,
  };
}

export interface RemoteAsyncResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
}

const MAX_REMOTE_STDOUT = 512 * 1024;
const MAX_REMOTE_STDERR = 64 * 1024;

/**
 * Non-blocking variant of runRemote for read-only probes. Telemetry must not
 * freeze the Gateway's event loop for a full SSH connect budget, so this
 * collects output asynchronously and keeps the connection timeout separate
 * from the overall command deadline.
 */
export async function runRemoteAsync(
  config: HostConfig,
  command: string[],
  timeoutMs = 30_000,
  connectTimeoutSeconds = 10,
): Promise<RemoteAsyncResult> {
  ensureHostEnabled(config);
  const spec = config.kind === "ssh"
    ? {
        command: "ssh",
        args: [...sshArgs(config, connectTimeoutSeconds), remoteCommand(config, command)],
      }
    : { command: command[0]!, args: command.slice(1) };

  return new Promise<RemoteAsyncResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let child: ReturnType<typeof spawn> | null = null;

    const finish = (code: number | null, error?: Error): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        ok: !error && !timedOut && code === 0,
        stdout,
        stderr: error ? error.message : stderr,
        code,
        timedOut,
      });
    };

    try {
      child = spawn(spec.command, spec.args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: config.kind === "ssh"
          ? undefined
          : { ...process.env, ...(config.codexHome ? { CODEX_HOME: config.codexHome } : {}) },
      });
    } catch (error) {
      resolve({
        ok: false,
        stdout: "",
        stderr: (error as Error).message,
        code: null,
        timedOut: false,
      });
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;
      try {
        child?.kill("SIGTERM");
      } catch (error) {
        /* best-effort bounded probe */
        logManagedDiagnostic(`probe_sigterm_failed code=${managedDiagnosticCode(error)}`);
      }
      finish(null);
      setTimeout(() => {
        try {
          child?.kill("SIGKILL");
        } catch (error) {
          /* the probe was already abandoned */
          logManagedDiagnostic(`probe_sigkill_failed code=${managedDiagnosticCode(error)}`);
        }
      }, 1_000);
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_REMOTE_STDOUT) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_REMOTE_STDERR) stderr += chunk.toString("utf8");
    });
    child.once("error", (error) => finish(null, error));
    child.once("close", (code) => finish(code));
  });
}

/** Same as runRemote, but forwards a buffer to the remote stdin. */
export function runRemoteInput(
  config: HostConfig,
  command: string[],
  input: Buffer,
  timeoutMs = 60_000,
): { ok: boolean; stdout: string; stderr: string } {
  ensureHostEnabled(config);
  if (config.kind !== "ssh") {
    return { ok: false, stdout: "", stderr: "not an ssh host" };
  }
  const result = spawnSync(
    "ssh",
    [...sshArgs(config), remoteCommand(config, command)],
    { timeout: timeoutMs, input, encoding: "utf8", windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
  );
  return { ok: result.status === 0, stdout: result.stdout || "", stderr: result.stderr || "" };
}

async function availableLoopbackPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("could not allocate a local SSH forward port");
  }
  const { port } = address;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  return port;
}

const defaultRuntime: HostConnectionRuntime = {
  spawn,
  fetch,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: Date.now,
  availablePort: availableLoopbackPort,
  createWebSocketTransport: (url, headers) => new WebSocketTransport(url, headers),
};

export class HostConnection {
  readonly host: HostRow;
  readonly state: HostState = {
    status: "unknown",
    lastSeenAt: null,
    lastAttemptAt: null,
    lastErrorAt: null,
    errorKind: null,
    error: null,
    serverVersion: null,
    codexHome: null,
  };

  private transport: Transport | null = null;
  private managedChildren = new Set<ReturnType<typeof spawn>>();
  private managedChildErrors = new Map<ReturnType<typeof spawn>, Error>();
  private managedChildStderr = new Map<ReturnType<typeof spawn>, string>();
  private managedChildFailureKinds = new Map<ReturnType<typeof spawn>, SshFailureKind>();
  private listeners = new Set<(event: HostEvent) => void>();
  private observedListeners = new Set<ObservedCodexListener>();
  private readonly observedEpoch = crypto.randomUUID();
  private observedSequence = 0;
  private observedBuffer: Array<ObservedReplayEntry & { sequence: number }> = [];
  private pendingRequests = new Map<string, {
    request: PendingRequest;
    nativeId: ServerRequest["id"];
    transport: Transport;
  }>();
  private connecting: Promise<void> | null = null;
  private managedCleanup: Promise<void> | null = null;
  private disposed = false;
  private lastUsedAt = Date.now();
  private managedToken: string | null = null;
  private managedTerminalUrl: string | null = null;
  /** Remote runtime identities that may still hold listeners. */
  private remoteCleanups: ManagedRemoteCleanup[] = [];
  private readonly serviceForwards: SshForwardManager;

  constructor(
    host: HostRow,
    private readonly runtime: HostConnectionRuntime = defaultRuntime,
    private readonly previousCleanup?: Promise<void>,
  ) {
    this.host = host;
    this.serviceForwards = new SshForwardManager(runtime);
  }

  get connected(): boolean {
    return Boolean(this.transport && !this.transport.closed);
  }

  get idleForMs(): number {
    return Date.now() - this.lastUsedAt;
  }

  /** SSH service-WebSocket forwards owned by this Host connection. */
  get forwards(): SshForwardManager {
    return this.serviceForwards;
  }

  subscribe(listener: (event: HostEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Subscribe to the bounded, read-only Codex protocol observation channel.
   * Raw `subscribe` consumers retain the existing notification semantics.
   */
  subscribeObserved(listener: ObservedCodexListener): () => void {
    this.observedListeners.add(listener);
    return () => this.observedListeners.delete(listener);
  }

  subscribeObservedWithReplay(
    lastEventId: string | null | undefined,
    listener: ObservedCodexListener,
  ): { unsubscribe: () => void; replay: ObservedReplayResult } {
    const unsubscribe = this.subscribeObserved(listener);
    return { unsubscribe, replay: this.readObservedReplay(lastEventId) };
  }

  private observedCursor(sequence: number): string {
    return `${this.observedEpoch}:${sequence}`;
  }

  private readObservedReplay(lastEventId: string | null | undefined): ObservedReplayResult {
    const currentCursor = this.observedCursor(this.observedSequence);
    const reset = (reason: ObservedReplayResetReason): ObservedReplayResult => ({
      status: "reset",
      reason,
      cursor: currentCursor,
      events: [],
    });
    if (!lastEventId) {
      return { status: "initial", reason: null, cursor: currentCursor, events: [] };
    }
    if (lastEventId.length > 128) return reset("invalid_cursor");
    const match = /^([0-9a-f-]{36}):(0|[1-9]\d*)$/i.exec(lastEventId);
    if (!match) return reset("invalid_cursor");
    if (match[1] !== this.observedEpoch) return reset("connection_replaced");

    const sequence = Number(match[2]);
    if (!Number.isSafeInteger(sequence)) return reset("invalid_cursor");
    if (sequence > this.observedSequence) return reset("future_cursor");

    const oldestSequence = this.observedBuffer[0]?.sequence ?? this.observedSequence + 1;
    if (sequence < oldestSequence - 1) return reset("buffer_overrun");

    return {
      status: "replayed",
      reason: null,
      cursor: currentCursor,
      events: this.observedBuffer
        .filter((entry) => entry.sequence > sequence)
        .map(({ event, cursor }) => ({ event, cursor })),
    };
  }

  private emit(event: HostEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  private emitObserved(event: ObservedCodexEvent): void {
    const sequence = ++this.observedSequence;
    const cursor = this.observedCursor(sequence);
    this.observedBuffer.push({ event, cursor, sequence });
    if (this.observedBuffer.length > MAX_OBSERVED_REPLAY_EVENTS) {
      this.observedBuffer.shift();
    }
    for (const listener of this.observedListeners) {
      try {
        listener(event, cursor);
      } catch (error) {
        // Observation consumers are read-only and must not alter transport state.
        logManagedDiagnostic(`observer_listener_failed code=${managedDiagnosticCode(error)}`);
      }
    }
  }

  /**
   * Persist only settled transitions, and only once. `unknown` is an attempt
   * marker owned by the live connection; the durable history records what the
   * Host actually settled on so the inbox never invents an online state.
   */
  private recordLifecycle(
    previous: HostState["status"],
    next: HostState["status"],
    error: string | null,
  ): void {
    if (next === "unknown" || previous === next) return;
    try {
      // Test fixtures can construct a HostConnection without a persisted Host.
      // History is durable only for real Hosts, so skip rather than writing a
      // dangling foreign key.
      if (!getHost(this.host.userId, this.host.id)) return;
      const message = next === "online" ? null : redactAbsolutePaths(error ?? this.state.error);
      recordHostEvent({
        userId: this.host.userId,
        hostId: this.host.id,
        status: next,
        previousStatus: previous,
        errorKind: next === "online" ? null : classifyHostError(error ?? this.state.error, next),
        error: message,
      });
    } catch (error) {
      // History is best-effort. A storage failure must never change a live
      // connection's settled state or turn a successful handshake into an error.
      logManagedDiagnostic(`host_history_write_failed code=${managedDiagnosticCode(error)}`);
    }
  }

  listPendingRequests(): PendingRequest[] {
    if (!this.connected) return [];
    return [...this.pendingRequests.values()].map(({ request }) => request);
  }

  private invalidateRequest(request: PendingRequest): void {
    this.pendingRequests.delete(request.id);
    this.emit({
      method: "hub/requestInvalidated",
      params: { requestId: request.id, threadId: request.params.threadId },
    });
  }

  /**
   * A closed transport invalidates every capability claim observed through it.
   * The revocation fence also rejects a probe that settles after this callback.
   */
  private revokeCapabilityEvidence(): void {
    try {
      if (getHost(this.host.userId, this.host.id)) {
        revokeHostRuntimeCapabilityEvidence(this.host.userId, this.host.id);
      }
    } catch (error) {
      logManagedDiagnostic(`capability_revocation_failed code=${managedDiagnosticCode(error)}`);
    }
  }

  private detachTransport(transport: Transport): void {
    if (this.transport === transport) this.transport = null;
    for (const entry of this.pendingRequests.values()) {
      if (entry.transport === transport) this.invalidateRequest(entry.request);
    }
  }

  private receiveRequest(transport: Transport, native: ServerRequest): void {
    if (this.transport !== transport || transport.closed) return;
    const prior = [...this.pendingRequests.values()].find((entry) => entry.nativeId === native.id);
    if (prior) this.invalidateRequest(prior.request);
    const request: PendingRequest = {
      ...native,
      id: crypto.randomUUID(),
      hostId: this.host.id,
      userId: this.host.userId,
      at: Date.now(),
    };
    this.pendingRequests.set(request.id, { request, nativeId: native.id, transport });
    this.emit(request);
  }

  private receiveNotification(transport: Transport, notification: Notification): void {
    if (this.transport !== transport || transport.closed) return;
    try {
      const failure = terminalTurnFailureFromNotification(notification);
      if (failure) {
        recordTurnFailure({
          userId: this.host.userId,
          hostId: this.host.id,
          threadId: failure.threadId,
          turnId: failure.turnId,
          errorCode: failure.errorCode,
          error: failure.error,
          at: failure.at,
        });
      }
    } catch (error) {
      // Failure history is best-effort; never change live transport semantics.
      logManagedDiagnostic(`turn_failure_write_failed code=${managedDiagnosticCode(error)}`);
    }
    if (notification.method === "serverRequest/resolved") {
      const { requestId, threadId } = notification.params;
      const entry = [...this.pendingRequests.values()].find((entry) =>
        entry.nativeId === requestId && entry.request.params.threadId === threadId,
      );
      if (entry) this.invalidateRequest(entry.request);
      return;
    }
    const observed = observeCodexNotification(notification);
    if (observed) {
      if (observed.kind === "turn") {
        if (getHost(this.host.userId, this.host.id)) {
          try {
            recordTurnActivity({
              userId: this.host.userId,
              hostId: this.host.id,
              threadId: observed.threadId,
              turnId: observed.turnId,
              status:
                observed.status === "started"
                  ? "running"
                  : (observed.status as "completed" | "failed" | "interrupted" | "canceled"),
              at: observed.at,
            });
          } catch (error) {
            // Activity history is best-effort; live notifications must still flow.
            logManagedDiagnostic(`turn_activity_write_failed code=${managedDiagnosticCode(error)}`);
          }
          if (observed.status === "started") {
            try {
              // Queued input is drained into the next started turn. This records
              // delivery only; the turn row remains the sole outcome authority.
              markQueuedMessagesDelivered({
                userId: this.host.userId,
                hostId: this.host.id,
                threadId: observed.threadId,
                turnId: observed.turnId,
                at: observed.at,
              });
            } catch (error) {
              logManagedDiagnostic(
                `queued_message_delivery_write_failed code=${managedDiagnosticCode(error)}`,
              );
            }
          }
        }
      }
      this.emitObserved(observed);
    }
    this.emit(notification);
  }

  async ensureConnected(): Promise<Transport> {
    ensureHostEnabled(this.host.config);
    if (this.disposed) throw new Error("host connection was replaced");
    if (this.managedCleanup) await this.managedCleanup;
    if (this.disposed) throw new Error("host connection was replaced");
    if (!this.connecting && this.transport && !this.transport.closed) {
      this.lastUsedAt = Date.now();
      return this.transport;
    }
    if (!this.connecting) {
      this.state.lastAttemptAt = Date.now();
      this.connecting = this.open();
    }
    try {
      await this.connecting;
    } catch (error) {
      this.state.lastErrorAt = Date.now();
      this.state.errorKind = classifyHostError(error, this.state.status);
      throw error;
    } finally {
      this.connecting = null;
    }
    if (!this.transport || this.transport.closed) {
      throw new Error(this.state.error || "host is not connected");
    }
    this.lastUsedAt = Date.now();
    return this.transport;
  }

  private async open(): Promise<void> {
    const config = this.host.config;
    const previousStatus = this.state.status;
    ensureHostEnabled(config);
    this.state.status = "unknown";
    this.state.error = null;

    let transport: Transport;
    try {
      if (this.previousCleanup) await this.previousCleanup;
      if (this.managedCleanup) await this.managedCleanup;
      if (this.disposed) throw new Error("host connection was replaced");
      if (config.kind === "agent") {
        const agentTransport = agentTransportFor(this.host.userId, this.host.id);
        if (!agentTransport) throw new Error("agent is not connected");
        transport = agentTransport;
      } else if (config.kind === "ws") {
        if (!config.wsUrl) throw new Error("wsUrl is required for a ws host");
        const wsTransport = new WebSocketTransport(config.wsUrl);
        await wsTransport.ready();
        transport = wsTransport;
      } else if (config.kind === "ssh") {
        transport = config.codexSshTransport === "managed-websocket"
          ? await this.openSshManaged(config)
          : new StdioTransport({
              command: "ssh",
              args: [...sshArgs(config), remoteCommand(config, [config.codexBin || env.codexBin, "app-server", "proxy"])],
              classifyFailure: classifySshStderr,
            });
      } else {
        transport = await this.openLocalManaged(config);
      }
    } catch (error) {
      await this.stopManagedChildren();
      const message = (error as Error).message || "connection failed";
      const kind = classifyHostError(message, "offline");
      this.state.status =
        kind === "auth-required" || kind === "host-key" ? "auth-required" : "offline";
      this.state.error = message;
      this.recordLifecycle(previousStatus, this.state.status, message);
      throw error;
    }

    if (this.disposed) {
      transport.close();
      await this.stopManagedChildren();
      throw new Error("host connection was replaced");
    }
    this.transport = transport;
    transport.setHandlers({
      onNotification: (notification) => this.receiveNotification(transport, notification),
      onServerRequest: (request) => this.receiveRequest(transport, request),
      onClose: (error?: Error) => {
        if (this.transport === transport) {
          this.revokeCapabilityEvidence();
          const prior = this.state.status;
          const message = error?.message ?? "connection closed";
          const kind = classifyHostError(message, "offline");
          this.state.status =
            kind === "auth-required" || kind === "host-key" ? "auth-required" : "offline";
          this.state.error = message;
          this.state.lastErrorAt = Date.now();
          this.state.errorKind = kind;
          this.recordLifecycle(prior, this.state.status, this.state.error);
          try {
            if (getHost(this.host.userId, this.host.id)) {
              markHostTurnActivityUnknown(this.host.userId, this.host.id);
            }
          } catch (error) {
            // Activity cleanup is best-effort and must not alter transport state.
            logManagedDiagnostic(`turn_activity_unknown_failed code=${managedDiagnosticCode(error)}`);
          }
          void this.stopManagedChildren();
        }
        this.detachTransport(transport);
      },
    });

    if (config.kind === "agent") {
      const state = agentHostState(this.host.userId, this.host.id);
      this.state.serverVersion = agentVersionFor(this.host.userId, this.host.id) ?? "agent";
      this.state.status = state.state === "offline" ? "offline" : "online";
      this.state.error = state.error;
      this.state.errorKind = null;
      this.state.lastSeenAt = Date.now();
      if (state.state === "offline") {
        this.recordLifecycle(previousStatus, "offline", state.error);
        transport.close();
        this.transport = null;
        throw new Error(state.error || "agent host is offline");
      }
      this.recordLifecycle(previousStatus, "online", null);
      return;
    }
    try {
      const init = await transport.request<{
        userAgent?: string;
        codexHome?: string;
      }>(
        "initialize",
        {
          clientInfo: { name: "codex_hub", title: "codex-hub", version: "0.1.0" },
          capabilities: {
            experimentalApi: true,
            ...(config.kind === "ssh" && config.codexSshTransport === "managed-websocket"
              ? { requiredHumanApproval: true } : {}),
          },
        },
        INIT_TIMEOUT_MS,
      );
      if (this.transport !== transport || transport.closed) throw new Error("connection closed during initialization");
      transport.notify("initialized", {});
      this.state.serverVersion = init?.userAgent ?? null;
      this.state.codexHome = init?.codexHome ?? null;
      this.state.status = "online";
      this.state.lastSeenAt = Date.now();
      this.state.error = null;
      this.state.errorKind = null;
      this.recordLifecycle(previousStatus, "online", null);
    } catch (error) {
      const message = (error as Error).message || "initialize failed";
      const kind = classifyHostError(message, "offline");
      this.state.status =
        kind === "auth-required" || kind === "host-key" ? "auth-required" : "offline";
      this.state.error = message;
      this.recordLifecycle(previousStatus, this.state.status, message);
      this.detachTransport(transport);
      transport.close();
      await this.stopManagedChildren();
      throw error;
    }
  }

  /**
   * The hub can own a local app-server. It shares `~/.codex` with the desktop
   * app (same threads, same history) but keeps its own writer lock namespace,
   * so read-only browsing never disturbs an open desktop conversation.
   */
  private async openLocalManaged(config: HostConfig): Promise<Transport> {
    const port = managedCodexAppServerPort(this.host.id);
    // Explorer-launched Gateways only carry npm's `codex.cmd` shims on PATH,
    // which spawn() cannot run. Resolve the absolute executable up front and
    // keep the bare name out of spawn entirely.
    const bin = resolveGatewayCodexBinary(config.codexBin || env.codexBin);
    if (!bin) {
      throw new Error("Codex CLI not found. Set CODEX_HUB_CODEX_BIN or install Codex CLI.");
    }
    const token = crypto.randomBytes(32).toString("hex");
    this.managedToken = token;
    this.managedTerminalUrl = `ws://127.0.0.1:${port}`;
    const child = this.runtime.spawn(bin, [
      "app-server",
      "--listen", `ws://127.0.0.1:${port}`,
      "--ws-auth", "capability-token",
      "--ws-token-sha256", crypto.createHash("sha256").update(token).digest("hex"),
    ], {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
      env: { ...process.env, ...(config.codexHome ? { CODEX_HOME: config.codexHome } : {}) },
    });
    this.trackManagedChild(child);
    const started = this.runtime.now();
    let lastReadyCode = "none";
    while (this.runtime.now() - started < 15_000) {
      await this.runtime.sleep(250);
      this.assertManagedChildRunning(child, "codex app-server");
      try {
        const response = await this.runtime.fetch(`http://127.0.0.1:${port}/readyz`);
        if (response.ok) return this.openManagedWebSocket(`ws://127.0.0.1:${port}`, token);
      } catch (error) {
        /* not ready yet */
        lastReadyCode = managedDiagnosticCode(error);
      }
    }
    logManagedDiagnostic(`managed_app_server_not_ready code=${lastReadyCode}`);
    throw new Error("managed Codex app-server did not become ready");
  }

  private async openSshManaged(config: HostConfig): Promise<Transport> {
    const target = String(config.sshTarget || "").trim();
    if (!target) throw new Error("sshTarget is required for an ssh host");
    const remotePort = crypto.randomInt(20_000, 60_000);
    const localPort = await this.runtime.availablePort();
    if (this.disposed) throw new Error("host connection was replaced");
    const token = crypto.randomBytes(32).toString("hex");
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const runtimeId = crypto.randomBytes(16).toString("hex");
    const pidFile = `/tmp/ai-agent-workspace-codex-${runtimeId}.pid`;
    const bin = config.codexBin || env.codexBin;
    const server = this.runtime.spawn("ssh", [
      ...sshArgs(config),
      remoteCommand(config, [
        "sh", "-c",
        `umask 077; (set -C; printf '%s\\n' "$$" > ${quote(pidFile)}) || exit 1; exec "$@"`,
        "ai-agent-workspace-codex",
        bin,
        "app-server",
        "--listen", `ws://127.0.0.1:${remotePort}`,
        "--ws-auth", "capability-token",
        "--ws-token-sha256", tokenHash,
      ]),
    ], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    this.trackManagedChild(server);
    this.retainRemoteCleanup({ pidFile, tokenHash, attempts: 0, lastAttemptAt: null });

    const tunnel = this.runtime.spawn("ssh", [
      ...sshOptions(config),
      "-N",
      "-o", "ExitOnForwardFailure=yes",
      "-L", `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
      "--", target,
    ], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    this.trackManagedChild(tunnel);

    const url = `ws://127.0.0.1:${localPort}`;
    try {
      const started = this.runtime.now();
      let lastReadyCode = "none";
      while (this.runtime.now() - started < 15_000) {
        await this.runtime.sleep(250);
        this.assertManagedChildRunning(server, "remote Codex app-server SSH session");
        this.assertManagedChildRunning(tunnel, "SSH local forward");
        try {
          const response = await this.runtime.fetch(`http://127.0.0.1:${localPort}/readyz`, {
            signal: AbortSignal.timeout(500),
          });
          if (response.ok) {
            this.managedToken = token;
            this.managedTerminalUrl = url;
            return await this.openManagedWebSocket(url, token);
          }
        } catch (error) {
          /* wait for the remote listener and forward */
          lastReadyCode = managedDiagnosticCode(error);
        }
      }
      logManagedDiagnostic(`remote_app_server_not_ready code=${lastReadyCode}`);
      throw new Error("remote Codex app-server was not reachable through the SSH forward");
    } catch (error) {
      await this.stopManagedChildren();
      throw error;
    }
  }

  private async openManagedWebSocket(url: string, token: string): Promise<Transport> {
    const transport = this.runtime.createWebSocketTransport(url, { Authorization: `Bearer ${token}` });
    try {
      await transport.ready();
      return transport;
    } catch (error) {
      transport.close();
      throw error;
    }
  }

  private trackManagedChild(child: ReturnType<typeof spawn>): void {
    this.managedChildren.add(child);
    child.once("error", (error) => this.managedChildErrors.set(child, error));
    child.stderr?.on("data", (chunk: Buffer | string) => {
      const current = this.managedChildStderr.get(child) ?? "";
      this.managedChildStderr.set(
        child,
        (current + String(chunk)).slice(-SSH_DIAGNOSTIC_MAX_CHARS),
      );
    });
    child.once("close", () => {
      const kind = classifySshFailure(this.managedChildStderr.get(child));
      this.managedChildStderr.delete(child);
      if (kind) this.managedChildFailureKinds.set(child, kind);
      if (!this.managedChildren.delete(child)) return;
      this.transport?.close();
    });
  }

  private assertManagedChildRunning(child: ReturnType<typeof spawn>, label: string): void {
    if (this.disposed) throw new Error("host connection was replaced");
    const error = this.managedChildErrors.get(child);
    if (error) throw new Error(`${label} failed: ${error.message}`);
    if (child.exitCode !== null || child.signalCode || child.killed) {
      const kind =
        this.managedChildFailureKinds.get(child) ??
        classifySshFailure(this.managedChildStderr.get(child));
      if (kind) throw new Error(sshFailureMessage(kind));
      throw new Error(`${label} exited with code ${child.exitCode}`);
    }
  }

  private stopManagedChildren(): Promise<void> {
    if (this.managedCleanup) return this.managedCleanup;
    const children = [...this.managedChildren];
    const remoteCleanups = [...this.remoteCleanups];
    this.managedToken = null;
    this.managedTerminalUrl = null;
    const cleanup = (async () => {
      for (const child of [...children].reverse()) {
        if (child.exitCode !== null) continue;
        try {
          child.kill();
        } catch (error) {
          /* best-effort process cleanup */
          logManagedDiagnostic(`managed_child_kill_failed code=${managedDiagnosticCode(error)}`);
        }
      }
      await Promise.all(children.map((child) => new Promise<void>((resolve) => {
        if (child.exitCode !== null) return resolve();
        const timer = setTimeout(resolve, 2_000);
        child.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
      })));
      this.managedChildren.clear();
      this.managedChildErrors.clear();
      this.managedChildStderr.clear();
      this.managedChildFailureKinds.clear();
      if (this.host.config.kind === "ssh") {
        await Promise.all(remoteCleanups.map((entry) => this.cleanupRemote(entry)));
      }
    })();
    this.managedCleanup = cleanup.finally(() => {
      this.managedCleanup = null;
    });
    return this.managedCleanup;
  }

  /**
   * Keep the remote runtime identity until a cleanup attempt is confirmed. A
   * bounded number of retained identities prevents unbounded growth, but a
   * dropped identity is reported rather than silently forgotten.
   */
  private retainRemoteCleanup(entry: ManagedRemoteCleanup): void {
    if (this.remoteCleanups.some((current) => current.pidFile === entry.pidFile)) return;
    if (this.remoteCleanups.length >= MAX_RETAINED_REMOTE_CLEANUPS) {
      this.remoteCleanups.shift();
      logManagedDiagnostic(
        `dropping unconfirmed remote cleanup after ${MAX_RETAINED_REMOTE_CLEANUPS} retained identities`,
      );
    }
    this.remoteCleanups.push(entry);
  }

  private async cleanupRemote(entry: ManagedRemoteCleanup): Promise<void> {
    if (entry.attempts >= MAX_REMOTE_CLEANUP_ATTEMPTS) {
      // The identity stays retained for operator inspection; automatic retries
      // are exhausted so shutdown cannot keep extending its own budget.
      return;
    }
    entry.attempts += 1;
    entry.lastAttemptAt = this.runtime.now();
    const script = [
      `pid_file=${quote(entry.pidFile)}`,
      `expected=${quote(entry.tokenHash)}`,
      'if [ -r "$pid_file" ]; then',
      '  pid=$(cat "$pid_file")',
      '  case "$pid" in ""|*[!0-9]*) exit 0 ;; esac',
      '  args=$(ps -p "$pid" -o args= 2>/dev/null || true)',
      '  case "$args" in *"$expected"*)',
      '    kill -TERM "$pid" 2>/dev/null || true',
      '    for _ in 1 2 3 4 5; do',
      '      kill -0 "$pid" 2>/dev/null || break',
      '      sleep 1',
      '    done',
      '    args=$(ps -p "$pid" -o args= 2>/dev/null || true)',
      '    case "$args" in *"$expected"*) kill -KILL "$pid" 2>/dev/null || true ;; esac',
      '  ;; esac',
      '  rm -f -- "$pid_file"',
      'fi',
    ].join("\n");
    let confirmed = false;
    try {
      const cleanup = this.runtime.spawn("ssh", [
        ...sshArgs(this.host.config, SSH_CLEANUP_CONNECT_TIMEOUT_SECONDS),
        remoteCommand(this.host.config, ["sh", "-c", script]),
      ], { stdio: "ignore", windowsHide: true });
      confirmed = await this.waitForRemoteCleanup(cleanup);
      if (!confirmed && cleanup.exitCode === null) {
        try {
          cleanup.kill();
        } catch (error) {
          /* the Gateway must not wait indefinitely for SSH cleanup */
          logManagedDiagnostic(`remote_cleanup_kill_failed code=${managedDiagnosticCode(error)}`);
        }
      }
    } catch (error) {
      logManagedDiagnostic(`remote_cleanup_start_failed code=${managedDiagnosticCode(error)}`);
    }
    if (confirmed) {
      this.remoteCleanups = this.remoteCleanups.filter(
        (current) => current.pidFile !== entry.pidFile,
      );
      return;
    }
    logManagedDiagnostic(
      `remote cleanup unconfirmed (attempt ${entry.attempts}/${MAX_REMOTE_CLEANUP_ATTEMPTS})`,
    );
  }

  private async waitForRemoteCleanup(
    cleanup: ReturnType<typeof spawn>,
  ): Promise<boolean> {
    if (cleanup.exitCode !== null) return cleanup.exitCode === 0;
    let closed = false;
    const markClosed = (): void => {
      closed = true;
    };
    cleanup.once("close", markClosed);
    cleanup.once("error", markClosed);
    const deadline = this.runtime.now() + MANAGED_REMOTE_CLEANUP_BUDGET_MS;
    while (!closed && cleanup.exitCode === null && this.runtime.now() < deadline) {
      await this.runtime.sleep(250);
    }
    cleanup.removeListener("close", markClosed);
    cleanup.removeListener("error", markClosed);
    return (closed || cleanup.exitCode !== null) && cleanup.exitCode === 0;
  }

  async managedCodexTerminalTarget(): Promise<{
    kind: "local" | "ssh";
    url: string;
    token: string;
    binary: string;
    serverVersion: string | null;
    codexHome?: string;
  }> {
    ensureHostEnabled(this.host.config);
    const config = this.host.config;
    const managedSsh =
      config.kind === "ssh" && config.codexSshTransport === "managed-websocket";
    if (config.kind !== "local" && !managedSsh) {
      throw new Error(
        "managed Codex terminal requires the Gateway host or an SSH host with managed-websocket transport",
      );
    }
    await this.ensureConnected();
    if (!this.managedToken || !this.managedTerminalUrl) {
      throw new Error("managed Codex app-server is unavailable");
    }
    return {
      kind: config.kind as "local" | "ssh",
      url: this.managedTerminalUrl,
      token: this.managedToken,
      serverVersion: this.state.serverVersion,
      // A remote `codexBin` names the SSH host's executable. The Gateway TUI
      // must run the Gateway's own CLI; the remote app-server owns the thread,
      // and the initialize user agent is compared against this binary's
      // version before launch.
      binary:
        config.kind === "ssh"
          ? resolveGatewayCodexBinary(env.codexBin) ?? env.codexBin
          : resolveGatewayCodexBinary(config.codexBin || env.codexBin) ??
            (config.codexBin || env.codexBin),
      // The Codex home belongs to the machine that owns the app-server. Never
      // hand a remote home (or remote credentials) to the Gateway child.
      ...(config.kind === "local" && config.codexHome ? { codexHome: config.codexHome } : {}),
    };
  }

  async request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    const transport = await this.ensureConnected();
    return transport.request<T>(method, params, timeoutMs);
  }

  respond(id: string, result: unknown, expectedThreadId?: string): RequestResponseOutcome {
    const entry = this.pendingRequests.get(id);
    if (!entry || entry.transport !== this.transport || entry.transport.closed) return "stale";
    if (entry.request.params.threadId !== expectedThreadId) return "stale";
    let outcome: RequestResponseOutcome = "accepted";
    try {
      entry.transport.respond(entry.nativeId, result);
      if (this.transport !== entry.transport || entry.transport.closed) outcome = "outcome_unknown";
    } catch (error) {
      outcome = "outcome_unknown";
      logManagedDiagnostic(
        `request_response_write_failed context=${entry.request.method} code=${managedDiagnosticCode(error)}`,
      );
    } finally {
      if (this.pendingRequests.has(id)) this.invalidateRequest(entry.request);
    }
    return outcome;
  }

  close(): void {
    void this.closeAsync();
  }

  closeAsync(): Promise<void> {
    this.disposed = true;
    this.revokeCapabilityEvidence();
    const transport = this.transport;
    try {
      if (getHost(this.host.userId, this.host.id)) {
        markHostTurnActivityUnknown(this.host.userId, this.host.id);
      }
    } catch (error) {
      // Activity cleanup is best-effort.
      logManagedDiagnostic(`turn_activity_unknown_close_failed code=${managedDiagnosticCode(error)}`);
    }
    if (transport) {
      transport.close();
      this.detachTransport(transport);
    }
    const cleanup = this.stopManagedChildren();
    return Promise.allSettled([
      cleanup,
      this.serviceForwards.closeAll(),
      this.connecting,
      this.previousCleanup,
    ]).then(() => undefined);
  }
}
