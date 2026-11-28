import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { StdioTransport, WebSocketTransport, type Notification, type ServerRequest, type Transport } from "./transport.js";
import { env } from "../env.js";
import type { HostConfig, HostRow } from "../db.js";
import { agentHostState, agentTransportFor, agentVersionFor } from "../agents.js";

export type HostStatus = "unknown" | "online" | "offline" | "auth-required";

export interface HostState {
  status: HostStatus;
  lastSeenAt: number | null;
  error: string | null;
  serverVersion: string | null;
  codexHome: string | null;
}

export type HostEvent = Notification | ServerRequest;

export interface PendingRequest extends ServerRequest {
  id: string;
  hostId: string;
  userId: string;
  at: number;
}

const INIT_TIMEOUT_MS = Number(process.env.CODEX_HUB_INIT_TIMEOUT_MS || 25_000);

export function managedCodexAppServerPort(hostId: string): number {
  return 20_000 + (
    parseInt(crypto.createHash("sha1").update(hostId).digest("hex").slice(0, 6), 16) % 20_000
  );
}

function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function sshArgs(config: HostConfig): string[] {
  const args = ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15"];
  if (config.sshKeyPath) args.push("-i", config.sshKeyPath, "-o", "IdentitiesOnly=yes");
  if (config.sshPort) args.push("-p", String(config.sshPort));
  const target = String(config.sshTarget || "").trim();
  if (!target) throw new Error("sshTarget is required for an ssh host");
  args.push("--", target);
  return args;
}

function remoteCommand(config: HostConfig, command: string[]): string {
  const parts = command.map(quote);
  if (config.codexHome) parts.unshift(`CODEX_HOME=${quote(config.codexHome)}`);
  return parts.join(" ");
}

export function runRemote(
  config: HostConfig,
  command: string[],
  timeoutMs = 30_000,
): { ok: boolean; stdout: string; stderr: string; code: number | null } {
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

/** Same as runRemote, but forwards a buffer to the remote stdin. */
export function runRemoteInput(
  config: HostConfig,
  command: string[],
  input: Buffer,
  timeoutMs = 60_000,
): { ok: boolean; stdout: string; stderr: string } {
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

export class HostConnection {
  readonly host: HostRow;
  readonly state: HostState = {
    status: "unknown",
    lastSeenAt: null,
    error: null,
    serverVersion: null,
    codexHome: null,
  };

  private transport: Transport | null = null;
  private managedChild: ReturnType<typeof spawn> | null = null;
  private listeners = new Set<(event: HostEvent) => void>();
  private pendingRequests = new Map<string, {
    request: PendingRequest;
    nativeId: ServerRequest["id"];
    transport: Transport;
  }>();
  private connecting: Promise<void> | null = null;
  private disposed = false;
  private lastUsedAt = Date.now();
  private managedToken: string | null = null;

  constructor(host: HostRow) {
    this.host = host;
  }

  get connected(): boolean {
    return Boolean(this.transport && !this.transport.closed);
  }

  get idleForMs(): number {
    return Date.now() - this.lastUsedAt;
  }

  subscribe(listener: (event: HostEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: HostEvent): void {
    for (const listener of this.listeners) listener(event);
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
    if (notification.method === "serverRequest/resolved") {
      const { requestId, threadId } = notification.params;
      const entry = [...this.pendingRequests.values()].find((entry) =>
        entry.nativeId === requestId && entry.request.params.threadId === threadId,
      );
      if (entry) this.invalidateRequest(entry.request);
      return;
    }
    this.emit(notification);
  }

  async ensureConnected(): Promise<Transport> {
    if (this.disposed) throw new Error("host connection was replaced");
    if (!this.connecting && this.transport && !this.transport.closed) {
      this.lastUsedAt = Date.now();
      return this.transport;
    }
    this.connecting ??= this.open();
    try {
      await this.connecting;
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
    this.state.status = "unknown";
    this.state.error = null;

    let transport: Transport;
    try {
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
        transport = new StdioTransport({
          command: "ssh",
          args: [...sshArgs(config), remoteCommand(config, [config.codexBin || env.codexBin, "app-server", "proxy"])],
        });
      } else {
        transport = await this.openLocalManaged(config);
      }
    } catch (error) {
      this.state.status = "offline";
      this.state.error = (error as Error).message;
      throw error;
    }

    if (this.disposed) {
      transport.close();
      throw new Error("host connection was replaced");
    }
    this.transport = transport;
    transport.setHandlers({
      onNotification: (notification) => this.receiveNotification(transport, notification),
      onServerRequest: (request) => this.receiveRequest(transport, request),
      onClose: (error?: Error) => {
        if (this.transport === transport) {
          this.state.status = "offline";
          this.state.error = error?.message ?? "connection closed";
        }
        this.detachTransport(transport);
      },
    });

    if (config.kind === "agent") {
      const state = agentHostState(this.host.userId, this.host.id);
      this.state.serverVersion = agentVersionFor(this.host.userId, this.host.id) ?? "agent";
      this.state.status = state.state === "offline" ? "offline" : "online";
      this.state.error = state.error;
      this.state.lastSeenAt = Date.now();
      if (state.state === "offline") {
        transport.close();
        this.transport = null;
        throw new Error(state.error || "agent host is offline");
      }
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
          capabilities: { experimentalApi: true },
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
    } catch (error) {
      const message = (error as Error).message || "initialize failed";
      this.state.status = /auth|login/i.test(message) ? "auth-required" : "offline";
      this.state.error = message;
      this.detachTransport(transport);
      transport.close();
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
    const bin = config.codexBin || env.codexBin;
    const token = crypto.randomBytes(32).toString("hex");
    this.managedToken = token;
    const child = spawn(bin, [
      "app-server",
      "--listen", `ws://127.0.0.1:${port}`,
      "--ws-auth", "capability-token",
      "--ws-token-sha256", crypto.createHash("sha256").update(token).digest("hex"),
    ], {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
      env: { ...process.env, ...(config.codexHome ? { CODEX_HOME: config.codexHome } : {}) },
    });
    this.managedChild = child;
    const started = Date.now();
    while (Date.now() - started < 15_000) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (child.exitCode !== null) {
        throw new Error(`codex app-server exited with code ${child.exitCode}`);
      }
      try {
        const response = await fetch(`http://127.0.0.1:${port}/readyz`);
        if (response.ok) break;
      } catch {
        /* not ready yet */
      }
    }
    const transport = new WebSocketTransport(`ws://127.0.0.1:${port}`, {
      Authorization: `Bearer ${token}`,
    });
    await transport.ready();
    return transport;
  }

  async managedCodexTerminalTarget(): Promise<{
    url: string;
    token: string;
    binary: string;
    codexHome?: string;
  }> {
    if (this.host.config.kind !== "local") {
      throw new Error("Native Codex terminal is currently available only on the Gateway host");
    }
    await this.ensureConnected();
    if (!this.managedToken) throw new Error("managed Codex app-server is unavailable");
    return {
      url: `ws://127.0.0.1:${managedCodexAppServerPort(this.host.id)}`,
      token: this.managedToken,
      binary: this.host.config.codexBin || env.codexBin,
      ...(this.host.config.codexHome ? { codexHome: this.host.config.codexHome } : {}),
    };
  }

  async request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    const transport = await this.ensureConnected();
    return transport.request<T>(method, params, timeoutMs);
  }

  respond(id: string, result: unknown, expectedThreadId?: string): boolean {
    const entry = this.pendingRequests.get(id);
    if (!entry || entry.transport !== this.transport || entry.transport.closed) return false;
    if (entry.request.params.threadId !== expectedThreadId) return false;
    try {
      entry.transport.respond(entry.nativeId, result);
      return this.transport === entry.transport && !entry.transport.closed;
    } catch {
      return false;
    } finally {
      if (this.pendingRequests.has(id)) this.invalidateRequest(entry.request);
    }
  }

  close(): void {
    this.disposed = true;
    const transport = this.transport;
    if (transport) {
      transport.close();
      this.detachTransport(transport);
    }
    try {
      this.managedChild?.kill();
    } catch {
      /* ignore */
    }
    this.managedChild = null;
  }
}
