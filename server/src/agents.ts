import crypto from "node:crypto";
import type { WebSocket } from "ws";
import {
  agentForTokenHash,
  getHost,
  insertHost,
  listHosts,
  touchAgent,
  updateHost,
  type HostConfig,
} from "./db.js";
import type { HostEvent } from "./rpc/host-connection.js";
import type { Transport } from "./rpc/transport.js";
import { ensureHostEnabled } from "./hostDisabled.js";
import type { HostPlatform } from "./contracts.js";

export interface AgentHostInfo {
  alias: string;
  label?: string;
  codexHome?: string;
  version?: string;
  platform?: HostPlatform;
  state?: "online" | "offline" | "starting";
  error?: string;
  providers?: string[];
  requestScope?: "connection";
}

export interface AgentSession {
  agentId: string;
  userId: string;
  socket: WebSocket | null;
  outbox: Record<string, unknown>[];
  hosts: Map<string, AgentHostInfo>;
  pending: Map<string, Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>>;
  tailPending: Map<number, { resolve: (value: string) => void; reject: (error: Error) => void }>;
  execPending: Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>;
  servicePending: Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>;
  queuePending: Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>;
  agyPending: Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>;
  agyListeners: Map<string, Set<(conversationId: string, event: Record<string, unknown>) => void>>;
  listeners: Map<string, Set<(event: HostEvent) => void>>;
  closeListeners: Set<() => void>;
  seenServerRequests: Set<string>;
  connectedAt: number;
  lastFrameAt: number;
}

const sessions = new Map<string, AgentSession>();
const AGENT_LINK_TIMEOUT_MS = 45_000;
const AGENT_REQUEST_HISTORY_LIMIT = 2_000;
const AGENT_PENDING_PER_HOST_LIMIT = 256;
const AGENT_PENDING_TOTAL_LIMIT = 1_024;
const AGENT_PENDING_SINGLE_LIMIT = 256;
const agentRequestHistory = new Map<string, Set<string>>();
let nextAgentRequestId = 1;
let serviceSocketHandler: ((frame: Record<string, unknown>) => void) | null = null;
let agentClosedHandler: ((agentId: string) => void) | null = null;

/**
 * Approval identities survive a reconnect. A delayed frame from the previous
 * link must not revive an approval the Hub already invalidated, and the memory
 * used for that guarantee stays bounded per Agent.
 */
function requestHistoryFor(agentId: string): Set<string> {
  let history = agentRequestHistory.get(agentId);
  if (!history) {
    history = new Set();
    agentRequestHistory.set(agentId, history);
  }
  return history;
}

export function clearAgentRequestHistory(agentId: string): void {
  agentRequestHistory.delete(agentId);
}

function pendingTotal(session: AgentSession): number {
  let total = 0;
  for (const map of session.pending.values()) total += map.size;
  return total;
}

function assertPendingCapacity(map: { size: number }, label: string): void {
  if (map.size >= AGENT_PENDING_SINGLE_LIMIT) {
    throw new Error(`too many pending agent ${label} requests`);
  }
}

function trackRequestHistory(session: AgentSession, key: string): void {
  session.seenServerRequests.add(key);
  if (session.seenServerRequests.size <= AGENT_REQUEST_HISTORY_LIMIT) return;
  const oldest = session.seenServerRequests.values().next().value;
  if (oldest !== undefined) session.seenServerRequests.delete(oldest);
}

export function onAgentServiceSocket(
  handler: (frame: Record<string, unknown>) => void,
): void {
  serviceSocketHandler = handler;
}

export function onAgentSocketClosed(handler: (agentId: string) => void): void {
  agentClosedHandler = handler;
}

export function agentTokenHash(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export function hostIdForAlias(agentId: string, alias: string): string {
  const hex = crypto.createHash("sha1").update(`${agentId}:${alias}`).digest("hex").slice(0, 32);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join("-");
}

export function agentSessionFor(userId: string, hostId: string): AgentSession | null {
  for (const session of sessions.values()) {
    if (session.userId !== userId) continue;
    for (const alias of session.hosts.keys()) {
      if (hostIdForAlias(session.agentId, alias) === hostId) return session;
    }
  }
  return null;
}

export function agentHasRecentHeartbeat(session: AgentSession): boolean {
  return Date.now() - session.lastFrameAt <= AGENT_LINK_TIMEOUT_MS;
}

export function liveAgentsFor(userId: string): AgentSession[] {
  return [...sessions.values()].filter(
    (session) => session.userId === userId && agentHasRecentHeartbeat(session),
  );
}

function send(session: AgentSession, frame: Record<string, unknown>): void {
  if (!session.socket) {
    if (session.outbox.length < 500) session.outbox.push(frame);
    return;
  }
  try {
    session.socket.send(JSON.stringify(frame));
  } catch {
    if (session.outbox.length < 500) session.outbox.push(frame);
  }
}

/** Upsert one host row per agent alias and keep its config in sync. */
export function syncAgentHosts(session: AgentSession, hosts: AgentHostInfo[]): void {
  const existing = listHosts(session.userId);
  for (const info of hosts) {
    const alias = String(info.alias || "").trim();
    if (!alias) continue;
    session.hosts.set(alias, { ...session.hosts.get(alias), ...info });
    const id = hostIdForAlias(session.agentId, alias);
    const row = existing.find((host) => host.id === id);
    const platform =
      info.platform === "win32" || info.platform === "posix" || info.platform === "unknown"
        ? info.platform
        : row?.config.platform;
    const config: HostConfig = {
      name: info.label?.trim() || alias,
      kind: "agent",
      agentId: session.agentId,
      agentAlias: alias,
      codexHome: info.codexHome,
      providers: Array.isArray(info.providers) ? info.providers.map(String) : ["codex"],
    };
    if (platform) config.platform = platform;
    if (row) updateHost(session.userId, id, { ...config, enabled: row.config.enabled !== false });
    else insertHost(session.userId, id, { ...config, enabled: true });
  }
}

export function agentHostState(userId: string, hostId: string): { state: string; error: string | null } {
  const session = agentSessionFor(userId, hostId);
  if (!session) return { state: "offline", error: "agent is not connected" };
  if (!agentHasRecentHeartbeat(session)) {
    return { state: "offline", error: "agent link is stale (no heartbeat)" };
  }
  for (const [alias, info] of session.hosts) {
    if (hostIdForAlias(session.agentId, alias) !== hostId) continue;
    return {
      state: info.state === "offline" ? "offline" : "online",
      error: info.error ?? null,
    };
  }
  return { state: "offline", error: "agent does not report this host" };
}

export function registerAgentSocket(socket: WebSocket, token: string): AgentSession | null {
  const agent = agentForTokenHash(agentTokenHash(token));
  if (!agent) return null;
  const previous = sessions.get(agent.id);
  if (previous) {
    dropAgentSocket(agent.id, previous);
    try {
      previous.socket?.close();
    } catch {
      /* ignore */
    }
  }
  const session: AgentSession = {
    agentId: agent.id,
    userId: agent.userId,
    socket,
    outbox: [],
    hosts: new Map(),
    pending: new Map(),
    tailPending: new Map(),
    execPending: new Map(),
    servicePending: new Map(),
    queuePending: new Map(),
    agyPending: new Map(),
    agyListeners: new Map(),
    listeners: new Map(),
    closeListeners: new Set(),
    seenServerRequests: requestHistoryFor(agent.id),
    connectedAt: Date.now(),
    lastFrameAt: Date.now(),
  };
  sessions.set(agent.id, session);
  touchAgent(agent.id);
  return session;
}

export function dropAgentSocket(agentId: string, expectedSession?: AgentSession): void {
  const session = sessions.get(agentId);
  if (!session || (expectedSession && session !== expectedSession)) return;
  sessions.delete(agentId);
  for (const listener of session.closeListeners) listener();
  session.closeListeners.clear();
  agentClosedHandler?.(agentId);
  for (const map of session.pending.values()) {
    for (const entry of map.values()) entry.reject(new Error("agent disconnected"));
  }
  session.pending.clear();
  for (const entry of session.tailPending.values()) entry.reject(new Error("agent disconnected"));
  session.tailPending.clear();
  for (const entry of session.execPending.values()) entry.reject(new Error("agent disconnected"));
  session.execPending.clear();
  for (const entry of session.servicePending.values()) entry.reject(new Error("agent disconnected"));
  session.servicePending.clear();
  for (const entry of session.queuePending.values()) entry.reject(new Error("agent disconnected"));
  session.queuePending.clear();
  for (const entry of session.agyPending.values()) entry.reject(new Error("agent disconnected"));
  session.agyPending.clear();
}

/** HTTP transport: the agent polls for frames and posts its own. */
export function pollAgentFrames(token: string): { session: AgentSession; frames: Record<string, unknown>[] } | null {
  const agent = agentForTokenHash(agentTokenHash(token));
  if (!agent) return null;
  const existing = sessions.get(agent.id);
  if (existing) {
    touchAgent(agent.id);
    existing.lastFrameAt = Date.now();
    const frames = existing.outbox.splice(0, existing.outbox.length);
    return { session: existing, frames };
  }
  const session: AgentSession = {
    agentId: agent.id,
    userId: agent.userId,
    socket: null,
    outbox: [],
    hosts: new Map(),
    pending: new Map(),
    tailPending: new Map(),
    execPending: new Map(),
    servicePending: new Map(),
    queuePending: new Map(),
    agyPending: new Map(),
    agyListeners: new Map(),
    listeners: new Map(),
    closeListeners: new Set(),
    seenServerRequests: requestHistoryFor(agent.id),
    connectedAt: Date.now(),
    lastFrameAt: Date.now(),
  };
  sessions.set(agent.id, session);
  touchAgent(agent.id);
  return { session, frames: [] };
}

export function agentSessionByToken(token: string): AgentSession | null {
  const agent = agentForTokenHash(agentTokenHash(token));
  if (!agent) return null;
  return sessions.get(agent.id) ?? null;
}

export function handleAgentFrame(session: AgentSession, frame: Record<string, unknown>): void {
  if (sessions.get(session.agentId) !== session) return;
  session.lastFrameAt = Date.now();
  const type = String(frame.t ?? "");
  if (type === "bye") {
    dropAgentSocket(session.agentId, session);
    try {
      session.socket?.close();
    } catch {
      /* already closed */
    }
    return;
  }
  if (type === "svcws") {
    serviceSocketHandler?.(frame);
    return;
  }
  if (type === "hello") {
    const hosts = Array.isArray(frame.hosts) ? (frame.hosts as AgentHostInfo[]) : [];
    syncAgentHosts(session, hosts);
    send(session, { t: "ready", hosts: hosts.map((info) => hostIdForAlias(session.agentId, String(info.alias))) });
    return;
  }
  if (type === "host") {
    const alias = String(frame.alias ?? "");
    const info = session.hosts.get(alias);
    if (info) {
      info.state = String(frame.state ?? "offline") as AgentHostInfo["state"];
      info.error = frame.error ? String(frame.error) : undefined;
    }
    return;
  }
  if (type === "rpcResult") {
    const hostId = String(frame.hostId ?? "");
    const id = Number(frame.id ?? 0);
    const entry = session.pending.get(hostId)?.get(id);
    if (!entry) {
      process.stdout.write(`[agent] dropped rpcResult host=${hostId} id=${id}\n`);
      return;
    }
    session.pending.get(hostId)!.delete(id);
    const error = frame.error as { message?: string } | undefined;
    if (error) entry.reject(new Error(error.message || "agent rpc error"));
    else entry.resolve(frame.result);
    return;
  }
  if (type === "tailResult" || type === "windowResult") {
    const id = Number(frame.id ?? 0);
    const entry = session.tailPending.get(id);
    if (!entry) return;
    session.tailPending.delete(id);
    entry.resolve(String(frame.text ?? ""));
    return;
  }
  if (type === "execResult") {
    const id = Number(frame.id ?? 0);
    const entry = session.execPending.get(id);
    if (!entry) return;
    session.execPending.delete(id);
    const error = frame.error as { message?: string } | string | undefined;
    if (error) {
      entry.reject(
        new Error(typeof error === "string" ? error : error.message || "agent exec failed"),
      );
    } else {
      entry.resolve(frame.result);
    }
    return;
  }
  if (type === "serviceResult") {
    const id = Number(frame.id ?? 0);
    const entry = session.servicePending.get(id);
    if (!entry) return;
    session.servicePending.delete(id);
    const error = frame.error as { message?: string } | string | undefined;
    if (error) {
      entry.reject(
        new Error(typeof error === "string" ? error : error.message || "agent service failed"),
      );
    } else {
      entry.resolve(frame.result);
    }
    return;
  }
  if (type === "queueResult") {
    const id = Number(frame.id ?? 0);
    const entry = session.queuePending.get(id);
    if (!entry) return;
    session.queuePending.delete(id);
    const error = frame.error as { message?: string } | string | undefined;
    if (error) {
      entry.reject(
        new Error(typeof error === "string" ? error : error.message || "agent queue failed"),
      );
    } else {
      entry.resolve(frame.result);
    }
    return;
  }
  if (type === "agyResult") {
    const id = Number(frame.id ?? 0);
    const entry = session.agyPending.get(id);
    if (!entry) return;
    session.agyPending.delete(id);
    const error = frame.error as { message?: string } | undefined;
    if (error) entry.reject(new Error(error.message || "agent agy error"));
    else entry.resolve(frame.result);
    return;
  }
  if (type === "agyEvent") {
    const hostId = String(frame.hostId ?? "");
    const conversationId = String(frame.conversationId ?? "");
    const event = frame.event as Record<string, unknown> | undefined;
    if (!event) return;
    const listeners = session.agyListeners.get(`${hostId}:${conversationId}`);
    if (!listeners) return;
    for (const listener of listeners) listener(conversationId, event);
    return;
  }
  if (type === "notify" || type === "srvReq") {
    if (type === "srvReq" && (frame.requestScope !== "connection" || typeof frame.id !== "string")) return;
    const hostId = String(frame.hostId ?? "");
    const params = (frame.params as Record<string, unknown>) ?? {};
    const requestId = type === "srvReq" ? frame.id
      : frame.method === "serverRequest/resolved" ? params.requestId : undefined;
    if (typeof requestId === "string") {
      const key = `${hostId}:${requestId}`;
      // Poll batches can retry or arrive out of order. An invalidation also
      // reserves the ID, so a delayed request cannot revive an old approval.
      if (type === "srvReq" && session.seenServerRequests.has(key)) return;
      trackRequestHistory(session, key);
    }
    const listeners = session.listeners.get(hostId);
    if (!listeners) return;
    const event =
      type === "notify"
        ? { method: String(frame.method ?? ""), params }
        : {
            id: (frame.id as number | string) ?? 0,
            method: String(frame.method ?? ""),
            params,
          };
    for (const listener of listeners) listener(event as HostEvent);
    return;
  }
  if (type === "helloResult" || type === "ready") return;
}

export function subscribeAgentHost(
  session: AgentSession,
  hostId: string,
  listener: (event: HostEvent) => void,
): () => void {
  const set = session.listeners.get(hostId) ?? new Set<(event: HostEvent) => void>();
  set.add(listener);
  session.listeners.set(hostId, set);
  return () => {
    set.delete(listener);
    if (!set.size) session.listeners.delete(hostId);
  };
}

function agentRespond(session: AgentSession, hostId: string, requestId: number | string, result: unknown): void {
  if (sessions.get(session.agentId) !== session || !agentHasRecentHeartbeat(session)) {
    throw new Error("agent link is no longer available");
  }
  const frame = { t: "srvResp", hostId, id: requestId, result };
  if (session.socket) {
    if (session.socket.readyState !== 1) throw new Error("agent socket is not open");
    session.socket.send(JSON.stringify(frame));
  } else {
    if (session.outbox.length >= 500) throw new Error("agent response queue is full");
    session.outbox.push(frame);
  }
}

export async function agentTail(
  session: AgentSession,
  hostId: string,
  path: string,
  bytes: number,
  timeoutMs = 15_000,
): Promise<string> {
  const id = nextAgentRequestId++;
  assertPendingCapacity(session.tailPending, "tail");
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (session.tailPending.delete(id)) reject(new Error("agent tail timed out"));
    }, timeoutMs);
    session.tailPending.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    send(session, { t: "tail", hostId, id, path, bytes });
  });
}

export async function agentWindow(
  session: AgentSession,
  hostId: string,
  path: string,
  turns: number,
  timeoutMs = 30_000,
): Promise<string> {
  const id = nextAgentRequestId++;
  assertPendingCapacity(session.tailPending, "window");
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (session.tailPending.delete(id)) reject(new Error("agent window timed out"));
    }, timeoutMs);
    session.tailPending.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    send(session, { t: "window", hostId, id, path, turns });
  });
}

export async function agentExec(
  session: AgentSession,
  hostId: string,
  command: string,
  cwd: string,
  timeoutMs = 125_000,
): Promise<unknown> {
  const id = nextAgentRequestId++;
  assertPendingCapacity(session.execPending, "exec");
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (session.execPending.delete(id)) reject(new Error("agent exec timed out"));
    }, timeoutMs);
    session.execPending.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    send(session, { t: "exec", hostId, id, command, cwd });
  });
}

export async function agentAgy(
  session: AgentSession,
  hostId: string,
  op: string,
  params: Record<string, unknown> = {},
  timeoutMs = 60_000,
): Promise<unknown> {
  const id = nextAgentRequestId++;
  assertPendingCapacity(session.agyPending, "agy");
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (session.agyPending.delete(id)) reject(new Error(`agent agy ${op} timed out`));
    }, timeoutMs);
    session.agyPending.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    send(session, { t: "agy", hostId, id, op, ...params });
  });
}

export function subscribeAgentAgy(
  session: AgentSession,
  hostId: string,
  conversationId: string,
  listener: (conversationId: string, event: Record<string, unknown>) => void,
): () => void {
  const key = `${hostId}:${conversationId}`;
  const set =
    session.agyListeners.get(key) ??
    new Set<(conversationId: string, event: Record<string, unknown>) => void>();
  set.add(listener);
  session.agyListeners.set(key, set);
  return () => {
    set.delete(listener);
    if (!set.size) session.agyListeners.delete(key);
  };
}

/** Transport backed by one agent host, so the rest of the hub is unchanged. */
export class AgentTransport implements Transport {
  closed = false;
  private readonly session: AgentSession;
  private readonly hostId: string;
  private handlers: {
    onNotification?: (event: HostEvent) => void;
    onServerRequest?: (event: HostEvent) => void;
    onClose?: (error?: Error) => void;
  } = {};
  private unsubscribe: (() => void) | null = null;
  private readonly onSessionClose = () => this.close();

  constructor(session: AgentSession, hostId: string) {
    this.session = session;
    this.hostId = hostId;
    session.closeListeners.add(this.onSessionClose);
  }

  setHandlers(handlers: {
    onNotification?: (event: HostEvent) => void;
    onServerRequest?: (event: HostEvent) => void;
    onClose?: (error?: Error) => void;
  }): void {
    this.handlers = handlers;
    this.unsubscribe?.();
    this.unsubscribe = subscribeAgentHost(this.session, this.hostId, (event) => {
      if ("id" in event) this.handlers.onServerRequest?.(event);
      else this.handlers.onNotification?.(event);
    });
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs = 60_000): Promise<T> {
    if (this.closed) return Promise.reject(new Error("agent transport closed"));
    if (!agentHasRecentHeartbeat(this.session)) {
      return Promise.reject(new Error("agent link is stale (no heartbeat)"));
    }
    const startedAt = Date.now();
    const id = nextAgentRequestId++;
    const hostPending =
      this.session.pending.get(this.hostId) ??
      new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
    if (hostPending.size >= AGENT_PENDING_PER_HOST_LIMIT) {
      return Promise.reject(new Error("too many pending agent rpc requests"));
    }
    if (pendingTotal(this.session) >= AGENT_PENDING_TOTAL_LIMIT) {
      return Promise.reject(new Error("agent rpc request budget exhausted"));
    }
    this.session.pending.set(this.hostId, hostPending);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!hostPending.delete(id)) return;
        reject(new Error(`${method} timed out on agent host`));
      }, timeoutMs);
      // The app-server protocol has no idempotency key. An automatic replay
      // could execute the same method twice, so a timed-out request settles
      // here instead of being re-sent on the same id.
      const cleanup = (): void => {
        clearTimeout(timer);
      };
      hostPending.set(id, {
        resolve: (value: unknown) => {
          cleanup();
          const ms = Date.now() - startedAt;
          process.stdout.write(`[agent] rpc ${method} ${ms}ms\n`);
          resolve(value as T);
        },
        reject: (error: Error) => {
          cleanup();
          const ms = Date.now() - startedAt;
          if (ms > 2000) process.stdout.write(`[agent] failed rpc ${method} ${ms}ms: ${error.message}\n`);
          reject(error);
        },
      });
      send(this.session, { t: "rpc", hostId: this.hostId, id, method, params: params ?? {} });
    });
  }

  notify(): void {
    /* the hub never sends notifications to a host */
  }

  respond(id: number | string, result: unknown): void {
    agentRespond(this.session, this.hostId, id, result);
  }

  respondError(id: number | string, code: number, message: string): void {
    agentRespond(this.session, this.hostId, id, { error: { code, message } });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe?.();
    this.session.closeListeners.delete(this.onSessionClose);
    this.handlers.onClose?.();
  }
}

export function agentTransportFor(userId: string, hostId: string): AgentTransport | null {
  const session = agentSessionFor(userId, hostId);
  if (!session || !agentHasRecentHeartbeat(session)) return null;
  return new AgentTransport(session, hostId);
}

export function agentVersionFor(userId: string, hostId: string): string | null {
  const session = agentSessionFor(userId, hostId);
  if (!session || !agentHasRecentHeartbeat(session)) return null;
  for (const [alias, info] of session.hosts) {
    if (hostIdForAlias(session.agentId, alias) === hostId) return info.version ?? null;
  }
  return null;
}

export function agentHostsForUser(userId: string): string[] {
  return listHosts(userId)
    .filter((host) => host.config.kind === "agent")
    .map((host) => host.id);
}

export function hostRowForAgent(userId: string, hostId: string): ReturnType<typeof getHost> {
  return getHost(userId, hostId);
}

export async function agentTailForConfig(
  config: HostConfig,
  path: string,
  bytes: number,
): Promise<string> {
  ensureHostEnabled(config);
  const session = sessions.get(String(config.agentId ?? ""));
  if (!session) throw new Error("agent is not connected");
  const hostId = hostIdForAlias(session.agentId, String(config.agentAlias ?? ""));
  return agentTail(session, hostId, path, bytes);
}

export async function agentWindowForConfig(
  config: HostConfig,
  path: string,
  turns: number,
): Promise<string> {
  ensureHostEnabled(config);
  const session = sessions.get(String(config.agentId ?? ""));
  if (!session) throw new Error("agent is not connected");
  const hostId = hostIdForAlias(session.agentId, String(config.agentAlias ?? ""));
  return agentWindow(session, hostId, path, turns);
}

export async function agentService(
  session: AgentSession,
  hostId: string,
  spec: unknown,
  timeoutMs = 60_000,
): Promise<unknown> {
  const id = nextAgentRequestId++;
  assertPendingCapacity(session.servicePending, "service");
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (session.servicePending.delete(id)) reject(new Error("agent service timed out"));
    }, timeoutMs);
    session.servicePending.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    send(session, { t: "service", hostId, id, spec });
  });
}

export async function agentExecForConfig(
  config: HostConfig,
  command: string,
  cwd: string,
  timeoutMs = 125_000,
): Promise<unknown> {
  ensureHostEnabled(config);
  const session = sessions.get(String(config.agentId ?? ""));
  if (!session) throw new Error("agent is not connected");
  const hostId = hostIdForAlias(session.agentId, String(config.agentAlias ?? ""));
  return agentExec(session, hostId, command, cwd, timeoutMs);
}

export async function agentServiceForConfig(
  config: HostConfig,
  spec: unknown,
): Promise<unknown> {
  ensureHostEnabled(config);
  const session = sessions.get(String(config.agentId ?? ""));
  if (!session) throw new Error("agent is not connected");
  const hostId = hostIdForAlias(session.agentId, String(config.agentAlias ?? ""));
  return agentService(session, hostId, spec);
}

/** Push one duplex service-socket frame to the agent that owns the host. */
export function agentServiceSocketForHost(
  agentId: string,
  hostId: string,
  frame: Record<string, unknown>,
): boolean {
  const session = sessions.get(agentId);
  if (!session) return false;
  send(session, { ...frame, hostId });
  return true;
}

/** Queue a follow-up on the machine that owns the thread, not on the hub. */
export async function agentQueueForConfig(
  config: HostConfig,
  threadId: string,
  text: string,
  timeoutMs = 120_000,
): Promise<{ ok?: boolean; stdout?: string; stderr?: string }> {
  ensureHostEnabled(config);
  const session = sessions.get(String(config.agentId ?? ""));
  if (!session) throw new Error("agent is not connected");
  const hostId = hostIdForAlias(session.agentId, String(config.agentAlias ?? ""));
  const id = nextAgentRequestId++;
  assertPendingCapacity(session.queuePending, "queue");
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (session.queuePending.delete(id)) reject(new Error("agent queue timed out"));
    }, timeoutMs);
    session.queuePending.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value as { ok?: boolean; stdout?: string; stderr?: string });
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    send(session, { t: "queue", hostId, id, threadId, text });
  });
}
