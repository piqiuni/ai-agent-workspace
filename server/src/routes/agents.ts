import crypto from "node:crypto";
import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  deleteHost,
  insertAgent,
  listAgents,
  listHosts,
  revokeAgent,
} from "../db.js";
import {
  clearAgentRequestHistory,
  agentCapacityQuarantineFor,
  agentHostsForUser,
  agentTokenHash,
  dropAgentSocket,
  listAgentCapacityRecoveryAudit,
  liveAgentsFor,
  recoverAgentCapacity,
} from "../agents.js";

export const agentsRouter = express.Router();

function rejectQuarantinedAgentDelete(
  res: Response,
  quarantine: NonNullable<ReturnType<typeof agentCapacityQuarantineFor>>,
): void {
  res.status(409).json({
    error: "Agent has unconfirmed terminated process-tree capacity; recover it before revoking",
    code: "capacity_quarantine_active",
    recoveryRequired: true,
    handles: quarantine.handles,
  });
}

agentsRouter.get("/", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const live = new Set(liveAgentsFor(user.id).map((session) => session.agentId));
  res.json({
    agents: listAgents(user.id).map((agent) => ({
      id: agent.id,
      name: agent.name,
      online: live.has(agent.id),
      createdAt: agent.createdAt,
      lastSeenAt: agent.lastSeenAt,
      hosts: agentHostsForUser(user.id).length,
      capacityQuarantine: agentCapacityQuarantineFor(agent.id),
    })),
  });
});

agentsRouter.get("/:id/capacity-quarantine", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const id = String(req.params.id);
  if (!listAgents(user.id).some((entry) => entry.id === id)) {
    res.status(404).json({ error: "agent not found" });
    return;
  }
  res.json({
    quarantine: agentCapacityQuarantineFor(id),
    audit: listAgentCapacityRecoveryAudit(id),
  });
});

agentsRouter.post("/:id/capacity-recovery", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const id = String(req.params.id);
  if (!listAgents(user.id).some((entry) => entry.id === id)) {
    res.status(404).json({ error: "agent not found" });
    return;
  }
  if (req.body?.confirm !== true) {
    res.status(400).json({
      error: "explicit confirmation is required",
      code: "confirmation_required",
    });
    return;
  }
  const reason = String(req.body?.reason ?? "").trim().slice(0, 300);
  const evidence = String(req.body?.evidence ?? "").trim().slice(0, 500);
  if (!reason || !evidence) {
    res.status(400).json({
      error: "reason and ownership/proof evidence are required",
      code: "recovery_evidence_required",
    });
    return;
  }
  try {
    const recovery = recoverAgentCapacity(id, {
      actor: `${user.username}:${user.id}`,
      reason,
      evidence,
    });
    res.json({ ok: true, recovery });
  } catch (error) {
    const message = (error as Error).message;
    res.status(/no capacity quarantine/.test(message) ? 409 : 500).json({
      error: message,
      code: /no capacity quarantine/.test(message)
        ? "capacity_recovery_not_available"
        : "capacity_recovery_failed",
    });
  }
});

agentsRouter.post("/", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const name = String(req.body?.name ?? "Local agent").trim().slice(0, 60) || "Local agent";
  const token = crypto.randomBytes(32).toString("base64url");
  const agent = insertAgent(user.id, crypto.randomUUID(), name, agentTokenHash(token));
  res.json({ agent: { id: agent.id, name: agent.name }, token });
});

agentsRouter.delete("/:id", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const id = String(req.params.id);
  const agent = listAgents(user.id).find((entry) => entry.id === id);
  if (!agent) {
    res.status(404).json({ error: "agent not found" });
    return;
  }
  const quarantine = agentCapacityQuarantineFor(id);
  if (quarantine) {
    rejectQuarantinedAgentDelete(res, quarantine);
    return;
  }
  dropAgentSocket(id);
  // Socket teardown can synchronously reject an in-flight cancellation.
  const teardownQuarantine = agentCapacityQuarantineFor(id);
  if (teardownQuarantine) {
    rejectQuarantinedAgentDelete(res, teardownQuarantine);
    return;
  }
  clearAgentRequestHistory(id);
  for (const host of listHosts(user.id)) {
    if (host.config.kind === "agent" && host.config.agentId === id) deleteHost(user.id, host.id);
  }
  revokeAgent(id);
  res.json({ ok: true });
});
