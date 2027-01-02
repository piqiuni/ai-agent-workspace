import crypto from "node:crypto";
import {
  HostConnection,
  type PendingRequest,
  type RequestResponseOutcome,
} from "./rpc/host-connection.js";
import type { HostRow } from "./db.js";
import { HostDisabledError, isHostDisabled } from "./hostDisabled.js";
import {
  listEphemeralPendingRequests,
  respondEphemeralRequest,
  setEphemeralObservedForwarder,
} from "./providers/codex/ephemeralTurn.js";

const connections = new Map<string, HostConnection>();
const connectionCleanup = new Map<string, Promise<void>>();
let shuttingDown = false;

setEphemeralObservedForwarder((userId, hostId, observed) => {
  observedConnectionFor(userId, hostId)?.recordObservedEphemeral(observed);
});

function disposeConnection(cacheKey: string, connection: HostConnection): void {
  const cleanup = connection.closeAsync();
  const tracked = cleanup.finally(() => {
    if (connectionCleanup.get(cacheKey) === tracked) connectionCleanup.delete(cacheKey);
  });
  connectionCleanup.set(cacheKey, tracked);
}

export function pendingRequestsFor(userId: string, hostId: string): PendingRequest[] {
  const fromConnection = observedConnectionFor(userId, hostId)?.listPendingRequests() ?? [];
  const fromEphemeral = listEphemeralPendingRequests(userId, hostId);
  return fromEphemeral.length > 0 ? [...fromConnection, ...fromEphemeral] : fromConnection;
}

export interface PendingRequestsSnapshot {
  requests: PendingRequest[];
  connected: boolean;
  hostStatus: HostConnection["state"]["status"];
}

/**
 * Read requests and the connection status in one synchronous step. Callers
 * must not combine this with a separate Host-status read: the connection can
 * close between those two requests and make an empty scan look successful.
 */
export function pendingRequestsSnapshotFor(
  userId: string,
  hostId: string,
): PendingRequestsSnapshot {
  const connection = observedConnectionFor(userId, hostId);
  const ephemeral = listEphemeralPendingRequests(userId, hostId);
  if (!connection) {
    return {
      requests: ephemeral,
      connected: ephemeral.length > 0,
      hostStatus: ephemeral.length > 0 ? "online" : "unknown",
    };
  }
  const requests = [...connection.listPendingRequests(), ...ephemeral];
  return {
    requests,
    connected: connection.connected || ephemeral.length > 0,
    hostStatus: ephemeral.length > 0 ? "online" : connection.state.status,
  };
}

export function respondToRequest(
  userId: string,
  hostId: string,
  requestId: string,
  result: unknown,
  expectedThreadId?: string,
): RequestResponseOutcome {
  const pending = pendingRequestsFor(userId, hostId).find((request) => request.id === requestId);
  if (!pending) return "stale";
  const pendingThreadId =
    typeof pending.params.threadId === "string" ? pending.params.threadId : undefined;
  if (expectedThreadId !== undefined && pendingThreadId !== expectedThreadId) return "stale";
  const boundThreadId = pendingThreadId ?? expectedThreadId;
  const ephemeralOutcome = respondEphemeralRequest(
    userId,
    hostId,
    requestId,
    result,
    boundThreadId,
  );
  if (ephemeralOutcome !== "stale") return ephemeralOutcome;
  return observedConnectionFor(userId, hostId)?.respond(requestId, result, boundThreadId) ?? "stale";
}

function key(userId: string, hostId: string): string {
  return `${userId}:${hostId}`;
}

export function observedConnectionFor(userId: string, hostId: string): HostConnection | undefined {
  return connections.get(key(userId, hostId));
}

export function connectionFor(userId: string, host: HostRow): HostConnection {
  if (shuttingDown) throw new Error("Gateway is shutting down");
  if (isHostDisabled(host.config)) throw new HostDisabledError();
  const cacheKey = key(userId, host.id);
  const existing = connections.get(cacheKey);
  if (existing && existing.host.config.name === host.config.name) {
    // Read-only status projections can pass a synthetic HostRow with updatedAt: 0.
    // Reuse an existing connection with matching config for those lookups, while
    // always replacing whenever a real persisted HostRow has a newer updatedAt.
    const sameConfig =
      (host.updatedAt === 0 || existing.host.updatedAt === host.updatedAt) &&
      JSON.stringify(existing.host.config) === JSON.stringify(host.config);
    if (sameConfig) return existing;
    disposeConnection(cacheKey, existing);
    connections.delete(cacheKey);
  } else if (existing) {
    disposeConnection(cacheKey, existing);
    connections.delete(cacheKey);
  }
  const created = new HostConnection(host, undefined, connectionCleanup.get(cacheKey));
  connections.set(cacheKey, created);
  return created;
}

export const DEFAULT_IDLE_LOCAL_CODEX_MS = 10 * 60 * 1000;
export const DEFAULT_IDLE_SSH_CODEX_MS = 10 * 60 * 1000;

export function resolveIdleLocalCodexMs(): number {
  const raw = process.env.SOVREL_LOCAL_CODEX_IDLE_MS;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
  }
  return DEFAULT_IDLE_LOCAL_CODEX_MS;
}

export function resolveIdleSshCodexMs(): number {
  const raw = process.env.SOVREL_SSH_CODEX_IDLE_MS;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
  }
  return DEFAULT_IDLE_SSH_CODEX_MS;
}

export function reapIdleLocalConnections(
  now = Date.now(),
  idleMs = resolveIdleLocalCodexMs(),
  hasActiveTerminal?: (hostId: string) => boolean,
  sshIdleMs = resolveIdleSshCodexMs(),
): number {
  let reaped = 0;
  for (const connection of connections.values()) {
    const targetIdleMs =
      connection.host.config.kind === "ssh" ? sshIdleMs : idleMs;
    if (targetIdleMs <= 0) continue;
    if (hasActiveTerminal?.(connection.host.id)) continue;
    if (!connection.canSleepForIdle(now, targetIdleMs)) continue;
    connection.sleepForIdle();
    reaped += 1;
  }
  return reaped;
}

export function observedLocalConnectedCount(): number {
  let count = 0;
  for (const connection of connections.values()) {
    if (connection.host.config.kind === "local" && connection.connected) count += 1;
  }
  return count;
}

export function observedManagedConnectionStats(): {
  entries: number;
  localConnected: number;
  sshConnected: number;
} {
  let localConnected = 0;
  let sshConnected = 0;
  for (const connection of connections.values()) {
    if (!connection.connected) continue;
    if (connection.host.config.kind === "local") localConnected += 1;
    else if (connection.host.config.kind === "ssh") sshConnected += 1;
  }
  return { entries: localConnected + sshConnected, localConnected, sshConnected };
}

export function dropConnection(userId: string, hostId: string): void {
  const cacheKey = key(userId, hostId);
  const existing = connections.get(cacheKey);
  if (!existing) return;
  disposeConnection(cacheKey, existing);
  connections.delete(cacheKey);
}

export function dropUserConnections(userId: string): void {
  for (const [cacheKey, connection] of connections) {
    if (cacheKey.startsWith(`${userId}:`)) {
      disposeConnection(cacheKey, connection);
      connections.delete(cacheKey);
    }
  }
}

export async function closeHostConnections(): Promise<void> {
  shuttingDown = true;
  const pending = new Set(connectionCleanup.values());
  for (const [cacheKey, connection] of connections) {
    disposeConnection(cacheKey, connection);
    connections.delete(cacheKey);
  }
  for (const cleanup of connectionCleanup.values()) pending.add(cleanup);
  await Promise.allSettled(pending);
}

export function hostIdFor(name: string): string {
  return crypto.randomUUID();
}

export function newClientMessageId(): string {
  return crypto.randomUUID();
}
