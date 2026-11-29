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
    const sameConfig =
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
