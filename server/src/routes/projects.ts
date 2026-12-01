import crypto from "node:crypto";
import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  deleteProject,
  deleteMediaRefsForWorkspace,
  deleteWorkspace,
  getHost,
  getPathMappingForWorkspace,
  getProject,
  getWorkspace,
  insertProject,
  insertWorkspace,
  listProjects,
  listWorkspaces,
  savePathMapping,
  updateProject,
  updateWorkspace,
  type PathMappingRow,
  type WorkspaceRow,
} from "../db.js";
import { disabledHostPayload, isHostDisabled } from "../hostDisabled.js";
import { HostPathError, hostPathSemanticsFrom } from "../hostPath.js";
import {
  HostPathReportError,
  reportHostPath,
} from "../hostPathReport.js";
import {
  commitVerifiedPathReport,
  verificationWriteStillCurrent,
} from "../workspaceVerification.js";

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

function kindOf(value: unknown): "checkout" | "worktree" | null {
  if (value === "checkout" || value === "worktree") return value;
  return null;
}

function publicWorkspace(workspace: WorkspaceRow) {
  const verification = getPathMappingForWorkspace(workspace.userId, workspace.id);
  return {
    id: workspace.id,
    projectId: workspace.projectId,
    hostId: workspace.hostId,
    cwd: workspace.cwd,
    branch: workspace.branch,
    kind: workspace.kind,
    parentWorkspaceId: workspace.parentWorkspaceId,
    verification: verification ? publicPathMapping(verification) : null,
  };
}

function publicPathMapping(mapping: PathMappingRow): Record<string, unknown> {
  return {
    id: mapping.id,
    hostId: mapping.hostId,
    workspaceId: mapping.workspaceId,
    localRoot: mapping.localRoot,
    hostRoot: mapping.hostRoot,
    state: mapping.state,
    platform: mapping.platform,
    caseSensitivity: mapping.caseSensitivity,
    homePath: mapping.homePath,
    verifiedAt: mapping.verifiedAt,
    errorCode: mapping.errorCode,
    error: mapping.error,
  };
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

projectsRouter.get("/projects", requireUser, (req: Request, res: Response) => {
  const userId = userIdOf(req);
  const workspaces = listWorkspaces(userId);
  res.json({
    projects: listProjects(userId).map((project) => ({
      id: project.id,
      name: project.name,
      workspaces: workspaces
        .filter((workspace) => workspace.projectId === project.id)
        .map(publicWorkspace),
    })),
  });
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
  if (!deleteProject(userIdOf(req), String(req.params.id))) {
    res.status(404).json({ error: "project not found", code: "not_found" });
    return;
  }
  res.json({ ok: true });
});

projectsRouter.get("/workspaces", requireUser, (req: Request, res: Response) => {
  res.json({ workspaces: listWorkspaces(userIdOf(req)).map(publicWorkspace) });
});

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
  if (
    listWorkspaces(userId).some(
      (workspace) =>
        workspace.hostId === hostId &&
        normalizedHostPath(workspace.cwd) === normalizedHostPath(cwd),
    )
  ) {
    conflict(res, "workspace path is already registered on this host");
    return;
  }

  try {
    const workspace = insertWorkspace({
      id: crypto.randomUUID(),
      userId,
      projectId,
      hostId,
      cwd,
      branch,
      kind,
      parentWorkspaceId,
    });
    res.status(201).json({ workspace: publicWorkspace(workspace) });
  } catch (error) {
    if (/UNIQUE constraint failed: workspaces\.host_id, workspaces\.cwd/.test(String(error))) {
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
  res.json({ workspace: publicWorkspace(updated) });
});

projectsRouter.delete("/workspaces/:id", requireUser, (req: Request, res: Response) => {
  const userId = userIdOf(req);
  const id = String(req.params.id);
  if (!deleteWorkspace(userId, id)) {
    res.status(404).json({ error: "workspace not found", code: "not_found" });
    return;
  }
  deleteMediaRefsForWorkspace(userId, id);
  res.json({ ok: true });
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
      workspace: publicWorkspace(commit.workspace),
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
    if (
      !preserveVerifiedMapping &&
      verificationWriteStillCurrent(
        userId,
        host.id,
        hostUpdatedAt,
        workspace.id,
        workspace.cwd,
        mappingBefore,
      )
    ) {
      savePathMapping({
        userId,
        hostId: host.id,
        workspaceId: workspace.id,
        localRoot: null,
        hostRoot: null,
        state: "failed",
        platform: semantic.platform,
        caseSensitivity: semantic.caseSensitivity,
        homePath: semantic.homePath,
        verifiedAt: null,
        errorCode: code,
        error: message,
      });
      deleteMediaRefsForWorkspace(userId, workspace.id);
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
