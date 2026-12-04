import crypto from "node:crypto";
import {
  HostConnection,
  type PendingRequest,
  type RequestResponseOutcome,
} from "./rpc/host-connection.js";
import type { HostRow } from "./db.js";
import { HostDisabledError, isHostDisabled } from "./hostDisabled.js";

const connections = new Map<string, HostConnection>();
const connectionCleanup = new Map<string, Promise<void>>();
let shuttingDown = false;

function disposeConnection(cacheKey: string, connection: HostConnection): void {
  const cleanup = connection.closeAsync();
  const tracked = cleanup.finally(() => {
    if (connectionCleanup.get(cacheKey) === tracked) connectionCleanup.delete(cacheKey);
  });
  connectionCleanup.set(cacheKey, tracked);
}

export function pendingRequestsFor(userId: string, hostId: string): PendingRequest[] {
  return observedConnectionFor(userId, hostId)?.listPendingRequests() ?? [];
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
  if (!connection) {
    return { requests: [], connected: false, hostStatus: "unknown" };
  }
  return {
    requests: connection.listPendingRequests(),
    connected: connection.connected,
    hostStatus: connection.state.status,
  };
}

export function respondToRequest(
  userId: string,
  hostId: string,
  requestId: string,
  result: unknown,
  expectedThreadId?: string,
): RequestResponseOutcome {
  return observedConnectionFor(userId, hostId)?.respond(requestId, result, expectedThreadId) ?? "stale";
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
