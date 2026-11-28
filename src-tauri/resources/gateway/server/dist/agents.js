import crypto from "node:crypto";
import { agentForTokenHash, getHost, insertHost, listHosts, touchAgent, updateHost, } from "./db.js";
const sessions = new Map();
let nextAgentRequestId = 1;
let serviceSocketHandler = null;
let agentClosedHandler = null;
export function onAgentServiceSocket(handler) {
    serviceSocketHandler = handler;
}
export function onAgentSocketClosed(handler) {
    agentClosedHandler = handler;
}
export function agentTokenHash(token) {
    return crypto.createHash("sha256").update(token).digest("hex");
}
export function hostIdForAlias(agentId, alias) {
    const hex = crypto.createHash("sha1").update(`${agentId}:${alias}`).digest("hex").slice(0, 32);
    return [
        hex.slice(0, 8),
        hex.slice(8, 12),
        hex.slice(12, 16),
        hex.slice(16, 20),
        hex.slice(20, 32),
    ].join("-");
}
export function agentSessionFor(userId, hostId) {
    for (const session of sessions.values()) {
        if (session.userId !== userId)
            continue;
        for (const alias of session.hosts.keys()) {
            if (hostIdForAlias(session.agentId, alias) === hostId)
                return session;
        }
    }
    return null;
}
export function liveAgentsFor(userId) {
    return [...sessions.values()].filter((session) => session.userId === userId);
}
function send(session, frame) {
    if (!session.socket) {
        if (session.outbox.length < 500)
            session.outbox.push(frame);
        return;
    }
    try {
        session.socket.send(JSON.stringify(frame));
    }
    catch {
        if (session.outbox.length < 500)
            session.outbox.push(frame);
    }
}
/** Upsert one host row per agent alias and keep its config in sync. */
export function syncAgentHosts(session, hosts) {
    const existing = listHosts(session.userId);
    for (const info of hosts) {
        const alias = String(info.alias || "").trim();
        if (!alias)
            continue;
        session.hosts.set(alias, { ...session.hosts.get(alias), ...info });
        const id = hostIdForAlias(session.agentId, alias);
        const config = {
            name: info.label?.trim() || alias,
            kind: "agent",
            agentId: session.agentId,
            agentAlias: alias,
            codexHome: info.codexHome,
            providers: Array.isArray(info.providers) ? info.providers.map(String) : ["codex"],
        };
        const row = existing.find((host) => host.id === id);
        if (row)
            updateHost(session.userId, id, { ...config, enabled: row.config.enabled !== false });
        else
            insertHost(session.userId, id, { ...config, enabled: true });
    }
}
export function agentHostState(userId, hostId) {
    const session = agentSessionFor(userId, hostId);
    if (!session)
        return { state: "offline", error: "agent is not connected" };
    for (const [alias, info] of session.hosts) {
        if (hostIdForAlias(session.agentId, alias) !== hostId)
            continue;
        return {
            state: info.state === "offline" ? "offline" : "online",
            error: info.error ?? null,
        };
    }
    return { state: "offline", error: "agent does not report this host" };
}
export function registerAgentSocket(socket, token) {
    const agent = agentForTokenHash(agentTokenHash(token));
    if (!agent)
        return null;
    const previous = sessions.get(agent.id);
    if (previous) {
        try {
            previous.socket?.close();
        }
        catch {
            /* ignore */
        }
        sessions.delete(agent.id);
    }
    const session = {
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
        connectedAt: Date.now(),
        lastFrameAt: Date.now(),
    };
    sessions.set(agent.id, session);
    touchAgent(agent.id);
    return session;
}
export function dropAgentSocket(agentId) {
    const session = sessions.get(agentId);
    if (!session)
        return;
    sessions.delete(agentId);
    agentClosedHandler?.(agentId);
    for (const map of session.pending.values()) {
        for (const entry of map.values())
            entry.reject(new Error("agent disconnected"));
    }
    session.pending.clear();
    for (const entry of session.tailPending.values())
        entry.reject(new Error("agent disconnected"));
    session.tailPending.clear();
    for (const entry of session.execPending.values())
        entry.reject(new Error("agent disconnected"));
    session.execPending.clear();
    for (const entry of session.servicePending.values())
        entry.reject(new Error("agent disconnected"));
    session.servicePending.clear();
    for (const entry of session.queuePending.values())
        entry.reject(new Error("agent disconnected"));
    session.queuePending.clear();
    for (const entry of session.agyPending.values())
        entry.reject(new Error("agent disconnected"));
    session.agyPending.clear();
}
/** HTTP transport: the agent polls for frames and posts its own. */
export function pollAgentFrames(token) {
    const agent = agentForTokenHash(agentTokenHash(token));
    if (!agent)
        return null;
    const existing = sessions.get(agent.id);
    if (existing) {
        touchAgent(agent.id);
        const frames = existing.outbox.splice(0, existing.outbox.length);
        return { session: existing, frames };
    }
    const session = {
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
        connectedAt: Date.now(),
        lastFrameAt: Date.now(),
    };
    sessions.set(agent.id, session);
    touchAgent(agent.id);
    return { session, frames: [] };
}
export function agentSessionByToken(token) {
    const agent = agentForTokenHash(agentTokenHash(token));
    if (!agent)
        return null;
    return sessions.get(agent.id) ?? null;
}
export function handleAgentFrame(session, frame) {
    session.lastFrameAt = Date.now();
    const type = String(frame.t ?? "");
    if (type === "svcws") {
        serviceSocketHandler?.(frame);
        return;
    }
    if (type === "hello") {
        const hosts = Array.isArray(frame.hosts) ? frame.hosts : [];
        syncAgentHosts(session, hosts);
        send(session, { t: "ready", hosts: hosts.map((info) => hostIdForAlias(session.agentId, String(info.alias))) });
        return;
    }
    if (type === "host") {
        const alias = String(frame.alias ?? "");
        const info = session.hosts.get(alias);
        if (info) {
            info.state = String(frame.state ?? "offline");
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
        session.pending.get(hostId).delete(id);
        const error = frame.error;
        if (error)
            entry.reject(new Error(error.message || "agent rpc error"));
        else
            entry.resolve(frame.result);
        return;
    }
    if (type === "tailResult" || type === "windowResult") {
        const id = Number(frame.id ?? 0);
        const entry = session.tailPending.get(id);
        if (!entry)
            return;
        session.tailPending.delete(id);
        entry.resolve(String(frame.text ?? ""));
        return;
    }
    if (type === "execResult") {
        const id = Number(frame.id ?? 0);
        const entry = session.execPending.get(id);
        if (!entry)
            return;
        session.execPending.delete(id);
        const error = frame.error;
        if (error) {
            entry.reject(new Error(typeof error === "string" ? error : error.message || "agent exec failed"));
        }
        else {
            entry.resolve(frame.result);
        }
        return;
    }
    if (type === "serviceResult") {
        const id = Number(frame.id ?? 0);
        const entry = session.servicePending.get(id);
        if (!entry)
            return;
        session.servicePending.delete(id);
        const error = frame.error;
        if (error) {
            entry.reject(new Error(typeof error === "string" ? error : error.message || "agent service failed"));
        }
        else {
            entry.resolve(frame.result);
        }
        return;
    }
    if (type === "queueResult") {
        const id = Number(frame.id ?? 0);
        const entry = session.queuePending.get(id);
        if (!entry)
            return;
        session.queuePending.delete(id);
        const error = frame.error;
        if (error) {
            entry.reject(new Error(typeof error === "string" ? error : error.message || "agent queue failed"));
        }
        else {
            entry.resolve(frame.result);
        }
        return;
    }
    if (type === "agyResult") {
        const id = Number(frame.id ?? 0);
        const entry = session.agyPending.get(id);
        if (!entry)
            return;
        session.agyPending.delete(id);
        const error = frame.error;
        if (error)
            entry.reject(new Error(error.message || "agent agy error"));
        else
            entry.resolve(frame.result);
        return;
    }
    if (type === "agyEvent") {
        const hostId = String(frame.hostId ?? "");
        const conversationId = String(frame.conversationId ?? "");
        const event = frame.event;
        if (!event)
            return;
        const listeners = session.agyListeners.get(`${hostId}:${conversationId}`);
        if (!listeners)
            return;
        for (const listener of listeners)
            listener(conversationId, event);
        return;
    }
    if (type === "notify" || type === "srvReq") {
        const hostId = String(frame.hostId ?? "");
        const listeners = session.listeners.get(hostId);
        if (!listeners)
            return;
        const event = type === "notify"
            ? { method: String(frame.method ?? ""), params: frame.params ?? {} }
            : {
                id: frame.id ?? 0,
                method: String(frame.method ?? ""),
                params: frame.params ?? {},
            };
        for (const listener of listeners)
            listener(event);
        return;
    }
    if (type === "helloResult" || type === "ready")
        return;
}
export function subscribeAgentHost(session, hostId, listener) {
    const set = session.listeners.get(hostId) ?? new Set();
    set.add(listener);
    session.listeners.set(hostId, set);
    return () => {
        set.delete(listener);
        if (!set.size)
            session.listeners.delete(hostId);
    };
}
export function agentRespond(session, hostId, requestId, result) {
    send(session, { t: "srvResp", hostId, id: requestId, result });
}
export async function agentTail(session, hostId, path, bytes, timeoutMs = 15_000) {
    const id = nextAgentRequestId++;
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            if (session.tailPending.delete(id))
                reject(new Error("agent tail timed out"));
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
export async function agentWindow(session, hostId, path, turns, timeoutMs = 30_000) {
    const id = nextAgentRequestId++;
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            if (session.tailPending.delete(id))
                reject(new Error("agent window timed out"));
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
export async function agentExec(session, hostId, command, cwd, timeoutMs = 125_000) {
    const id = nextAgentRequestId++;
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            if (session.execPending.delete(id))
                reject(new Error("agent exec timed out"));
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
export async function agentAgy(session, hostId, op, params = {}, timeoutMs = 60_000) {
    const id = nextAgentRequestId++;
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            if (session.agyPending.delete(id))
                reject(new Error(`agent agy ${op} timed out`));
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
export function subscribeAgentAgy(session, hostId, conversationId, listener) {
    const key = `${hostId}:${conversationId}`;
    const set = session.agyListeners.get(key) ??
        new Set();
    set.add(listener);
    session.agyListeners.set(key, set);
    return () => {
        set.delete(listener);
        if (!set.size)
            session.agyListeners.delete(key);
    };
}
/** Transport backed by one agent host, so the rest of the hub is unchanged. */
export class AgentTransport {
    closed = false;
    session;
    hostId;
    handlers = {};
    unsubscribe = null;
    constructor(session, hostId) {
        this.session = session;
        this.hostId = hostId;
    }
    setHandlers(handlers) {
        this.handlers = handlers;
        this.unsubscribe?.();
        this.unsubscribe = subscribeAgentHost(this.session, this.hostId, (event) => {
            if ("id" in event)
                this.handlers.onServerRequest?.(event);
            else
                this.handlers.onNotification?.(event);
        });
    }
    request(method, params, timeoutMs = 60_000) {
        if (this.closed)
            return Promise.reject(new Error("agent transport closed"));
        if (Date.now() - this.session.lastFrameAt > 45_000) {
            return Promise.reject(new Error("agent link is stale (no heartbeat)"));
        }
        const startedAt = Date.now();
        const id = nextAgentRequestId++;
        const retryable = /^(thread\/list|thread\/read|thread\/turns\/list|thread\/timeline\/list|thread\/loaded\/list|thread\/items\/list|thread\/queue\/list|fs\/readFile)$/.test(method);
        const hostPending = this.session.pending.get(this.hostId) ??
            new Map();
        this.session.pending.set(this.hostId, hostPending);
        return new Promise((resolve, reject) => {
            let retried = false;
            let watchdog = null;
            const timer = setTimeout(() => {
                if (!hostPending.delete(id))
                    return;
                reject(new Error(`${method} timed out on agent host`));
            }, timeoutMs);
            if (retryable) {
                // A Cloudflare-tunnelled frame occasionally stalls. Replaying a
                // read-only request is safe and much faster than waiting for a timeout.
                watchdog = setTimeout(() => {
                    if (!hostPending.has(id) || retried)
                        return;
                    retried = true;
                    send(this.session, { t: "rpc", hostId: this.hostId, id, method, params: params ?? {} });
                }, 8_000);
            }
            const cleanup = () => {
                clearTimeout(timer);
                if (watchdog)
                    clearTimeout(watchdog);
            };
            hostPending.set(id, {
                resolve: (value) => {
                    cleanup();
                    const ms = Date.now() - startedAt;
                    process.stdout.write(`[agent] rpc ${method} ${ms}ms\n`);
                    resolve(value);
                },
                reject: (error) => {
                    cleanup();
                    const ms = Date.now() - startedAt;
                    if (ms > 2000)
                        process.stdout.write(`[agent] failed rpc ${method} ${ms}ms: ${error.message}\n`);
                    reject(error);
                },
            });
            send(this.session, { t: "rpc", hostId: this.hostId, id, method, params: params ?? {} });
        });
    }
    notify() {
        /* the hub never sends notifications to a host */
    }
    respond(id, result) {
        agentRespond(this.session, this.hostId, id, result);
    }
    respondError(id, code, message) {
        agentRespond(this.session, this.hostId, id, { error: { code, message } });
    }
    close() {
        this.closed = true;
        this.unsubscribe?.();
    }
}
export function agentTransportFor(userId, hostId) {
    const session = agentSessionFor(userId, hostId);
    if (!session)
        return null;
    return new AgentTransport(session, hostId);
}
export function agentVersionFor(userId, hostId) {
    const session = agentSessionFor(userId, hostId);
    if (!session)
        return null;
    for (const [alias, info] of session.hosts) {
        if (hostIdForAlias(session.agentId, alias) === hostId)
            return info.version ?? null;
    }
    return null;
}
export function agentHostsForUser(userId) {
    return listHosts(userId)
        .filter((host) => host.config.kind === "agent")
        .map((host) => host.id);
}
export function hostRowForAgent(userId, hostId) {
    return getHost(userId, hostId);
}
export async function agentTailForConfig(config, path, bytes) {
    const session = sessions.get(String(config.agentId ?? ""));
    if (!session)
        throw new Error("agent is not connected");
    const hostId = hostIdForAlias(session.agentId, String(config.agentAlias ?? ""));
    return agentTail(session, hostId, path, bytes);
}
export async function agentWindowForConfig(config, path, turns) {
    const session = sessions.get(String(config.agentId ?? ""));
    if (!session)
        throw new Error("agent is not connected");
    const hostId = hostIdForAlias(session.agentId, String(config.agentAlias ?? ""));
    return agentWindow(session, hostId, path, turns);
}
export async function agentService(session, hostId, spec, timeoutMs = 60_000) {
    const id = nextAgentRequestId++;
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            if (session.servicePending.delete(id))
                reject(new Error("agent service timed out"));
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
export async function agentExecForConfig(config, command, cwd) {
    const session = sessions.get(String(config.agentId ?? ""));
    if (!session)
        throw new Error("agent is not connected");
    const hostId = hostIdForAlias(session.agentId, String(config.agentAlias ?? ""));
    return agentExec(session, hostId, command, cwd);
}
export async function agentServiceForConfig(config, spec) {
    const session = sessions.get(String(config.agentId ?? ""));
    if (!session)
        throw new Error("agent is not connected");
    const hostId = hostIdForAlias(session.agentId, String(config.agentAlias ?? ""));
    return agentService(session, hostId, spec);
}
/** Push one duplex service-socket frame to the agent that owns the host. */
export function agentServiceSocketForHost(agentId, hostId, frame) {
    const session = sessions.get(agentId);
    if (!session)
        return false;
    send(session, { ...frame, hostId });
    return true;
}
/** Queue a follow-up on the machine that owns the thread, not on the hub. */
export async function agentQueueForConfig(config, threadId, text, timeoutMs = 120_000) {
    const session = sessions.get(String(config.agentId ?? ""));
    if (!session)
        throw new Error("agent is not connected");
    const hostId = hostIdForAlias(session.agentId, String(config.agentAlias ?? ""));
    const id = nextAgentRequestId++;
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            if (session.queuePending.delete(id))
                reject(new Error("agent queue timed out"));
        }, timeoutMs);
        session.queuePending.set(id, {
            resolve: (value) => {
                clearTimeout(timer);
                resolve(value);
            },
            reject: (error) => {
                clearTimeout(timer);
                reject(error);
            },
        });
        send(session, { t: "queue", hostId, id, threadId, text });
    });
}
//# sourceMappingURL=agents.js.map