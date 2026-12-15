import { getWorkspace, type HostRow } from "../../db.js";
import { verifiedWorkspaceScopeForCwd } from "../../hostPathScope.js";
import { cachedSession } from "../../sessions.js";
import { collectContextSources } from "./sources.js";
import { readContextOverlays } from "./overlays.js";
import { resolveContextSelection } from "./search.js";
import { ContextError } from "./types.js";

export function contextForDelivery(
  userId: string, host: HostRow, threadId: string, input: unknown,
): string {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ContextError("Project context selection required", 400, "validation_failed");
  }
  const body = input as Record<string, unknown>;
  if (typeof body.projectId !== "string" || typeof body.selectionId !== "string") {
    throw new ContextError("Project and selection identifiers required", 400, "validation_failed");
  }
  if (host.config.enabled === false) throw new ContextError("Host access revoked", 403);
  // Never trust request cwd to establish the target conversation's project.
  const cwd = cachedSession(host.id, threadId)?.session.cwd;
  if (!cwd) throw new ContextError("Current conversation workspace is unavailable");
  const { scope } = verifiedWorkspaceScopeForCwd(userId, host, cwd);
  const workspace = getWorkspace(userId, scope.workspaceId);
  if (!workspace || workspace.projectId !== body.projectId) {
    throw new ContextError("Context belongs to another project", 403, "context_project_mismatch");
  }
  return resolveContextSelection(userId, body.projectId, body.selectionId,
    collectContextSources(userId, body.projectId), readContextOverlays(userId, body.projectId)).text;
}

export function projectForContextSession(userId: string, host: HostRow, threadId: string): string | null {
  if (host.config.enabled === false) return null;
  const cwd = cachedSession(host.id, threadId)?.session.cwd;
  if (!cwd) return null;
  try {
    const { scope } = verifiedWorkspaceScopeForCwd(userId, host, cwd);
    return getWorkspace(userId, scope.workspaceId)?.projectId ?? null;
  } catch { return null; }
}
