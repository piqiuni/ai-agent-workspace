import crypto from "node:crypto";
import { HostConnection } from "./rpc/host-connection.js";
import type { HostRow } from "./db.js";

const connections = new Map<string, HostConnection>();

export interface PendingRequest {
  id: number | string;
  method: string;
  params: Record<string, unknown>;
  hostId: string;
  userId: string;
  at: number;
}

const pendingRequests = new Map<string, PendingRequest>();

export function pendingRequestsFor(userId: string, hostId: string): PendingRequest[] {
  return [...pendingRequests.values()].filter(
    (request) => request.userId === userId && request.hostId === hostId,
  );
}

export function respondToRequest(
  userId: string,
  hostId: string,
  requestId: string,
  result: unknown,
  expectedThreadId?: string,
): boolean {
  const cacheKey = `${userId}:${hostId}`;
  const request = pendingRequests.get(`${cacheKey}:${requestId}`);
  if (!request) return false;
  if (
    expectedThreadId !== undefined &&
    String(request.params.threadId ?? "") !== expectedThreadId
  ) {
    return false;
  }
  const connection = connections.get(cacheKey);
  if (!connection) return false;
  connection.respond(request.id, result);
  pendingRequests.delete(`${cacheKey}:${requestId}`);
  return true;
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
  created.subscribe((event) => {
    const request = event as { id?: number | string; method?: string; params?: Record<string, unknown> };
    if (!("method" in event) || request.id === undefined) return;
    pendingRequests.set(`${cacheKey}:${String(request.id)}`, {
      id: request.id,
      method: event.method,
      params: request.params ?? {},
      hostId: host.id,
      userId,
      at: Date.now(),
    });
  });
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
