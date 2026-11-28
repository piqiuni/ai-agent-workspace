import crypto from "node:crypto";
import { HostConnection, type PendingRequest } from "./rpc/host-connection.js";
import type { HostRow } from "./db.js";

const connections = new Map<string, HostConnection>();

export function pendingRequestsFor(userId: string, hostId: string): PendingRequest[] {
  return observedConnectionFor(userId, hostId)?.listPendingRequests() ?? [];
}

export function respondToRequest(
  userId: string,
  hostId: string,
  requestId: string,
  result: unknown,
  expectedThreadId?: string,
): boolean {
  return observedConnectionFor(userId, hostId)?.respond(requestId, result, expectedThreadId) ?? false;
}

function key(userId: string, hostId: string): string {
  return `${userId}:${hostId}`;
}

export function observedConnectionFor(userId: string, hostId: string): HostConnection | undefined {
  return connections.get(key(userId, hostId));
}

export function connectionFor(userId: string, host: HostRow): HostConnection {
  const cacheKey = key(userId, host.id);
  const existing = connections.get(cacheKey);
  if (existing && existing.host.config.name === host.config.name) {
    const sameConfig =
      JSON.stringify(existing.host.config) === JSON.stringify(host.config);
    if (sameConfig) return existing;
    existing.close();
    connections.delete(cacheKey);
  }
  if (existing) {
    existing.close();
    connections.delete(cacheKey);
  }
  const created = new HostConnection(host);
  connections.set(cacheKey, created);
  return created;
}

export function dropConnection(userId: string, hostId: string): void {
  const cacheKey = key(userId, hostId);
  const existing = connections.get(cacheKey);
  if (!existing) return;
  existing.close();
  connections.delete(cacheKey);
}

export function dropUserConnections(userId: string): void {
  for (const [cacheKey, connection] of connections) {
    if (cacheKey.startsWith(`${userId}:`)) {
      connection.close();
      connections.delete(cacheKey);
    }
  }
}

export function hostIdFor(name: string): string {
  return crypto.randomUUID();
}

export function newClientMessageId(): string {
  return crypto.randomUUID();
}
