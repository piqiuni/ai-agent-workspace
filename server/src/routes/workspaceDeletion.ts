import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  db,
  getWorkspace,
  listWorkspaces,
  type WorkspaceRow,
} from "../db.js";
import {
  workspaceReferenceSnapshot,
  workspaceReparentTargetIds,
  WorkspaceReferenceError,
  type WorkspaceReferenceSnapshot,
} from "../db/workspaceReferences.js";
import {
  resolveWorkspaceDeletion,
  type WorkspaceDeletionOutcome,
  type WorkspaceDeletionRequest,
} from "../workspaceDeletion.js";
import { publicWorkspace } from "../workspacePayload.js";

function userIdOf(req: Request): string {
  return (req as AuthenticatedRequest).user!.id;
}

function deletionImpact(
  userId: string,
  workspace: WorkspaceRow,
  snapshot: WorkspaceReferenceSnapshot,
) {
  const eligibleTargets = new Set(
    workspaceReparentTargetIds(db, userId, workspace.id),
  );
  return {
    ...snapshot,
    reparentTargets: listWorkspaces(userId)
      .filter((candidate) => eligibleTargets.has(candidate.id))
      .slice(0, 50)
      .map((candidate) => publicWorkspace(candidate)),
  };
}

function responseImpact(
  userId: string,
  workspaceId: string,
  snapshot: WorkspaceReferenceSnapshot,
) {
  const workspace = getWorkspace(userId, workspaceId);
  return workspace ? deletionImpact(userId, workspace, snapshot) : null;
}

export function registerWorkspaceDeletionRoutes(router: express.Router): void {
  router.get(
    "/workspaces/:id/delete-impact",
    requireUser,
    (req: Request, res: Response) => {
      const userId = userIdOf(req);
      const workspace = getWorkspace(userId, String(req.params.id));
      if (!workspace) {
        res.status(404).json({ error: "workspace not found", code: "not_found" });
        return;
      }
      const snapshot = workspaceReferenceSnapshot(db, userId, workspace.id);
      if (!snapshot) {
        res.status(404).json({ error: "workspace not found", code: "not_found" });
        return;
      }
      res.setHeader("Cache-Control", "no-store");
      res.json({ impact: deletionImpact(userId, workspace, snapshot) });
    },
  );

  router.delete("/workspaces/:id", requireUser, (req: Request, res: Response) => {
    const userId = userIdOf(req);
    const id = String(req.params.id);
    let outcome: WorkspaceDeletionOutcome;
    try {
      outcome = resolveWorkspaceDeletion(
        userId,
        id,
        (req.body && typeof req.body === "object"
          ? req.body
          : {}) as WorkspaceDeletionRequest,
      );
    } catch (error) {
      if (!(error instanceof WorkspaceReferenceError)) throw error;
      const snapshot = getWorkspace(userId, id)
        ? workspaceReferenceSnapshot(db, userId, id)
        : null;
      res.status(409).json({
        error: error.message,
        code: error.code,
        impact: snapshot ? responseImpact(userId, id, snapshot) : null,
      });
      return;
    }
    if (outcome.kind === "not_found") {
      res.status(404).json({ error: "workspace not found", code: "not_found" });
      return;
    }
    const conflict: readonly [number, string] | null =
      outcome.kind === "rejected"
        ? ([409, "workspace_references_require_resolution"] as const)
        : outcome.kind === "stale"
          ? ([409, "workspace_references_changed"] as const)
          : outcome.kind === "fingerprint_required"
            ? ([409, "workspace_reference_fingerprint_required"] as const)
            : outcome.kind === "target_required"
              ? ([400, "workspace_reparent_target_required"] as const)
              : outcome.kind === "target_not_found"
                ? ([404, "workspace_reparent_target_not_found"] as const)
                : outcome.kind === "target_host_mismatch"
                  ? ([409, "workspace_reparent_host_mismatch"] as const)
                  : null;
    if (conflict) {
      res.status(conflict[0]).json({
        error: "Workspace cleanup requires an explicit, current reparent decision",
        code: conflict[1],
        impact: responseImpact(userId, id, outcome.snapshot),
      });
      return;
    }
    res.json({
      ok: true,
      deletion: {
        reparented: outcome.kind === "reparented",
        ...(outcome.kind === "reparented" && outcome.targetWorkspaceId
          ? { targetWorkspaceId: outcome.targetWorkspaceId }
          : {}),
        snapshot: outcome.snapshot,
      },
    });
  });
}
