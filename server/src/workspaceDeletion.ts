import {
  deleteWorkspace,
  getWorkspace,
} from "./db/hosts.js";
import { db, inImmediateTransaction } from "./db/core.js";
import {
  reparentWorkspaceReferences,
  workspaceReferenceSnapshot,
  WorkspaceReferenceError,
  type WorkspaceReferenceSnapshot,
} from "./db/workspaceReferences.js";

export interface WorkspaceDeletionRequest {
  confirm?: unknown;
  expectedFingerprint?: unknown;
  reparentToWorkspaceId?: unknown;
}

export type WorkspaceDeletionOutcome =
  | { kind: "not_found" }
  | {
      kind: "deleted" | "reparented";
      snapshot: WorkspaceReferenceSnapshot;
      targetWorkspaceId?: string;
    }
  | {
      kind:
        | "rejected"
        | "stale"
        | "fingerprint_required"
        | "target_required"
        | "target_not_found"
        | "target_host_mismatch";
      snapshot: WorkspaceReferenceSnapshot;
    };

/**
 * Delete only a reference-free Workspace. Durable references must be moved
 * explicitly to another Workspace on the same Host with the exact fingerprint
 * observed inside this immediate transaction.
 */
export function resolveWorkspaceDeletion(
  userId: string,
  workspaceId: string,
  request: WorkspaceDeletionRequest = {},
): WorkspaceDeletionOutcome {
  return inImmediateTransaction<WorkspaceDeletionOutcome>(() => {
    const workspace = getWorkspace(userId, workspaceId);
    if (!workspace) return { kind: "not_found" };
    const snapshot = workspaceReferenceSnapshot(
      db,
      userId,
      workspaceId,
    );
    if (!snapshot) return { kind: "not_found" };
    return snapshot.requiresResolution
      ? resolveReferencedDeletion(userId, workspace.hostId, workspaceId, snapshot, request)
      : deleteReferenceFreeWorkspace(userId, workspaceId, snapshot);
  });
}

function deleteReferenceFreeWorkspace(
  userId: string,
  workspaceId: string,
  snapshot: WorkspaceReferenceSnapshot,
): WorkspaceDeletionOutcome {
  return deleteWorkspace(userId, workspaceId)
    ? { kind: "deleted", snapshot }
    : { kind: "not_found" };
}

function resolveReferencedDeletion(
  userId: string,
  sourceHostId: string,
  workspaceId: string,
  snapshot: WorkspaceReferenceSnapshot,
  request: WorkspaceDeletionRequest,
): WorkspaceDeletionOutcome {
  if (request.confirm !== true) return { kind: "rejected", snapshot };
  const expected =
    typeof request.expectedFingerprint === "string"
      ? request.expectedFingerprint.trim()
      : "";
  if (!/^[a-f0-9]{64}$/.test(expected)) {
    return { kind: "fingerprint_required", snapshot };
  }
  if (expected !== snapshot.fingerprint) {
    return { kind: "stale", snapshot };
  }
  const targetId = String(request.reparentToWorkspaceId ?? "").trim();
  if (!targetId) return { kind: "target_required", snapshot };
  const target = getWorkspace(userId, targetId);
  if (!target) return { kind: "target_not_found", snapshot };
  if (target.hostId !== sourceHostId) {
    return { kind: "target_host_mismatch", snapshot };
  }

  reparentWorkspaceReferences(
    db,
    userId,
    workspaceId,
    target.id,
  );
  const after = workspaceReferenceSnapshot(
    db,
    userId,
    workspaceId,
  );
  if (!after || after.totalReferences !== 0) {
    throw new WorkspaceReferenceError(
      "reparent_integrity",
      "Workspace references remain after explicit reparenting",
    );
  }
  if (!deleteWorkspace(userId, workspaceId)) {
    throw new WorkspaceReferenceError(
      "reparent_conflict",
      "Source Workspace disappeared during explicit cleanup",
    );
  }
  return { kind: "reparented", snapshot, targetWorkspaceId: target.id };
}
