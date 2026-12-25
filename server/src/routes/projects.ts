import crypto from "node:crypto";
import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  deleteProject,
  findWorkspaceByCanonicalPath,
  getHost,
  getPathMappingForWorkspace,
  getProject,
  getWorkspace,
  insertProject,
  insertWorkspaceIfMissing,
  listProjects,
  listWorkspaces,
  updateProject,
  updateWorkspace,
  type WorkspaceRow,
  WorkspacePathConflictError,
  workspacePathIdentityKeyForStoredWorkspace,
} from "../db.js";
import { inImmediateTransaction } from "../db/core.js";
import { listPmRuns } from "../db/pmRuns.js";
import { listWorkItemBindings } from "../db/pmBindings.js";
import { disabledHostPayload, isHostDisabled } from "../hostDisabled.js";
import { HostPathError, hostPathSemanticsFrom } from "../hostPath.js";
import {
  HostPathReportError,
  reportHostPath,
} from "../hostPathReport.js";
import {
  buildWorkspaceVerificationContexts,
  commitVerifiedPathReport,
  recordFailedPathVerification,
} from "../workspaceVerification.js";
import {
  buildWorkspaceReadOnlyPreview,
  WorkspacePreviewError,
} from "../workspacePreview.js";
import type { WorkspaceVerificationContext } from "../contracts.js";
import { workspacePathIdentityKey } from "../workspacePathIdentity.js";
import {
  publicPathMapping,
  publicWorkspaceWithMapping,
} from "../workspacePayload.js";
import { registerWorkspaceDeletionRoutes } from "./workspaceDeletion.js";
import { registerWorkspaceIdentityAuditRoute } from "./workspaceIdentityAudit.js";

export const projectsRouter = express.Router();

function userIdOf(req: Request): string {
  return (req as AuthenticatedRequest).user!.id;
}

function nameOf(value: unknown): string | null {
  const name = String(value ?? "").trim();
  return name.length > 0 && name.length <= 100 ? name : null;
}

function optionalText(value: unknown, maximum: number): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || String(value).trim() === "") return null;
  const text = String(value).trim();
  return text.length <= maximum && !text.includes("\0") ? text : undefined;
}

function isAbsoluteHostPath(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value);
}

function normalizedHostPath(value: string): string {
  const normalized = value.replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[A-Za-z]:\//.test(normalized) || normalized.startsWith("//")
    ? normalized.toLowerCase()
    : normalized;
}

/**
 * Filesystem roots and the Host home directory are not Projects. Importing
 * either would grant an entire machine as a Workspace, so both the import
 * route and the candidate preview reject them consistently.
 */
function isBroadRootPath(value: string, homePath?: string | null): boolean {
  const normalized = value.replace(/\\/g, "/");
  if (normalized === "/") return true;
  if (/^[A-Za-z]:\/?$/.test(normalized)) return true;
  if (/^\/\/[^/]+\/[^/]+\/?$/.test(normalized)) return true;
  const comparable = normalizedHostPath(normalized);
  if (homePath && comparable === normalizedHostPath(homePath)) return true;
  return /^(?:\/home\/[^/]+|\/Users\/[^/]+|\/root|[A-Za-z]:\/Users\/[^/]+)\/?$/i.test(normalized);
}

function defaultProjectName(entries: Array<{ cwd: string }>): string {
  for (const entry of entries) {
    const name = entry.cwd
      .replace(/\\/g, "/")
      .replace(/\/+$/, "")
      .split("/")
      .filter(Boolean)
      .at(-1);
    if (name) return name.slice(0, 100);
  }
  return "Imported project";
}

function kindOf(value: unknown): "checkout" | "worktree" | null {
  if (value === "checkout" || value === "worktree") return value;
  return null;
}

function publicWorkspace(
  workspace: WorkspaceRow,
  verificationContext: WorkspaceVerificationContext | null = null,
) {
  const verification = getPathMappingForWorkspace(workspace.userId, workspace.id);
  return publicWorkspaceWithMapping(workspace, verification, verificationContext);
}

function publicWorkspaces(
  userId: string,
  workspaces: readonly WorkspaceRow[],
  contextWorkspaces: readonly WorkspaceRow[] = workspaces,
) {
  const contexts = buildWorkspaceVerificationContexts(userId, contextWorkspaces);
  return workspaces.map((workspace) =>
    publicWorkspace(workspace, contexts.get(workspace.id) ?? null),
  );
}

function publicWorkspaceWithContext(userId: string, workspace: WorkspaceRow) {
  const contexts = buildWorkspaceVerificationContexts(userId, listWorkspaces(userId));
  return publicWorkspace(workspace, contexts.get(workspace.id) ?? null);
}

function conflict(res: Response, error: string): void {
  res.status(409).json({ error, code: "conflict" });
}

function validation(res: Response, error: string): void {
  res.status(400).json({ error, code: "validation_failed" });
}

function validateParent(
  res: Response,
  userId: string,
  subjectWorkspaceId: string | null,
  workspaceId: string | null,
  hostId: string,
  projectId: string | null,
  kind: "checkout" | "worktree",
): boolean {
  if (kind === "checkout" && workspaceId) {
    validation(res, "checkout workspaces cannot have a parent workspace");
    return false;
  }
  if (!workspaceId) return true;

  const visited = new Set<string>();
  let parentId: string | null = workspaceId;
  while (parentId) {
    if (visited.has(parentId)) {
      validation(res, "workspace parent relationship cannot contain a cycle");
      return false;
    }
    visited.add(parentId);
    if (parentId === subjectWorkspaceId) {
      validation(res, "workspace parent relationship cannot contain a cycle");
      return false;
    }

    const parent = getWorkspace(userId, parentId);
    if (!parent || parent.hostId !== hostId) {
      validation(res, "parent workspace must belong to the same host");
      return false;
    }
    if (parent.projectId && projectId && parent.projectId !== projectId) {
      conflict(res, "parent workspace belongs to another project");
      return false;
    }
    parentId = parent.parentWorkspaceId;
  }
  return true;
}

registerWorkspaceDeletionRoutes(projectsRouter);
registerWorkspaceIdentityAuditRoute(projectsRouter);

export function listLogicalProjects(userId: string) {
  const workspaces = listWorkspaces(userId);
  const publicById = new Map(
    publicWorkspaces(userId, workspaces).map((workspace) => [workspace.id, workspace] as const),
  );
  return listProjects(userId).map((project) => ({
    id: project.id,
    name: project.name,
    workspaces: workspaces
      .filter((workspace) => workspace.projectId === project.id)
      .map((workspace) => publicById.get(workspace.id)!),
  }));
}

projectsRouter.get("/projects", requireUser, (req: Request, res: Response) => {
  res.json({ projects: listLogicalProjects(userIdOf(req)) });
});

projectsRouter.post("/projects", requireUser, (req: Request, res: Response) => {
  const name = nameOf(req.body?.name);
  if (!name) {
    validation(res, "name must be 1-100 characters");
    return;
  }
  const project = insertProject(userIdOf(req), crypto.randomUUID(), name);
  res.status(201).json({ project: { id: project.id, name: project.name } });
});

/**
 * Create a Logical Project and map existing native projects/directories onto
 * Workspaces. This never discovers, verifies, renames or deletes a Provider
 * session; it only changes the Hub's project grouping.
 */
projectsRouter.post("/projects/import", requireUser, (req: Request, res: Response) => {
  const userId = userIdOf(req);
  const requested = req.body?.workspaces;
  if (!Array.isArray(requested) || requested.length === 0) {
    validation(res, "workspaces must contain at least one Host path");
    return;
  }
  if (requested.length > 100) {
    validation(res, "at most 100 workspaces may be imported at once");
    return;
  }

  let targetProjectId: string | null = null;
  if (req.body?.targetProjectId !== undefined && req.body?.targetProjectId !== null) {
    targetProjectId = optionalText(req.body.targetProjectId, 100) ?? null;
    if (!targetProjectId) {
      validation(res, "targetProjectId is invalid");
      return;
    }
    if (!getProject(userId, targetProjectId)) {
      res.status(404).json({ error: "project not found", code: "not_found" });
      return;
    }
  }

  let name: string | null = null;
  if (req.body?.name !== undefined && req.body?.name !== null) {
    name = nameOf(req.body.name);
    if (!name) {
      validation(res, "name must be 1-100 characters");
      return;
    }
  }

  const entries: Array<{
    key: string;
    hostId: string;
    cwd: string;
    nativeProjectId: string | null;
  }> = [];
  const seen = new Set<string>();
  for (const raw of requested as unknown[]) {
    if (!raw || typeof raw !== "object") {
      validation(res, "workspace entries must be objects");
      return;
    }
    const entry = raw as Record<string, unknown>;
    const hostId = String(entry.hostId ?? "").trim();
    const host = hostId ? getHost(userId, hostId) : null;
    if (!host) {
      res.status(404).json({ error: "host not found", code: "not_found" });
      return;
    }
    if (isHostDisabled(host.config)) {
      res.status(409).json(disabledHostPayload());
      return;
    }
    const cwd = String(entry.cwd ?? "").trim();
    if (!cwd || cwd.length > 2048 || cwd.includes("\0") || !isAbsoluteHostPath(cwd)) {
      validation(res, "cwd must be an absolute path on the selected host");
      return;
    }
    if (isBroadRootPath(cwd, host.config.homePath)) {
      validation(res, "cwd must not be a filesystem root or the Host home directory");
      return;
    }
    const key = workspacePathIdentityKey(hostId, cwd, host.config);
    if (seen.has(key)) continue;
    seen.add(key);
    const nativeProjectId =
      entry.nativeProjectId === undefined
        ? null
        : optionalText(entry.nativeProjectId, 200);
    if (nativeProjectId === undefined) {
      validation(res, "nativeProjectId is invalid");
      return;
    }
    entries.push({ key, hostId, cwd, nativeProjectId });
  }

  type ImportOutcome =
    | { conflicts: Array<Record<string, unknown>> }
    | { missingProject: true }
    | {
        project: { id: string; name: string };
        workspaces: WorkspaceRow[];
        reusedWorkspaceIds: string[];
      };

  let outcome: ImportOutcome;
  try {
    outcome = inImmediateTransaction(() => {
      const current = listWorkspaces(userId);
      const byKey = new Map<string, WorkspaceRow>();
      for (const workspace of current) {
        const config = getHost(userId, workspace.hostId)?.config;
        byKey.set(workspacePathIdentityKeyForStoredWorkspace(userId, workspace), workspace);
        byKey.set(workspacePathIdentityKey(workspace.hostId, workspace.cwd, config), workspace);
        const mapping = getPathMappingForWorkspace(userId, workspace.id);
        if (mapping?.state === "verified" && mapping.hostRoot) {
          byKey.set(
            workspacePathIdentityKey(workspace.hostId, mapping.hostRoot, config),
            workspace,
          );
        }
      }
      const conflicts: Array<Record<string, unknown>> = [];
      for (const entry of entries) {
        const currentHost = getHost(userId, entry.hostId);
        const existing =
          byKey.get(entry.key) ??
          (currentHost
            ? findWorkspaceByCanonicalPath(userId, currentHost, entry.cwd)
            : null);
        if (existing && existing.projectId !== null && existing.projectId !== targetProjectId) {
          conflicts.push({
            hostId: entry.hostId,
            cwd: entry.cwd,
            projectId: existing.projectId,
            reason: "workspace belongs to another project",
          });
        }
      }
      if (conflicts.length > 0) return { conflicts };

      let project = targetProjectId ? getProject(userId, targetProjectId) : null;
      if (targetProjectId && !project) return { missingProject: true } as ImportOutcome;
      project ??= insertProject(userId, crypto.randomUUID(), name ?? defaultProjectName(entries));

      const workspaces: WorkspaceRow[] = [];
      const reusedWorkspaceIds: string[] = [];
      for (const entry of entries) {
        const currentHost = getHost(userId, entry.hostId);
        const existing =
          byKey.get(entry.key) ??
          (currentHost
            ? findWorkspaceByCanonicalPath(userId, currentHost, entry.cwd)
            : null);
        if (existing) {
          const updated =
            existing.projectId === project.id
              ? existing
              : updateWorkspace(userId, existing.id, {
                  projectId: project.id,
                  branch: existing.branch,
                  kind: existing.kind,
                  parentWorkspaceId: existing.parentWorkspaceId,
                });
          if (!updated) throw new Error("workspace disappeared during project import");
          workspaces.push(updated);
          reusedWorkspaceIds.push(updated.id);
          continue;
        }
        const inserted = insertWorkspaceIfMissing({
          id: crypto.randomUUID(),
          userId,
          projectId: project.id,
          hostId: entry.hostId,
          cwd: entry.cwd,
          branch: null,
          kind: "checkout",
          parentWorkspaceId: null,
        });
        if (!inserted.created) {
          const existingWorkspace = inserted.workspace;
          if (
            existingWorkspace.projectId !== null &&
            existingWorkspace.projectId !== project.id
          ) {
            throw new WorkspacePathConflictError(existingWorkspace.id);
          }
          const updated =
            existingWorkspace.projectId === project.id
              ? existingWorkspace
              : updateWorkspace(userId, existingWorkspace.id, {
                  projectId: project.id,
                  branch: existingWorkspace.branch,
                  kind: existingWorkspace.kind,
                  parentWorkspaceId: existingWorkspace.parentWorkspaceId,
                });
          if (!updated) throw new Error("workspace disappeared during project import");
          workspaces.push(updated);
          reusedWorkspaceIds.push(updated.id);
          continue;
        }
        workspaces.push(inserted.workspace);
      }
      return {
        project: { id: project.id, name: project.name },
        workspaces,
        reusedWorkspaceIds,
      };
    });
  } catch (error) {
    if (
      error instanceof WorkspacePathConflictError ||
      /UNIQUE constraint failed: workspaces\.host_id, workspaces\.cwd/.test(String(error))
    ) {
      conflict(res, "workspace path is already registered on this host");
      return;
    }
    throw error;
  }

  if ("conflicts" in outcome) {
    res.status(409).json({
      error: "one or more workspaces belong to another project",
      code: "conflict",
      project: null,
      workspaces: [],
      reusedWorkspaceIds: [],
      conflicts: outcome.conflicts,
    });
    return;
  }
  if ("missingProject" in outcome) {
    res.status(404).json({ error: "project not found", code: "not_found" });
    return;
  }
  res.status(201).json({
    project: outcome.project,
    workspaces: publicWorkspaces(userId, outcome.workspaces, listWorkspaces(userId)),
    reusedWorkspaceIds: outcome.reusedWorkspaceIds,
    conflicts: [],
  });
});

projectsRouter.patch("/projects/:id", requireUser, (req: Request, res: Response) => {
  const userId = userIdOf(req);
  const id = String(req.params.id);
  if (!getProject(userId, id)) {
    res.status(404).json({ error: "project not found", code: "not_found" });
    return;
  }
  const name = nameOf(req.body?.name);
  if (!name) {
    validation(res, "name must be 1-100 characters");
    return;
  }
  const project = updateProject(userId, id, name)!;
  res.json({ project: { id: project.id, name: project.name } });
});

projectsRouter.delete("/projects/:id", requireUser, (req: Request, res: Response) => {
  const userId = userIdOf(req);
  const id = String(req.params.id);
  const result = inImmediateTransaction(() => {
    if (!getProject(userId, id)) return "not_found";
    if (listPmRuns(userId, id).length || listWorkItemBindings(userId, { projectId: id }).length) {
      return "history";
    }
    return deleteProject(userId, id) ? "deleted" : "not_found";
  });
  if (result === "not_found") {
    res.status(404).json({ error: "project not found", code: "not_found" });
    return;
  }
  if (result === "history") {
    res.status(409).json({
      error: "Project execution history requires an explicit retention policy; archive the project instead",
      code: "hard_delete_policy_required",
    });
    return;
  }
  res.json({ ok: true });
});

projectsRouter.get("/workspaces", requireUser, (req: Request, res: Response) => {
  const userId = userIdOf(req);
  res.json({ workspaces: publicWorkspaces(userId, listWorkspaces(userId)) });
});

/**
 * A bounded, read-only directory preview for a registered Workspace. It is
 * intentionally not a path-authority endpoint: it accepts no path input and
 * cannot be used to open a session, terminal, media read or write.
 */
projectsRouter.get(
  "/workspaces/:id/preview",
  requireUser,
  async (req: Request, res: Response) => {
    const userId = userIdOf(req);
    const workspace = getWorkspace(userId, String(req.params.id));
    if (!workspace) {
      res.status(404).json({ error: "workspace not found", code: "not_found" });
      return;
    }
    const host = getHost(userId, workspace.hostId);
    if (!host) {
      res.status(404).json({ error: "workspace host not found", code: "not_found" });
      return;
    }
    if (isHostDisabled(host.config)) {
      res.status(409).json(disabledHostPayload());
      return;
    }
    const mapping = getPathMappingForWorkspace(userId, workspace.id);
    const verificationContext = buildWorkspaceVerificationContexts(
      userId,
      listWorkspaces(userId),
    ).get(workspace.id);
    try {
      const preview = await buildWorkspaceReadOnlyPreview(
        {
          workspaceId: workspace.id,
          hostId: workspace.hostId,
          cwd: workspace.cwd,
          mapping: mapping
            ? {
                state: mapping.state,
                errorCode: mapping.errorCode,
                error: mapping.error,
              }
            : null,
          verificationContext,
        },
        host.config,
      );
      res.setHeader("Cache-Control", "no-store");
      res.json({ preview });
    } catch (error) {
      if (error instanceof WorkspacePreviewError) {
        res.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
      res.status(502).json({
        error: (error as Error).message || "failed to preview workspace",
        code: "upstream_failed",
      });
    }
  },
);

projectsRouter.post("/workspaces", requireUser, (req: Request, res: Response) => {
  const userId = userIdOf(req);
  const hostId = String(req.body?.hostId ?? "").trim();
  const host = getHost(userId, hostId);
  if (!host) {
    res.status(404).json({ error: "host not found", code: "not_found" });
    return;
  }

  const projectId =
    req.body?.projectId === undefined ? null : optionalText(req.body.projectId, 100);
  if (projectId === undefined) {
    validation(res, "projectId is invalid");
    return;
  }
  if (projectId && !getProject(userId, projectId)) {
    res.status(404).json({ error: "project not found", code: "not_found" });
    return;
  }

  const cwd = String(req.body?.cwd ?? "").trim();
  if (!cwd || cwd.length > 2048 || cwd.includes("\0") || !isAbsoluteHostPath(cwd)) {
    validation(res, "cwd must be an absolute path on the selected host");
    return;
  }
  const branch = req.body?.branch === undefined ? null : optionalText(req.body.branch, 255);
  if (branch === undefined) {
    validation(res, "branch must be at most 255 characters");
    return;
  }
  const kind = req.body?.kind === undefined ? "checkout" : kindOf(req.body.kind);
  if (!kind) {
    validation(res, "kind must be checkout or worktree");
    return;
  }
  const parentWorkspaceId =
    req.body?.parentWorkspaceId === undefined
      ? null
      : optionalText(req.body.parentWorkspaceId, 100);
  if (parentWorkspaceId === undefined) {
    validation(res, "parentWorkspaceId is invalid");
    return;
  }
  if (!validateParent(res, userId, null, parentWorkspaceId, hostId, projectId, kind)) return;
  if (findWorkspaceByCanonicalPath(userId, host, cwd)) {
    conflict(res, "workspace path is already registered on this host");
    return;
  }

  try {
    const inserted = insertWorkspaceIfMissing({
      id: crypto.randomUUID(),
      userId,
      projectId,
      hostId,
      cwd,
      branch,
      kind,
      parentWorkspaceId,
    });
    if (!inserted.created) {
      conflict(res, "workspace path is already registered on this host");
      return;
    }
    res.status(201).json({
      workspace: publicWorkspaceWithContext(userId, inserted.workspace),
    });
  } catch (error) {
    if (
      error instanceof WorkspacePathConflictError ||
      /UNIQUE constraint failed: workspaces\.host_id, workspaces\.cwd/.test(String(error))
    ) {
      conflict(res, "workspace path is already registered on this host");
      return;
    }
    throw error;
  }
});

projectsRouter.patch("/workspaces/:id", requireUser, (req: Request, res: Response) => {
  const userId = userIdOf(req);
  const id = String(req.params.id);
  const current = getWorkspace(userId, id);
  if (!current) {
    res.status(404).json({ error: "workspace not found", code: "not_found" });
    return;
  }

  let projectId = current.projectId;
  if (req.body?.projectId !== undefined) {
    const nextProjectId = optionalText(req.body.projectId, 100);
    if (nextProjectId === undefined) {
      validation(res, "projectId is invalid");
      return;
    }
    if (nextProjectId && !getProject(userId, nextProjectId)) {
      res.status(404).json({ error: "project not found", code: "not_found" });
      return;
    }
    projectId = nextProjectId;
  }

  const branch = req.body?.branch === undefined ? current.branch : optionalText(req.body.branch, 255);
  if (branch === undefined) {
    validation(res, "branch must be at most 255 characters");
    return;
  }
  const kind = req.body?.kind === undefined ? current.kind : kindOf(req.body.kind);
  if (!kind) {
    validation(res, "kind must be checkout or worktree");
    return;
  }
  const parentWorkspaceId =
    req.body?.parentWorkspaceId === undefined
      ? current.parentWorkspaceId
      : optionalText(req.body.parentWorkspaceId, 100);
  if (parentWorkspaceId === undefined) {
    validation(res, "parentWorkspaceId is invalid");
    return;
  }
  if (!validateParent(res, userId, id, parentWorkspaceId, current.hostId, projectId, kind)) return;

  const incompatibleChild = listWorkspaces(userId).find(
    (workspace) =>
      workspace.parentWorkspaceId === id &&
      workspace.projectId !== null &&
      projectId !== null &&
      workspace.projectId !== projectId,
  );
  if (incompatibleChild) {
    conflict(res, "workspace cannot move to a different project while its child belongs to another");
    return;
  }

  const updated = updateWorkspace(userId, id, {
    projectId,
    branch,
    kind,
    parentWorkspaceId,
  });
  if (!updated) {
    res.status(404).json({ error: "workspace not found", code: "not_found" });
    return;
  }
  res.json({ workspace: publicWorkspaceWithContext(userId, updated) });
});

/**
 * Run one bounded, read-only Host check and persist the adapter's path report.
 * This route does not grant file or execution access; consumers must still
 * require a verified mapping.
 */
projectsRouter.post("/workspaces/:id/verify", requireUser, async (req: Request, res: Response) => {
  const userId = userIdOf(req);
  const workspace = getWorkspace(userId, String(req.params.id));
  if (!workspace) {
    res.status(404).json({ error: "workspace not found", code: "not_found" });
    return;
  }
  const host = getHost(userId, workspace.hostId);
  if (!host) {
    res.status(404).json({ error: "workspace host not found", code: "not_found" });
    return;
  }
  if (isHostDisabled(host.config)) {
    res.status(409).json(disabledHostPayload());
    return;
  }

  const mappingBefore = getPathMappingForWorkspace(userId, workspace.id);
  const hostUpdatedAt = host.updatedAt;
  try {
    const report = await reportHostPath(host.config, workspace.cwd);
    const commit = commitVerifiedPathReport(
      userId,
      host,
      workspace,
      report,
      mappingBefore,
      hostUpdatedAt,
    );
    if (commit.conflict) {
      res.status(409).json({
        error: "Host, Workspace or path mapping changed during verification; retry",
        code: "conflict",
      });
      return;
    }
    res.json({
      workspace: publicWorkspaceWithContext(userId, commit.workspace),
      verification: publicPathMapping(commit.mapping),
    });
  } catch (error) {
    const semantic = hostPathSemanticsFrom(host.config);
    const code =
      error instanceof HostPathReportError || error instanceof HostPathError
        ? error.code
        : "host_offline";
    const message =
      error instanceof HostPathReportError || error instanceof HostPathError
        ? error.message
        : "host path report failed";
    // Only a definite "this path is not a usable Workspace root" may revoke an
    // existing verified mapping. Transport, authentication and capability
    // failures say nothing about the path; overwriting the mapping there would
    // silently strip path authority and delete media tokens on a temporary
    // outage.
    const deterministicPathRejection =
      code === "invalid_path" ||
      code === "path_unverified" ||
      code === "path_outside_scope";
    const preserveVerifiedMapping =
      mappingBefore?.state === "verified" && !deterministicPathRejection;
    if (!preserveVerifiedMapping) {
      recordFailedPathVerification(
        userId,
        host,
        workspace,
        mappingBefore,
        hostUpdatedAt,
        {
          platform: semantic.platform,
          caseSensitivity: semantic.caseSensitivity,
          homePath: semantic.homePath,
          errorCode: code,
          error: message,
        },
      );
    }
    const status =
      code === "invalid_path" || code === "path_mapping_missing" || code === "path_outside_scope"
        ? 400
        : code === "host_offline"
          ? 502
          : 409;
    res.status(status).json({ error: message, code });
  }
});
