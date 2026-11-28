import crypto from "node:crypto";
import { HostConnection } from "./rpc/host-connection.js";
const connections = new Map();
const pendingRequests = new Map();
export function pendingRequestsFor(userId, hostId) {
    return [...pendingRequests.values()].filter((request) => request.userId === userId && request.hostId === hostId);
}
export function respondToRequest(userId, hostId, requestId, result) {
    const cacheKey = `${userId}:${hostId}`;
    const request = pendingRequests.get(`${cacheKey}:${requestId}`);
    if (!request)
        return false;
    const connection = connections.get(cacheKey);
    if (!connection)
        return false;
    connection.respond(request.id, result);
    pendingRequests.delete(`${cacheKey}:${requestId}`);
    return true;
}
function key(userId, hostId) {
    return `${userId}:${hostId}`;
}
export function connectionFor(userId, host) {
    const cacheKey = key(userId, host.id);
    const existing = connections.get(cacheKey);
    if (existing && existing.host.config.name === host.config.name) {
        const sameConfig = JSON.stringify(existing.host.config) === JSON.stringify(host.config);
        if (sameConfig)
            return existing;
        existing.close();
        connections.delete(cacheKey);
    }
    if (existing) {
        existing.close();
        connections.delete(cacheKey);
    }
    const created = new HostConnection(host);
    created.subscribe((event) => {
        const request = event;
        if (!("method" in event) || request.id === undefined)
            return;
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
export function dropConnection(userId, hostId) {
    const cacheKey = key(userId, hostId);
    const existing = connections.get(cacheKey);
    if (!existing)
        return;
    existing.close();
    connections.delete(cacheKey);
}
export function dropUserConnections(userId) {
    for (const [cacheKey, connection] of connections) {
        if (cacheKey.startsWith(`${userId}:`)) {
            connection.close();
            connections.delete(cacheKey);
        }
    }
}
export function hostIdFor(name) {
    return crypto.randomUUID();
}
export function newClientMessageId() {
    return crypto.randomUUID();
}
//# sourceMappingURL=hub.js.map