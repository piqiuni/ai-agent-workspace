import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { RpcError, StdioTransport, WebSocketTransport, type Notification, type ServerRequest, type Transport } from "./transport.js";
import { env } from "../env.js";
import {
  getHost,
  getHostRuntimeCapabilityEvidence,
  markHostTurnActivityUnknown,
  markQueuedMessagesDelivered,
  recordHostEvent,
  recordTurnActivity,
  recordTurnFailure,
  type HostRow,
} from "../db.js";
import { agentHostState, agentTransportFor, agentVersionFor } from "../agents.js";
import { classifyHostError, redactAbsolutePaths } from "../probe.js";
import { ensureHostEnabled } from "../hostDisabled.js";
import { remoteCommand, sshArgs } from "./ssh.js";
import { wrapRemoteShellCommand } from "./remotePathBootstrap.js";
import { SshForwardManager } from "./sshForwardManager.js";
import { terminalTurnFailureFromNotification } from "../turnEvents.js";
import { classifySshStderr } from "../sshFailure.js";
import { observeCodexNotification, type ObservedCodexEvent } from "../codexProtocolObserver.js";
import { resolveGatewayCodexBinary } from "../codexTerminalPrereq.js";
import { resolveSshCodexBinary, withSshCodexLookup } from "../provider-probe.js";
import { recordCodexNotificationSpeed } from "../usage/liveTurnSpeedSource.js";
import { clearHostActiveSpeedSessions } from "../usage/speedTracker.js";
import {
  hasHostCapabilityRevocation,
  nextHostCapabilityTimestamp,
  publishHostCapabilityInventory,
  registerHostCapabilityEpoch,
  revokeHostCapabilityEpoch,
  type HostCapabilityEvidence,
} from "../delegation/capabilityPublisher.js";
import {
  buildUnknownProviderRuntimeCapabilityObservation,
  providerRuntimeTransportForHost,
  type ProviderRuntimeCapabilityObservationV1,
} from "../providerRuntimeCapabilityEvidence.js";
import {
  availableLoopbackPort,
  logManagedDiagnostic,
  managedDiagnosticCode,
} from "./host-remote-exec.js";
import {
  HostManagedProcessManager,
  type HostConnectionRuntime,
  type ManagedRemoteCleanup,
} from "./host-managed-process.js";
import {
  CodexAppServerCompatibilityError,
  boundedCodexAppServerInitTimeoutMs,
  codexAppServerCompatibilityFailure,
  negotiateCodexAppServer,
} from "../codexAppServerCompatibility.js";
import {
  ObservedReplayBuffer,
  type ObservedCodexListener,
  type ObservedReplayResult,
} from "./host-observed-replay.js";

export { managedCodexAppServerPort, runRemote, runRemoteAsync, runRemoteInput, type RemoteAsyncLimits, type RemoteAsyncResult } from "./host-remote-exec.js";
export { MANAGED_REMOTE_CLEANUP_BUDGET_MS, type HostConnectionRuntime, type ManagedRemoteCleanup } from "./host-managed-process.js";
export { MAX_OBSERVED_REPLAY_EVENTS, type ObservedReplayEntry, type ObservedReplayResetReason, type ObservedReplayResult, type ObservedReplayStatus } from "./host-observed-replay.js";

import type { HostEvent, HostState, HostStatus, PendingRequest, RequestResponseOutcome } from "./host-connection-types.js";
export type { HostEvent, HostState, HostStatus, PendingRequest, RequestResponseOutcome };

const INIT_TIMEOUT_MS = Number(process.env.CODEX_HUB_INIT_TIMEOUT_MS || 25_000);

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
    providerCompatibility: null,
  };

  private transport: Transport | null = null;
  private activeConnectionEpoch: string | null = null;
  private lastConnectionEpoch: string | null = null;
  private listeners = new Set<(event: HostEvent) => void>();
  private readonly observedReplay = new ObservedReplayBuffer();
  private pendingRequests = new Map<string, {
    request: PendingRequest;
    nativeId: ServerRequest["id"];
    transport: Transport;
  }>();
  private activeTurnKeys = new Set<string>();
  private connecting: Promise<void> | null = null;
  private disposed = false;
  private lastUsedAt = Date.now();
  private readonly managedProcesses: HostManagedProcessManager;
  private readonly serviceForwards: SshForwardManager;

  constructor(
    host: HostRow,
    private readonly runtime: HostConnectionRuntime = defaultRuntime,
    private readonly previousCleanup?: Promise<void>,
  ) {
    this.host = host;
    this.serviceForwards = new SshForwardManager(runtime);
    this.managedProcesses = new HostManagedProcessManager(host, runtime, {
      isDisposed: () => this.disposed,
      onManagedChildExited: () => {
        this.transport?.close();
      },
    });
  }

  private get remoteCleanups(): ManagedRemoteCleanup[] {
    return this.managedProcesses.remoteCleanups;
  }

  get connected(): boolean {
    return Boolean(this.transport && !this.transport.closed);
  }

  get connectionEpoch(): string | null {
    return this.connected ? this.activeConnectionEpoch : null;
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
    return this.observedReplay.subscribe(listener);
  }

  subscribeObservedWithReplay(
    lastEventId: string | null | undefined,
    listener: ObservedCodexListener,
  ): { unsubscribe: () => void; replay: ObservedReplayResult } {
    return this.observedReplay.subscribeWithReplay(lastEventId, listener);
  }

  recordObservedEphemeral(observed: ObservedCodexEvent): void {
    this.observedReplay.emit(observed);
  }

  private emit(event: HostEvent): void {
    for (const listener of this.listeners) listener(event);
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
   * The revocation fence also rejects any in-flight or late report from this epoch.
   */
  private revokeCapabilityEvidence(connectionEpoch: string | null): void {
    try {
      revokeHostCapabilityEpoch(
        this.host.userId,
        this.host.id,
        connectionEpoch,
        this.runtime.now(),
      );
    } catch (error) {
      logManagedDiagnostic(`capability_revocation_failed code=${managedDiagnosticCode(error)}`);
    }
  }

  nextCapabilityObservationTimestamp(): number {
    return nextHostCapabilityTimestamp(
      this.host.userId,
      this.host.id,
      this.runtime.now(),
    );
  }

  /**
   * Internal adapter hook for publishing real method inventory observations
   * bound to this live transport and connectionEpoch.
   */
  async publishObservedCapabilities(
    observation: ProviderRuntimeCapabilityObservationV1 | unknown,
    now?: number,
  ): Promise<HostCapabilityEvidence | null> {
    if (
      this.disposed
      || !this.connected
      || !this.transport
      || this.transport.closed
      || !this.activeConnectionEpoch
    ) {
      return null;
    }
    const transport = this.transport;
    const connectionEpoch = this.activeConnectionEpoch;
    const published = await publishHostCapabilityInventory({
      userId: this.host.userId,
      host: this.host,
      connectionEpoch,
      observation,
      now: now ?? this.runtime.now(),
    });
    if (
      this.disposed
      || this.transport !== transport
      || transport.closed
      || this.activeConnectionEpoch !== connectionEpoch
    ) {
      this.revokeCapabilityEvidence(connectionEpoch);
      return null;
    }
    return published;
  }

  private async publishInitializeCapabilities(
    transport: Transport,
    connectionEpoch: string,
  ): Promise<void> {
    if (
      this.disposed
      || this.transport !== transport
      || transport.closed
      || this.activeConnectionEpoch !== connectionEpoch
    ) {
      return;
    }
    try {
      const persistedHost = getHost(this.host.userId, this.host.id);
      if (!persistedHost) return;
      const now = this.runtime.now();
      if (
        persistedHost.config.kind !== "agent"
        && !hasHostCapabilityRevocation(this.host.userId, this.host.id)
      ) {
        const existing = getHostRuntimeCapabilityEvidence(
          this.host.userId,
          this.host.id,
          "codex",
          now,
        );
        if (
          existing
          && existing.source === "host-report"
          && existing.hostUpdatedAt === persistedHost.updatedAt
          && existing.transport === providerRuntimeTransportForHost(persistedHost)
          && existing.capabilities.start === "supported"
          && existing.capabilities.events === "supported"
          && existing.capabilities.cancel === "supported"
          && existing.capabilities.collect === "supported"
        ) {
          // Preserve a fresh, unrevoked pre-seeded host-report row for the legacy
          // SQLite reader on first open without marking this connectionEpoch as
          // verified in capabilityPublisher (epoch-fenced readers stay fail-closed).
          return;
        }
      }
      const observedAt = nextHostCapabilityTimestamp(this.host.userId, this.host.id, now);
      // `initialize` only establishes the app-server session; it never verifies
      // codex/native/{start,events,cancel,collect}. Publish explicit all-unknown
      // evidence so stale claims are overwritten and runtime stays fail-closed.
      const observation = buildUnknownProviderRuntimeCapabilityObservation(observedAt);
      await publishHostCapabilityInventory({
        userId: this.host.userId,
        host: this.host,
        connectionEpoch,
        observation,
        now,
      });
      if (
        this.disposed
        || this.transport !== transport
        || transport.closed
        || this.activeConnectionEpoch !== connectionEpoch
      ) {
        this.revokeCapabilityEvidence(connectionEpoch);
      }
    } catch (error) {
      logManagedDiagnostic(`capability_publish_failed code=${managedDiagnosticCode(error)}`);
    }
  }

  private detachTransport(transport: Transport, connectionEpoch?: string | null): void {
    const epochToRevoke =
      connectionEpoch !== undefined
        ? connectionEpoch
        : this.transport === transport
          ? this.activeConnectionEpoch
          : null;
    if (this.transport === transport) {
      this.transport = null;
      this.activeConnectionEpoch = null;
      this.activeTurnKeys.clear();
    }
    if (epochToRevoke) {
      this.revokeCapabilityEvidence(epochToRevoke);
    }
    for (const entry of this.pendingRequests.values()) {
      if (entry.transport === transport) this.invalidateRequest(entry.request);
    }
  }

  private receiveRequest(transport: Transport, native: ServerRequest): void {
    if (this.transport !== transport || transport.closed) return;
    this.lastUsedAt = Date.now();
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
    this.lastUsedAt = Date.now();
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
        const turnKey = `${observed.threadId}:${observed.turnId}`;
        if (observed.status === "started") this.activeTurnKeys.add(turnKey);
        else this.activeTurnKeys.delete(turnKey);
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
      this.observedReplay.emit(observed);
    }
    recordCodexNotificationSpeed(this.host, notification);
    this.emit(notification);
  }

  async ensureConnected(): Promise<Transport> {
    ensureHostEnabled(this.host.config);
    if (this.disposed) throw new Error("host connection was replaced");
    if (this.managedProcesses.pendingCleanup) await this.managedProcesses.pendingCleanup;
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
    const previousVersion = this.state.serverVersion;
    ensureHostEnabled(config);
    this.state.status = "unknown";
    this.state.error = null;
    this.state.errorKind = null;
    this.state.serverVersion = null;
    this.state.codexHome = null;
    this.state.providerCompatibility = null;

    let transport: Transport;
    try {
      if (this.previousCleanup) await this.previousCleanup;
      if (this.managedProcesses.pendingCleanup) await this.managedProcesses.pendingCleanup;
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
        const remoteCodexBin = resolveSshCodexBinary(this.host);
        transport = config.codexSshTransport === "managed-websocket"
          ? await this.managedProcesses.openSshManaged(config)
          : new StdioTransport({
              command: "ssh",
              args: [
                ...sshArgs(config),
                wrapRemoteShellCommand(
                  withSshCodexLookup(remoteCodexBin, remoteCommand(config, [remoteCodexBin, "app-server"])),
                ),
              ],
              classifyFailure: classifySshStderr,
            });
      } else {
        transport = await this.managedProcesses.openLocalManaged(config);
      }
    } catch (error) {
      await this.managedProcesses.stopManagedChildren();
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
      await this.managedProcesses.stopManagedChildren();
      throw new Error("host connection was replaced");
    }

    const connectionEpoch = crypto.randomUUID();
    this.transport = transport;
    this.activeConnectionEpoch = connectionEpoch;
    this.lastConnectionEpoch = connectionEpoch;
    registerHostCapabilityEpoch(this.host.userId, this.host.id, connectionEpoch);

    transport.setHandlers({
      onNotification: (notification) => this.receiveNotification(transport, notification),
      onServerRequest: (request) => this.receiveRequest(transport, request),
      onClose: (error?: Error) => {
        if (this.transport === transport) {
          this.revokeCapabilityEvidence(connectionEpoch);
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
            clearHostActiveSpeedSessions(this.host.userId, this.host.id, "codex");
          } catch (error) {
            // Activity cleanup is best-effort and must not alter transport state.
            logManagedDiagnostic(`turn_activity_unknown_failed code=${managedDiagnosticCode(error)}`);
          }
          void this.managedProcesses.stopManagedChildren();
        }
        this.detachTransport(transport, connectionEpoch);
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
        this.detachTransport(transport, connectionEpoch);
        transport.close();
        throw new Error(state.error || "agent host is offline");
      }
      await this.publishInitializeCapabilities(transport, connectionEpoch);
      this.recordLifecycle(previousStatus, "online", null);
      return;
    }

    const timing = {
      now: this.runtime.now(),
      versionHint: previousVersion,
      versionSource: previousVersion ? "previous_initialize" as const : null,
    };
    try {
      const negotiated = await negotiateCodexAppServer({
        transport,
        capabilities: {
          experimentalApi: true,
          ...(config.kind === "ssh" && config.codexSshTransport === "managed-websocket"
            ? { requiredHumanApproval: true } : {}),
        },
        timeoutMs: boundedCodexAppServerInitTimeoutMs(
          this.runtime.initTimeoutMs ?? INIT_TIMEOUT_MS,
        ),
        timing,
        onChecking: (report) => {
          this.state.providerCompatibility = report;
        },
      });
      if (this.transport !== transport || transport.closed) throw new Error("connection closed during initialization");
      this.state.serverVersion = negotiated.result.userAgent;
      this.state.codexHome = negotiated.result.codexHome;
      this.state.providerCompatibility = negotiated.report;
      this.state.status = "online";
      this.state.lastSeenAt = Date.now();
      this.state.error = null;
      this.state.errorKind = null;
      await this.publishInitializeCapabilities(transport, connectionEpoch);
      this.recordLifecycle(previousStatus, "online", null);
    } catch (error) {
      const compatibilityError = error instanceof CodexAppServerCompatibilityError
        ? error
        : new CodexAppServerCompatibilityError(
            codexAppServerCompatibilityFailure(error, ["experimentalApi"], timing),
          );
      const message = compatibilityError.message;
      this.state.status = "offline";
      this.state.error = message;
      this.state.errorKind = "protocol-error";
      this.state.lastErrorAt = this.runtime.now();
      this.state.providerCompatibility = compatibilityError.compatibility;
      this.recordLifecycle(previousStatus, this.state.status, message);
      this.detachTransport(transport, connectionEpoch);
      transport.close();
      await this.managedProcesses.stopManagedChildren();
      throw compatibilityError;
    }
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
    if (!this.managedProcesses.token || !this.managedProcesses.terminalUrl) {
      throw new Error("managed Codex app-server is unavailable");
    }
    return {
      kind: config.kind as "local" | "ssh",
      url: this.managedProcesses.terminalUrl,
      token: this.managedProcesses.token,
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

  async request<T = unknown>(
    method: string,
    params?: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<T> {
    if (this.host.config.kind === "local" && method === "thread/resume") {
      throw new RpcError(
        method,
        "thread/resume is disabled on the long-lived local Codex HostConnection; use ephemeralTurn worker",
        -32600,
      );
    }
    const transport = await this.ensureConnected();
    signal?.throwIfAborted();
    this.lastUsedAt = Date.now();
    return transport.request<T>(method, params, timeoutMs, signal);
  }

  canSleepForIdle(now: number, idleMs: number): boolean {
    if (idleMs <= 0) return false;
    if (this.disposed || (this.host.config.kind !== "local" && this.host.config.kind !== "ssh") || !this.connected) {
      return false;
    }
    if (this.connecting) return false;
    if (this.pendingRequests.size > 0 || this.listeners.size > 0 || this.activeTurnKeys.size > 0) {
      return false;
    }
    return now - this.lastUsedAt >= idleMs;
  }

  sleepForIdle(): void {
    const transport = this.transport;
    if (!transport || this.disposed) return;
    const epochToRevoke = this.activeConnectionEpoch ?? this.lastConnectionEpoch;
    this.activeConnectionEpoch = null;
    this.state.status = "unknown";
    this.state.error = null;
    this.state.errorKind = null;
    this.detachTransport(transport, epochToRevoke);
    try {
      clearHostActiveSpeedSessions(this.host.userId, this.host.id, "codex");
    } catch {
      /* best-effort speed cleanup */
    }
    transport.close();
    void this.managedProcesses.stopManagedChildren();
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
    const epochToRevoke = this.activeConnectionEpoch ?? this.lastConnectionEpoch;
    this.activeConnectionEpoch = null;
    const transport = this.transport;
    if (this.host.updatedAt > 0 || transport !== null || epochToRevoke !== null) {
      this.revokeCapabilityEvidence(epochToRevoke);
    }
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
      this.detachTransport(transport, epochToRevoke);
    }
    const cleanup = this.managedProcesses.stopManagedChildren();
    return Promise.allSettled([
      cleanup,
      this.serviceForwards.closeAll(),
      this.connecting,
      this.previousCleanup,
    ]).then(() => undefined);
  }
}
