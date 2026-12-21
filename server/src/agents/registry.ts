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
  reconstructHostProbeCapacityReservations,
  releaseHostProbeCapacity,
  type HostProbeLane,
} from "../hostProbeScheduler.js";
import {
  deletePersistedAgentStateForTests,
  listPersistedAgentCapacityRecoveryAudit,
  loadPersistedAgentOwnership,
  loadPersistedCapacityQuarantines,
  loadReservedHostProbeCapacity,
  persistAgentCapacityFenceJournaled, isCapacityFencePersistenceError, reconcilePendingAgentCapacityFences,
  persistAgentCapacityRecovery,
  persistAgentOwnership,
  persistCapacityHold,
  persistCapacityQuarantine,
} from "./capacityPersistence.js";
import {
  AGENT_LINK_TIMEOUT_MS,
  AGENT_PENDING_SINGLE_LIMIT,
  AGENT_REQUEST_HISTORY_LIMIT,
  type AgentHostInfo,
  type AgentSession,
} from "./types.js";
import { stagedTransportExpiry } from "./stagedTransportExpiry.js";

const sessions = new Map<string, AgentSession>();
const stagedSessions = new Map<string, Map<string, AgentSession>>();
const AGENT_STAGED_MAX_PER_AGENT = 8;
const ownershipStates = new Map<string, { currentInstanceId: string | null; retiredInstanceIds: Set<string> }>();
type CapacityQuarantine = {
  id: string;
  reason: string;
  instanceId: string | null;
  handles: Set<string>;
  holdIds: Set<string>;
  holdHandles: Map<string, string>;
  at: number;
};
const capacityQuarantines = new Map<string, CapacityQuarantine>();
const agentRequestHistory = new Map<string, Set<string>>();
let nextAgentRequestId = 1;
let serviceSocketHandler: ((frame: Record<string, unknown>) => void) | null = null;
let agentClosedHandler: ((agentId: string) => void) | null = null;
let persistedStateHydrated = false;
let persistedStateHydrationError: Error | null = null;

function ensurePersistedStateHydrated(): void {
  if (persistedStateHydrated) return;
  if (persistedStateHydrationError && !isCapacityFencePersistenceError(persistedStateHydrationError)) throw persistedStateHydrationError;
  persistedStateHydrationError = null;
  try {
    reconcilePendingAgentCapacityFences();
    const ownership = loadPersistedAgentOwnership();
    const quarantines = loadPersistedCapacityQuarantines();
    const reservations = loadReservedHostProbeCapacity();
    listPersistedAgentCapacityRecoveryAudit();
    for (const state of ownership) {
      ownershipStates.set(state.agentId, {
        currentInstanceId: state.currentInstanceId,
        retiredInstanceIds: new Set(state.retiredInstanceIds),
      });
    }
    for (const record of quarantines) {
      capacityQuarantines.set(record.agentId, {
        id: record.id,
        reason: record.reason,
        instanceId: record.instanceId,
        handles: new Set(record.handles),
        holdIds: new Set(record.holdIds),
        holdHandles: new Map(Object.entries(record.holdHandles)),
        at: record.at,
      });
    }
    reconstructHostProbeCapacityReservations(reservations);
    persistedStateHydrated = true;
  } catch (error) {
    persistedStateHydrationError =
      error instanceof Error
        ? error
        : new Error("persisted Agent security state is malformed");
    throw persistedStateHydrationError;
  }
}

export function allocateAgentRequestId(): number {
  return nextAgentRequestId++;
}

export function getAgentSession(agentId: string): AgentSession | undefined {
  ensurePersistedStateHydrated();
  return sessions.get(agentId);
}

export function isAgentTransportCurrent(session: AgentSession): boolean {
  if (sessions.get(session.agentId) === session) return true;
  return [...(stagedSessions.get(session.agentId)?.values() ?? [])].includes(session);
}

export function isAgentSessionBound(session: AgentSession): boolean {
  return sessions.get(session.agentId) === session && !session.quarantined;
}

export function agentQuarantineFor(agentId: string): string | null {
  ensurePersistedStateHydrated();
  return capacityQuarantines.get(agentId)?.reason ?? null;
}

function ownershipFor(agentId: string): { currentInstanceId: string | null; retiredInstanceIds: Set<string> } {
  ensurePersistedStateHydrated();
  let state = ownershipStates.get(agentId);
  if (!state) {
    state = { currentInstanceId: null, retiredInstanceIds: new Set() };
    ownershipStates.set(agentId, state);
  }
  return state;
}

function closeSessionTransport(session: AgentSession): void {
  const socket = session.socket;
  try {
    if (socket && "terminate" in socket && typeof socket.terminate === "function") {
      socket.terminate();
    } else {
      socket?.close(1012, "agent session superseded");
    }
  } catch {
    /* the transport is already gone */
  }
}

function sessionsForAgent(agentId: string): AgentSession[] {
  const result: AgentSession[] = [];
  const active = sessions.get(agentId);
  if (active) result.push(active);
  result.push(...(stagedSessions.get(agentId)?.values() ?? []));
  return result;
}

function retireActiveSession(agentId: string, session: AgentSession): void {
  const ownership = ownershipFor(agentId);
  if (session.agentInstanceId) ownership.retiredInstanceIds.add(session.agentInstanceId);
  if (ownership.currentInstanceId === session.agentInstanceId) {
    ownership.currentInstanceId = null;
  }
  persistAgentOwnership(
    agentId,
    ownership.currentInstanceId,
    ownership.retiredInstanceIds,
  );
  dropAgentSocket(agentId, session);
  closeSessionTransport(session);
}

export function agentCapacityQuarantineFor(agentId: string): (Omit<CapacityQuarantine, "handles" | "holdIds" | "holdHandles"> & { handles: string[]; holdIds: string[] }) | null {
  ensurePersistedStateHydrated();
  const record = capacityQuarantines.get(agentId);
  if (!record) return null;
  return {
    id: record.id,
    reason: record.reason,
    instanceId: record.instanceId,
    handles: [...record.handles],
    holdIds: [...record.holdIds],
    at: record.at,
  };
}

export function registerAgentCapacityHold(
  agentId: string,
  requestKey: string,
  reason: string,
  processHandle?: string | number | null,
  deferPersistence = false,
): string {
  let record = capacityQuarantines.get(agentId);
  if (!record) {
    record = {
      id: crypto.randomUUID(),
      reason: String(reason || "agent cancellation not confirmed").slice(0, 200),
      instanceId: null,
      handles: new Set(),
      holdIds: new Set(),
      holdHandles: new Map(),
      at: Date.now(),
    };
    capacityQuarantines.set(agentId, record);
  }
  const retainedHandle =
    processHandle === undefined || processHandle === null
      ? "unknown"
      : String(processHandle).slice(0, 100);
  record.handles.add(retainedHandle);
  const holdId = `${record.id}:${String(requestKey).slice(0, 80)}`;
  record.holdIds.add(holdId);
  record.holdHandles.set(holdId, retainedHandle);
  if (!deferPersistence) {
    persistCapacityQuarantine(agentId, record);
    persistCapacityHold(agentId, record.id, holdId, retainedHandle);
  }
  return holdId;
}

export function persistAgentCapacityFence(
  agentId: string,
  holdId: string,
  lane: HostProbeLane | null,
): void {
  ensurePersistedStateHydrated();
  const ownership = ownershipFor(agentId);
  const record = capacityQuarantines.get(agentId);
  if (!record || !record.holdIds.has(holdId)) {
    throw new Error("cannot persist an incomplete Agent capacity fence");
  }
  persistAgentCapacityFenceJournaled({
    ownership: {
      agentId,
      currentInstanceId: ownership.currentInstanceId,
      retiredInstanceIds: [...ownership.retiredInstanceIds],
    },
    quarantine: {
      agentId,
      id: record.id,
      instanceId: record.instanceId,
      reason: record.reason,
      handles: [...record.handles],
      at: record.at,
    },
    holdId,
    processHandle: record.holdHandles.get(holdId) ?? "unknown",
    lane,
  });
}

export function acceptAgentInstance(
  session: AgentSession,
  instanceId: string | null,
): boolean {
  const normalized = instanceId?.trim().slice(0, 200) || "";
  if (!normalized) return false;
  const ownership = ownershipFor(session.agentId);
  if (ownership.retiredInstanceIds.has(normalized)) return false;

  const active = sessions.get(session.agentId);
  if (active && active !== session) {
    if (active.agentInstanceId === normalized) {
      dropAgentSocket(session.agentId, active);
      closeSessionTransport(active);
    } else if (agentHasRecentHeartbeat(active)) {
      return false;
    } else {
      retireActiveSession(session.agentId, active);
    }
  }

  if (
    ownership.currentInstanceId &&
    ownership.currentInstanceId !== normalized &&
    !sessions.has(session.agentId)
  ) {
    ownership.retiredInstanceIds.add(ownership.currentInstanceId);
  }
  ownership.currentInstanceId = normalized;
  session.agentInstanceId = normalized;
  session.quarantined = false;
  session.quarantineReason = null;
  session.capacityQuarantineId =
    capacityQuarantines.get(session.agentId)?.id ?? null;
  session.lastFrameAt = Date.now();
  removeStagedSession(session);
  sessions.set(session.agentId, session);
  persistAgentOwnership(
    session.agentId,
    ownership.currentInstanceId,
    ownership.retiredInstanceIds,
  );
  touchAgent(session.agentId);
  return true;
}

export function quarantineAgentSession(
  session: AgentSession,
  reason: string,
  processHandle?: string | number | null,
  deferPersistence = false,
): string {
  const safeReason = String(reason || "agent cancellation could not be confirmed").slice(0, 200);
  const ownership = ownershipFor(session.agentId);
  if (session.agentInstanceId) ownership.retiredInstanceIds.add(session.agentInstanceId);
  if (ownership.currentInstanceId === session.agentInstanceId) {
    ownership.currentInstanceId = null;
  }
  let record = capacityQuarantines.get(session.agentId);
  if (!record) {
    record = {
      id: crypto.randomUUID(),
      reason: safeReason,
      instanceId: session.agentInstanceId,
      handles: new Set(),
      holdIds: new Set(),
      holdHandles: new Map(),
      at: Date.now(),
    };
    capacityQuarantines.set(session.agentId, record);
  }
  if (processHandle !== undefined && processHandle !== null) {
    record.handles.add(String(processHandle).slice(0, 100));
  }
  if (!deferPersistence) {
    persistAgentOwnership(
      session.agentId,
      ownership.currentInstanceId,
      ownership.retiredInstanceIds,
    );
    persistCapacityQuarantine(session.agentId, record);
  }
  session.quarantined = true;
  session.quarantineReason = safeReason;
  session.capacityQuarantineId = record.id;
  if (sessions.get(session.agentId) === session) {
    dropAgentSocket(session.agentId, session);
    closeSessionTransport(session);
  } else {
    removeStagedSession(session);
  }
  return record.id;
}

export function clearAgentQuarantineForTests(agentId: string): void {
  ensurePersistedStateHydrated();
  const record = capacityQuarantines.get(agentId);
  if (record) {
    for (const holdId of record.holdIds) releaseHostProbeCapacity(holdId);
  }
  capacityQuarantines.delete(agentId);
  ownershipStates.delete(agentId);
  deletePersistedAgentStateForTests(agentId);
}

export function resetAgentRegistryRuntimeForTests(): void {
  sessions.clear();
  for (const staged of stagedSessions.values()) {
    for (const session of staged.values()) stagedTransportExpiry.clear(session);
  }
  stagedSessions.clear();
  ownershipStates.clear();
  capacityQuarantines.clear();
  agentRequestHistory.clear();
  persistedStateHydrated = false;
  persistedStateHydrationError = null;
}

export function recoverAgentCapacity(
  agentId: string,
  recovery: { actor: string; reason: string; evidence: string },
): { agentId: string; releasedHolds: string[]; handles: string[]; at: number } {
  ensurePersistedStateHydrated();
  const actor = String(recovery.actor || "").trim();
  const reason = String(recovery.reason || "").trim();
  const evidence = String(recovery.evidence || "").trim();
  if (!actor || !reason || !evidence) {
    throw new Error("capacity recovery requires actor, reason, and ownership/proof evidence");
  }
  const record = capacityQuarantines.get(agentId);
  if (!record) {
    throw new Error("agent has no capacity quarantine to recover");
  }
  const releasedHolds = [...record.holdIds];
  const handles = [...record.handles];
  const at = Date.now();
  persistAgentCapacityRecovery({
    agentId,
    actor: actor.slice(0, 100),
    reason: reason.slice(0, 300),
    evidence: evidence.slice(0, 300),
    handles,
    releasedHolds,
    at,
    quarantineId: record.id,
  });
  for (const holdId of releasedHolds) releaseHostProbeCapacity(holdId);
  capacityQuarantines.delete(agentId);
  for (const session of sessionsForAgent(agentId)) {
    session.capacityQuarantineId = null;
  }
  return { agentId, releasedHolds, handles, at };
}

export function listAgentCapacityRecoveryAudit(agentId?: string): Array<{ agentId: string; actor: string; reason: string; evidence: string; handles: string[]; releasedHolds: string[]; at: number }> {
  ensurePersistedStateHydrated();
  return listPersistedAgentCapacityRecoveryAudit(agentId);
}

export function listAgentCapacityRecoveryAuditForTests(): Array<{ agentId: string; actor: string; reason: string; evidence: string; handles: string[]; releasedHolds: string[]; at: number }> {
  return listAgentCapacityRecoveryAudit();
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
  ensurePersistedStateHydrated();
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
  ensurePersistedStateHydrated();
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

function stagedForAgent(agentId: string): Map<string, AgentSession> {
  let staged = stagedSessions.get(agentId);
  if (!staged) {
    staged = new Map();
    stagedSessions.set(agentId, staged);
  }
  return staged;
}

function pruneStagedSessions(agentId: string, now = Date.now()): void {
  const staged = stagedSessions.get(agentId);
  if (!staged) return;
  for (const [key, session] of staged) {
    if (!stagedTransportExpiry.isExpired(session, now)) continue;
    staged.delete(key);
    stagedTransportExpiry.clear(session);
    closeSessionTransport(session);
  }
  if (staged.size === 0) stagedSessions.delete(agentId);
}

function stageSession(session: AgentSession, transportKey: string): void {
  pruneStagedSessions(session.agentId);
  const staged = stagedForAgent(session.agentId);
  if (!staged.has(transportKey) && staged.size >= AGENT_STAGED_MAX_PER_AGENT) {
    const oldest = [...staged.entries()].sort(
      (left, right) => left[1].lastFrameAt - right[1].lastFrameAt,
    )[0];
    if (oldest) {
      staged.delete(oldest[0]);
      stagedTransportExpiry.clear(oldest[1]);
      closeSessionTransport(oldest[1]);
    }
  }
  staged.set(transportKey, session);
  stagedTransportExpiry.arm(session, () => pruneStagedSessions(session.agentId));
}

function removeStagedSession(session: AgentSession): void {
  const staged = stagedSessions.get(session.agentId);
  if (!staged) return;
  stagedTransportExpiry.clear(session);
  for (const [key, candidate] of staged) {
    if (candidate === session) staged.delete(key);
  }
  if (staged.size === 0) stagedSessions.delete(session.agentId);
}

export function pruneStagedAgentTransportsForTests(
  agentId: string,
  now = Date.now(),
): void {
  ensurePersistedStateHydrated();
  pruneStagedSessions(agentId, now);
}

export function stagedAgentTransportCountForTests(agentId: string): number {
  ensurePersistedStateHydrated();
  return stagedSessions.get(agentId)?.size ?? 0;
}

function createAgentSession(
  agentId: string,
  userId: string,
  socket: WebSocket | null,
): AgentSession {
  const now = Date.now();
  const capacity = capacityQuarantines.get(agentId);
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
    quarantined: false,
    quarantineReason: null,
    capacityQuarantineId: capacity?.id ?? null,
  };
}

export function registerAgentSocket(socket: WebSocket, token: string): AgentSession | null {
  ensurePersistedStateHydrated();
  const agent = agentForTokenHash(agentTokenHash(token));
  if (!agent) return null;
  const session = createAgentSession(agent.id, agent.userId, socket);
  pruneStagedSessions(agent.id);
  stageSession(session, `ws:${crypto.randomUUID()}`);
  touchAgent(agent.id);
  return session;
}

export function dropAgentSocket(agentId: string, expectedSession?: AgentSession): void {
  const session = sessions.get(agentId);
  if (!session || (expectedSession && session !== expectedSession)) {
    if (
      expectedSession &&
      [...(stagedSessions.get(agentId)?.values() ?? [])].includes(expectedSession)
    ) {
      removeStagedSession(expectedSession);
    }
    return;
  }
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
function isRetiredInstance(agentId: string, instanceId: string): boolean {
  return ownershipStates.get(agentId)?.retiredInstanceIds.has(instanceId) ?? false;
}

function getOrCreateHttpStage(
  agent: { id: string; userId: string },
  instanceId: string,
): AgentSession {
  const key = `http:${instanceId}`;
  pruneStagedSessions(agent.id);
  const staged = stagedForAgent(agent.id);
  let session = staged.get(key);
  if (!session) {
    session = createAgentSession(agent.id, agent.userId, null);
    stageSession(session, key);
  }
  session.lastFrameAt = Date.now();
  touchAgent(agent.id);
  return session;
}

export function pollAgentFrames(
  token: string,
  instanceId?: string,
): { session: AgentSession; frames: Record<string, unknown>[] } | null {
  ensurePersistedStateHydrated();
  const agent = agentForTokenHash(agentTokenHash(token));
  if (!agent) return null;
  pruneStagedSessions(agent.id);
  const normalized = String(instanceId ?? "").trim().slice(0, 200);
  if (!normalized || isRetiredInstance(agent.id, normalized)) return null;
  const existing = sessions.get(agent.id);
  if (existing && existing.agentInstanceId === normalized) {
    touchAgent(agent.id);
    existing.lastFrameAt = Date.now();
    const frames = existing.outbox.splice(0, existing.outbox.length);
    return { session: existing, frames };
  }
  const session = getOrCreateHttpStage(agent, normalized);
  return { session, frames: [] };
}

export function agentSessionByToken(
  token: string,
  instanceId?: string,
): AgentSession | null {
  ensurePersistedStateHydrated();
  const agent = agentForTokenHash(agentTokenHash(token));
  if (!agent) return null;
  pruneStagedSessions(agent.id);
  const normalized = String(instanceId ?? "").trim().slice(0, 200);
  if (!normalized || isRetiredInstance(agent.id, normalized)) return null;
  const active = sessions.get(agent.id);
  if (active?.agentInstanceId === normalized) return active;
  return getOrCreateHttpStage(agent, normalized);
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
