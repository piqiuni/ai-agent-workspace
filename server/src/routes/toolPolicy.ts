import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  PROTECTED_BOUNDARY_OPERATIONS,
  ToolPolicyValidationError,
  deleteHostMetadataInstructions,
  evaluateToolPreapproval,
  getUserToolPreapprovalPolicy,
  listHostMetadataInstructions,
  resolveHostMetadataInstructions,
  setHostMetadataInstructions,
  setUserToolPreapprovalPolicy,
} from "../toolPolicy.js";

export const toolPolicyRouter = express.Router();

toolPolicyRouter.get("/tool-policies", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  res.json({
    policy: getUserToolPreapprovalPolicy(user.id),
    protectedOperations: PROTECTED_BOUNDARY_OPERATIONS,
  });
});

toolPolicyRouter.put("/tool-policies", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const policy = setUserToolPreapprovalPolicy(user.id, body.rules);
    res.json({
      ok: true,
      policy,
      protectedOperations: PROTECTED_BOUNDARY_OPERATIONS,
    });
  } catch (error) {
    if (error instanceof ToolPolicyValidationError) {
      const status = error.code === "policy_boundary_blocked" ? 403 : 400;
      res.status(status).json({ error: error.message, code: error.code });
      return;
    }
    throw error;
  }
});

toolPolicyRouter.post("/tool-policies/evaluate", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const hostId = typeof body.hostId === "string" ? body.hostId.trim() : "";
  const toolName = typeof body.toolName === "string" ? body.toolName.trim() : "";
  const command = typeof body.command === "string" ? body.command : null;
  if (!toolName) {
    res.status(400).json({ error: "toolName is required", code: "validation_failed" });
    return;
  }
  const policy = getUserToolPreapprovalPolicy(user.id);
  res.json(evaluateToolPreapproval(policy, { hostId, toolName, command }));
});

toolPolicyRouter.get("/host-metadata-instructions", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const hostId = typeof req.query.hostId === "string" ? req.query.hostId.trim() : "";
  res.json({
    items: listHostMetadataInstructions(user.id),
    ...(hostId ? { resolved: resolveHostMetadataInstructions(user.id, hostId) } : {}),
  });
});

toolPolicyRouter.put("/host-metadata-instructions", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  try {
    const item = setHostMetadataInstructions(user.id, req.body);
    res.json({
      ok: true,
      item,
      items: listHostMetadataInstructions(user.id),
    });
  } catch (error) {
    if (error instanceof ToolPolicyValidationError) {
      res.status(400).json({ error: error.message, code: error.code });
      return;
    }
    throw error;
  }
});

toolPolicyRouter.delete(
  "/host-metadata-instructions/:hostId",
  requireUser,
  (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    const hostId = decodeURIComponent(String(req.params.hostId ?? ""));
    const deleted = deleteHostMetadataInstructions(user.id, hostId);
    res.json({ ok: true, deleted, items: listHostMetadataInstructions(user.id) });
  },
);
