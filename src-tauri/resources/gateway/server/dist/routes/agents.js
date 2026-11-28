import crypto from "node:crypto";
import express from "express";
import { requireUser } from "../auth.js";
import { deleteHost, insertAgent, listAgents, listHosts, revokeAgent, } from "../db.js";
import { agentHostsForUser, agentTokenHash, dropAgentSocket, liveAgentsFor, } from "../agents.js";
export const agentsRouter = express.Router();
agentsRouter.get("/", requireUser, (req, res) => {
    const user = req.user;
    const live = new Set(liveAgentsFor(user.id).map((session) => session.agentId));
    res.json({
        agents: listAgents(user.id).map((agent) => ({
            id: agent.id,
            name: agent.name,
            online: live.has(agent.id),
            createdAt: agent.createdAt,
            lastSeenAt: agent.lastSeenAt,
            hosts: agentHostsForUser(user.id).length,
        })),
    });
});
agentsRouter.post("/", requireUser, (req, res) => {
    const user = req.user;
    const name = String(req.body?.name ?? "Local agent").trim().slice(0, 60) || "Local agent";
    const token = crypto.randomBytes(32).toString("base64url");
    const agent = insertAgent(user.id, crypto.randomUUID(), name, agentTokenHash(token));
    res.json({ agent: { id: agent.id, name: agent.name }, token });
});
agentsRouter.delete("/:id", requireUser, (req, res) => {
    const user = req.user;
    const id = String(req.params.id);
    const agent = listAgents(user.id).find((entry) => entry.id === id);
    if (!agent) {
        res.status(404).json({ error: "agent not found" });
        return;
    }
    dropAgentSocket(id);
    for (const host of listHosts(user.id)) {
        if (host.config.kind === "agent" && host.config.agentId === id)
            deleteHost(user.id, host.id);
    }
    revokeAgent(id);
    res.json({ ok: true });
});
//# sourceMappingURL=agents.js.map