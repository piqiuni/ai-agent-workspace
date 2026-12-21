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
} from "../db.js";
import type { HostEvent } from "../rpc/host-connection.js";
import {
  AGENT_LINK_TIMEOUT_MS,
  AGENT_PENDING_SINGLE_LIMIT,
  AGENT_REQUEST_HISTORY_LIMIT,
  type AgentHostInfo,
  type AgentSession,
} from "./types.js";

const sessions = new Map<string, AgentSession>();
const quarantinedAgents = new Map<
  string,
  { reason: string; instanceId: string | null; at: number }
>();
const agentRequestHistory = new Map<string, Set<string>>();
let nextAgentRequestId = 1;
let serviceSocketHandler: ((frame: Record<string, unknown>) => void) | null = null;
let agentClosedHandler: ((agentId: string) => void) | null = null;

export function allocateAgentRequestId(): number {
  return nextAgentRequestId++;
}

export function getAgentSession(agentId: string): AgentSession | undefined {
  return sessions.get(agentId);
}

export function agentQuarantineFor(agentId: string): string | null {
  return quarantinedAgents.get(agentId)?.reason ?? null;
}

export function acceptAgentInstance(
  session: AgentSession,
  instanceId: string | null,
): boolean {
  const quarantine = quarantinedAgents.get(session.agentId);
  if (!quarantine) {
    session.agentInstanceId = instanceId;
    return true;
  }
  if (!instanceId || instanceId === quarantine.instanceId) return false;
  quarantinedAgents.delete(session.agentId);
  session.agentInstanceId = instanceId;
  session.quarantined = false;
  session.quarantineReason = null;
  return true;
}

export function quarantineAgentSession(session: AgentSession, reason: string): void {
  const safeReason = String(reason || "agent cancellation could not be confirmed").slice(0, 200);
  quarantinedAgents.set(session.agentId, {
    reason: safeReason,
    instanceId: session.agentInstanceId,
    at: Date.now(),
  });
  session.quarantined = true;
  session.quarantineReason = safeReason;
  if (sessions.get(session.agentId) !== session) return;
  const socket = session.socket;
  dropAgentSocket(session.agentId, session);
  try {
    if (socket && "terminate" in socket && typeof socket.terminate === "function") {
      socket.terminate();
    } else {
      socket?.close(1012, "agent session quarantined");
    }
  } catch {
    /* the transport is already gone */
  }
}

export function clearAgentQuarantineForTests(agentId: string): void {
  quarantinedAgents.delete(agentId);
}

export function getServiceSocketHandler(): ((frame: Record<string, unknown>) => void) | null {
  return serviceSocketHandler;
}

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

export function pendingTotal(session: AgentSession): number {
  let total = 0;
  for (const map of session.pending.values()) total += map.size;
  return total;
}

export function assertPendingCapacity(map: { size: number }, label: string): void {
  if (map.size >= AGENT_PENDING_SINGLE_LIMIT) {
    throw new Error(`too many pending agent ${label} requests`);
  }
}

export function trackRequestHistory(session: AgentSession, key: string): void {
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
    if (session.quarantined) continue;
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
    (session) =>
      session.userId === userId &&
      !session.quarantined &&
      agentHasRecentHeartbeat(session),
  );
}

export function sendAgentFrame(session: AgentSession, frame: Record<string, unknown>): void {
  if (session.quarantined) throw new Error("agent session is quarantined");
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

function createAgentSession(
  agentId: string,
  userId: string,
  socket: WebSocket | null,
): AgentSession {
  const now = Date.now();
  const quarantine = quarantinedAgents.get(agentId);
  return {
    agentId,
    userId,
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
    seenServerRequests: requestHistoryFor(agentId),
    connectedAt: now,
    lastFrameAt: now,
    agentInstanceId: null,
    quarantined: Boolean(quarantine),
    quarantineReason: quarantine?.reason ?? null,
  };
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
  const session = createAgentSession(agent.id, agent.userId, socket);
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
  const session = createAgentSession(agent.id, agent.userId, null);
  sessions.set(agent.id, session);
  touchAgent(agent.id);
  return { session, frames: [] };
}

export function agentSessionByToken(token: string): AgentSession | null {
  const agent = agentForTokenHash(agentTokenHash(token));
  if (!agent) return null;
  return sessions.get(agent.id) ?? null;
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
