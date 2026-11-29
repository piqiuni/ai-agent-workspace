import crypto from "node:crypto";
import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  DELEGATION_PERMISSIONS,
  PROVIDER_IDS,
  type DelegationPermission,
  type ProviderId,
} from "../contracts.js";
import {
  cancelDelegation,
  expireDelegationPlans,
  getDelegation,
  getHost,
  insertDelegation,
  listAgents,
  listDelegations,
  type DelegationRow,
} from "../db.js";
import { disabledHostPayload, isHostDisabled } from "../hostDisabled.js";
import { verifiedWorkspaceScope, WorkspaceScopeError } from "../hostPathScope.js";

export const delegationsRouter = express.Router();

function userIdOf(req: Request): string {
  return (req as AuthenticatedRequest).user!.id;
}

function optionalId(value: unknown, maximum: number): string | null {
  const id = String(value ?? "").trim();
  return id.length > 0 && id.length <= maximum && !/[\u0000-\u001f]/.test(id) ? id : null;
}

function publicDelegation(delegation: DelegationRow) {
  return {
    id: delegation.id,
    sourceAgentId: delegation.sourceAgentId,
    sourceAgentName: delegation.sourceAgentName,
    targetProviderId: delegation.targetProviderId,
    targetHostId: delegation.targetHostId,
    targetWorkspaceId: delegation.targetWorkspaceId,
    targetWorkspaceRoot: delegation.targetWorkspaceRoot,
    permission: delegation.permission,
    acceptanceCommands: delegation.acceptanceCommands,
    status: delegation.status,
    timeoutSeconds: delegation.timeoutSeconds,
    expiresAt: delegation.expiresAt,
    canceledAt: delegation.canceledAt,
    createdAt: delegation.createdAt,
    updatedAt: delegation.updatedAt,
    executionMode: delegation.executionMode,
    worktreeCreation: delegation.worktreeCreation,
  };
}

function conflict(res: Response, error: string): void {
  res.status(409).json({ error, code: "conflict" });
}

delegationsRouter.get("/", requireUser, (req: Request, res: Response) => {
  const userId = userIdOf(req);
  expireDelegationPlans(userId);
  res.json({ delegations: listDelegations(userId).map(publicDelegation) });
});

delegationsRouter.get("/:id", requireUser, (req: Request, res: Response) => {
  const userId = userIdOf(req);
  expireDelegationPlans(userId);
  const delegation = getDelegation(userId, String(req.params.id));
  if (!delegation) {
    res.status(404).json({ error: "delegation plan not found", code: "not_found" });
    return;
  }
  res.json({ delegation: publicDelegation(delegation) });
});

/**
 * Persist a delegation request without executing it.
 *
 * The only path authority is a current verified Workspace mapping. No
 * Provider connection, file write, Worktree creation, queue, or result row is
 * involved.
 */
delegationsRouter.post("/", requireUser, (req: Request, res: Response) => {
  const userId = userIdOf(req);
  const body = (req.body ?? {}) as Record<string, unknown>;
  const sourceAgentId = optionalId(body.sourceAgentId, 100);
  if (!sourceAgentId) {
    res.status(400).json({ error: "sourceAgentId is invalid", code: "validation_failed" });
    return;
  }
  const sourceAgent = listAgents(userId).find((agent) => agent.id === sourceAgentId);
  if (!sourceAgent) {
    res.status(404).json({ error: "source agent not found", code: "not_found" });
    return;
  }

  const target = (body.target ?? {}) as Record<string, unknown>;
  const targetProviderId = String(target.providerId ?? "");
  if (!PROVIDER_IDS.includes(targetProviderId as ProviderId)) {
    res.status(400).json({ error: "target provider is invalid", code: "validation_failed" });
    return;
  }
  const targetHostId = optionalId(target.hostId, 500);
  const targetWorkspaceId = optionalId(target.workspaceId, 500);
  if (!targetHostId || !targetWorkspaceId) {
    res.status(400).json({
      error: "target hostId and workspaceId are required",
      code: "validation_failed",
    });
    return;
  }
  const host = getHost(userId, targetHostId);
  if (!host) {
    res.status(404).json({ error: "target host not found", code: "not_found" });
    return;
  }
  if (isHostDisabled(host.config)) {
    res.status(409).json(disabledHostPayload());
    return;
  }

  let workspaceRoot: string;
  try {
    workspaceRoot = verifiedWorkspaceScope(userId, host, targetWorkspaceId).root;
  } catch (error) {
    if (error instanceof WorkspaceScopeError) {
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    }
    throw error;
  }

  const permission = String(body.permission ?? "");
  if (!DELEGATION_PERMISSIONS.includes(permission as DelegationPermission)) {
    res.status(400).json({
      error: "permission must be readonly, workspace or full",
      code: "validation_failed",
    });
    return;
  }

  const rawCommands = body.acceptanceCommands;
  if (!Array.isArray(rawCommands) || rawCommands.length === 0 || rawCommands.length > 8) {
    res.status(400).json({
      error: "acceptanceCommands must contain 1-8 commands",
      code: "validation_failed",
    });
    return;
  }
  const acceptanceCommands = rawCommands.map((entry) => String(entry).trim());
  if (acceptanceCommands.some((entry) => !entry || entry.length > 500 || entry.includes("\0"))) {
    res.status(400).json({ error: "acceptanceCommands contains an invalid command", code: "validation_failed" });
    return;
  }

  const timeoutSeconds =
    body.timeoutSeconds === undefined ? 3600 : Number(body.timeoutSeconds);
  if (
    !Number.isInteger(timeoutSeconds) ||
    timeoutSeconds < 1 ||
    timeoutSeconds > 86_400
  ) {
    res.status(400).json({
      error: "timeoutSeconds must be an integer between 1 and 86400",
      code: "validation_failed",
    });
    return;
  }

  const now = Date.now();
  const delegation = insertDelegation({
    id: crypto.randomUUID(),
    userId,
    sourceAgentId: sourceAgent.id,
    sourceAgentName: sourceAgent.name,
    targetProviderId: targetProviderId as ProviderId,
    targetHostId: host.id,
    targetWorkspaceId,
    targetWorkspaceRoot: workspaceRoot,
    permission: permission as DelegationPermission,
    acceptanceCommands,
    status: "planned",
    timeoutSeconds,
    expiresAt: now + timeoutSeconds * 1000,
    canceledAt: null,
    executionMode: "preview_only",
    worktreeCreation: false,
  });
  res.status(201).json({ delegation: publicDelegation(delegation) });
});

delegationsRouter.post("/:id/cancel", requireUser, (req: Request, res: Response) => {
  const userId = userIdOf(req);
  expireDelegationPlans(userId);
  const current = getDelegation(userId, String(req.params.id));
  if (!current) {
    res.status(404).json({ error: "delegation plan not found", code: "not_found" });
    return;
  }
  if (current.status === "expired") {
    conflict(res, "delegation plan has expired");
    return;
  }
  if (current.status === "canceled") {
    conflict(res, "delegation plan is already canceled");
    return;
  }
  const canceled = cancelDelegation(userId, current.id);
  if (!canceled) {
    res.status(404).json({ error: "delegation plan not found", code: "not_found" });
    return;
  }
  res.json({ delegation: publicDelegation(canceled) });
});
