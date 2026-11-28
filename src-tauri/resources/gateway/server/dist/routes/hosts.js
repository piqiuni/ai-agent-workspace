import crypto from "node:crypto";
import express from "express";
import { requireUser } from "../auth.js";
import { deleteHost, getHost, insertHost, listHosts, updateHost, } from "../db.js";
import { connectionFor, dropConnection } from "../hub.js";
import { agentHostState, agentVersionFor } from "../agents.js";
export const hostsRouter = express.Router();
function normalizeInput(body) {
    const name = String(body.name ?? "").trim().slice(0, 80);
    if (!name)
        return "name is required";
    const kind = String(body.kind ?? "");
    if (!["local", "ssh", "ws", "agent"].includes(kind))
        return "kind must be local, ssh or ws";
    const config = {
        name,
        kind: kind,
    };
    if (kind === "ssh") {
        const target = String(body.sshTarget ?? "").trim();
        if (!/^[A-Za-z0-9_.@:/[\]-]{1,200}$/.test(target))
            return "sshTarget is invalid";
        config.sshTarget = target;
        const port = Number(body.sshPort ?? 0);
        if (port) {
            if (port < 1 || port > 65535)
                return "sshPort is out of range";
            config.sshPort = port;
        }
        if (body.sshKeyPath)
            config.sshKeyPath = String(body.sshKeyPath).trim();
    }
    if (kind === "ws") {
        const url = String(body.wsUrl ?? "").trim();
        if (!/^wss?:\/\/[A-Za-z0-9_.:/-]+$/.test(url))
            return "wsUrl must be a ws:// or wss:// URL";
        config.wsUrl = url;
    }
    if (body.codexHome)
        config.codexHome = String(body.codexHome).trim();
    if (body.codexBin)
        config.codexBin = String(body.codexBin).trim();
    if (body.proxySocket)
        config.proxySocket = String(body.proxySocket).trim();
    if (body.agentId)
        config.agentId = String(body.agentId).trim();
    if (body.agentAlias)
        config.agentAlias = String(body.agentAlias).trim();
    config.enabled = body.enabled !== false;
    return config;
}
function describe(userId, hostId, config) {
    if (config.kind === "agent") {
        const state = agentHostState(userId, hostId);
        return {
            id: hostId,
            ...config,
            status: state.state === "online" ? "online" : "offline",
            lastSeenAt: Date.now(),
            error: state.error,
            serverVersion: agentVersionFor(userId, hostId),
        };
    }
    const connection = connectionFor(userId, { id: hostId, userId, config, createdAt: 0, updatedAt: 0 });
    return {
        id: hostId,
        ...config,
        status: connection.state.status,
        lastSeenAt: connection.state.lastSeenAt,
        error: connection.state.error,
        serverVersion: connection.state.serverVersion,
    };
}
hostsRouter.get("/", requireUser, (req, res) => {
    const user = req.user;
    res.json({
        hosts: listHosts(user.id).map((host) => describe(user.id, host.id, host.config)),
    });
});
hostsRouter.post("/", requireUser, (req, res) => {
    const user = req.user;
    const config = normalizeInput(req.body ?? {});
    if (typeof config === "string") {
        res.status(400).json({ error: config });
        return;
    }
    if (config.kind === "agent") {
        res.status(400).json({ error: "agent hosts are created by the local agent" });
        return;
    }
    const id = crypto.randomUUID();
    insertHost(user.id, id, config);
    res.json({ host: describe(user.id, id, config) });
});
hostsRouter.patch("/:id", requireUser, (req, res) => {
    const user = req.user;
    const host = getHost(user.id, String(req.params.id));
    if (!host) {
        res.status(404).json({ error: "host not found" });
        return;
    }
    const merged = { ...host.config, ...(req.body ?? {}) };
    const config = normalizeInput(merged);
    if (typeof config === "string") {
        res.status(400).json({ error: config });
        return;
    }
    dropConnection(user.id, host.id);
    updateHost(user.id, host.id, config);
    res.json({ host: describe(user.id, host.id, config) });
});
hostsRouter.delete("/:id", requireUser, (req, res) => {
    const user = req.user;
    dropConnection(user.id, String(req.params.id));
    deleteHost(user.id, String(req.params.id));
    res.json({ ok: true });
});
hostsRouter.post("/:id/probe", requireUser, async (req, res) => {
    const user = req.user;
    const host = getHost(user.id, String(req.params.id));
    if (!host) {
        res.status(404).json({ error: "host not found" });
        return;
    }
    const connection = connectionFor(user.id, host);
    const started = Date.now();
    try {
        await connection.ensureConnected();
        res.json({
            ok: true,
            detail: connection.state.serverVersion || "connected",
            codexVersion: connection.state.serverVersion,
            latencyMs: Date.now() - started,
        });
    }
    catch (error) {
        res.status(502).json({
            ok: false,
            detail: error.message,
            latencyMs: Date.now() - started,
        });
    }
});
//# sourceMappingURL=hosts.js.map