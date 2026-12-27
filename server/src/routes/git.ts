import crypto from "node:crypto";
import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  findWorkspaceByCanonicalPath,
  getHost,
  getPathMappingForWorkspace,
  insertWorkspaceIfMissing,
  listWorkspaces,
  type HostRow,
  type PathMappingRow,
  type WorkspaceRow,
} from "../db.js";
import { listTaskWorkspaces } from "../db/taskWorkspaces.js";
import {
  commitGitChanges,
  createSessionWorktree,
  GitInspectorError,
  inspectGitDiff,
  inspectGitStatus,
  pushGitChanges,
  suggestCommitMessage,
  type GitDiffScope,
} from "../git/inspector.js";
import {
  createSshSessionWorktree,
  getUserGitWorktreeSettings,
  inspectSshGitDiff,
  inspectSshGitStatus,
  resolveAuthorizedSshGitCwd,
  runPostCreateHook,
} from "../git/worktrees.js";
import { disabledHostPayload, isHostDisabled } from "../hostDisabled.js";
import { HostPathError, isHostPathWithinScope, normalizeHostAbsolutePath } from "../hostPath.js";
import { verifyScopedHostRealPath } from "../hostPathRealPath.js";
import { HostPathReportError, reportHostPath } from "../hostPathReport.js";
import { verifiedWorkspaceScopeForCwd, WorkspaceScopeError } from "../hostPathScope.js";
import {
  canonicalLocalDirectory,
  comparableShellPath,
  isSensitiveOrBroadPath,
  localHostSemantics,
} from "../terminalShellScope.js";
import { commitVerifiedPathReport } from "../workspaceVerification.js";
import { sameCanonicalWorkspacePath } from "../workspacePathIdentity.js";
import { publicWorkspaceWithMapping } from "../workspacePayload.js";

export const gitRouter = express.Router();

function userIdOf(req: Request): string {
  return (req as AuthenticatedRequest).user!.id;
}

function sendGitError(res: Response, error: unknown): void {
  if (error instanceof GitInspectorError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  if (error instanceof WorkspaceScopeError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  if (error instanceof HostPathReportError || error instanceof HostPathError) {
    res.status(409).json({ error: error.message, code: error.code });
    return;
  }
  res.status(502).json({
    error: error instanceof Error ? error.message : "git operation failed",
    code: "git_failed",
  });
}

function requireGitHost(
  req: Request,
  res: Response,
  allowSsh = false,
): { userId: string; host: HostRow } | null {
  const userId = userIdOf(req);
  const host = getHost(userId, String(req.params.id));
  if (!host) {
    res.status(404).json({ error: "host not found", code: "not_found" });
    return null;
  }
  if (isHostDisabled(host.config)) {
    res.status(409).json(disabledHostPayload());
    return null;
  }
  if (host.config.kind !== "local" && !(allowSsh && host.config.kind === "ssh")) {
    res.status(409).json({
      error: allowSsh
        ? "Git Inspector requires a local or SSH Host"
        : "Git Inspector currently supports local Hosts only",
      code: "platform_unsupported",
    });
    return null;
  }
  return { userId, host };
}

function requireLocalHost(req: Request, res: Response): { userId: string; host: HostRow } | null {
  return requireGitHost(req, res, false);
}

/**
 * Collect all registered workspace and active task_workspace root directories
 * authorized for Git operations on a Host.
 */
export function listAuthorizedGitRootsForHost(userId: string, hostId: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: string | null | undefined) => {
    const trimmed = String(raw ?? "").trim();
    if (!trimmed) return;
    const key = process.platform === "win32" ? trimmed.replace(/\\/g, "/").toLowerCase() : trimmed;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(trimmed);
  };
  for (const ws of listWorkspaces(userId)) {
    if (ws.hostId === hostId) push(ws.cwd);
  }
  for (const tw of listTaskWorkspaces(userId, { hostId, includeArchived: false })) {
    push(tw.projectCwd);
    if (tw.worktreePath) push(tw.worktreePath);
  }
  return out;
}

/**
 * Authorize a local Git cwd strictly inside a verified or registered Workspace
 * or active task_workspace on the selected Host, rejecting sensitive/broad dirs.
 */
export async function resolveAuthorizedGitCwd(
  userId: string,
  host: HostRow,
  rawCwd: string,
): Promise<{ cwd: string; sourceWorkspace: WorkspaceRow | null }> {
  const candidate = String(rawCwd ?? "").trim();
  if (!candidate || candidate.length > 4096 || /[\u0000-\u001f]/.test(candidate)) {
    throw new WorkspaceScopeError("invalid_path", "cwd is required and must be a valid path");
  }

  const hostWorkspaces = listWorkspaces(userId).filter((ws) => ws.hostId === host.id);

  try {
    const matched = verifiedWorkspaceScopeForCwd(userId, host, candidate);
    const verifiedPath = await verifyScopedHostRealPath(host.config, matched.scope, matched.target);
    const sourceWorkspace =
      hostWorkspaces.find((ws) => ws.id === matched.scope.workspaceId) ?? null;
    return { cwd: verifiedPath, sourceWorkspace };
  } catch (error) {
    if (!(error instanceof WorkspaceScopeError) || error.code !== "path_unverified") {
      throw error;
    }
  }

  // Fallback for registered (not yet explicitly verified) local Workspaces and
  // active task_workspaces: still strictly require real directory containment
  // inside a non-sensitive root on this Host.
  const semantics = localHostSemantics(host);
  let normalized: string;
  try {
    normalized = normalizeHostAbsolutePath(candidate, semantics);
  } catch (pathError) {
    if (pathError instanceof HostPathError) {
      throw new WorkspaceScopeError(pathError.code, pathError.message);
    }
    throw pathError;
  }

  const realTarget = canonicalLocalDirectory(normalized, semantics);
  if (!realTarget) {
    throw new WorkspaceScopeError("path_unverified", "cwd directory does not exist on this Host");
  }
  if (isSensitiveOrBroadPath(realTarget, semantics)) {
    throw new WorkspaceScopeError(
      "path_outside_scope",
      "cwd cannot target a filesystem root, home directory, or system directory",
    );
  }

  let matchedWorkspace: WorkspaceRow | null = null;
  let matchedTaskRoot = false;
  let bestRootLength = -1;
  for (const ws of hostWorkspaces) {
    const wsReal = canonicalLocalDirectory(ws.cwd, semantics);
    if (!wsReal || isSensitiveOrBroadPath(wsReal, semantics)) continue;
    if (isHostPathWithinScope(wsReal, realTarget, semantics) && wsReal.length > bestRootLength) {
      matchedWorkspace = ws;
      matchedTaskRoot = false;
      bestRootLength = wsReal.length;
    }
  }
  for (const tw of listTaskWorkspaces(userId, { hostId: host.id, includeArchived: false })) {
    for (const root of [tw.projectCwd, tw.worktreePath]) {
      if (!root) continue;
      const rootReal = canonicalLocalDirectory(root, semantics);
      if (!rootReal || isSensitiveOrBroadPath(rootReal, semantics)) continue;
      if (isHostPathWithinScope(rootReal, realTarget, semantics) && rootReal.length > bestRootLength) {
        matchedWorkspace = null;
        matchedTaskRoot = true;
        bestRootLength = rootReal.length;
      }
    }
  }

  if (!matchedWorkspace && !matchedTaskRoot) {
    throw new WorkspaceScopeError(
      "path_outside_scope",
      "cwd must be inside a registered or verified Workspace on this Host",
    );
  }

  return { cwd: realTarget, sourceWorkspace: matchedWorkspace };
}

async function registerAndVerifyWorktreeWorkspace(
  userId: string,
  host: HostRow,
  worktreePath: string,
  branch: string,
  sourceWorkspace: WorkspaceRow | null,
): Promise<{ workspace: WorkspaceRow; verification: PathMappingRow | null }> {
  let workspace = findWorkspaceByCanonicalPath(userId, host, worktreePath);

  if (!workspace) {
    workspace = insertWorkspaceIfMissing({
      id: crypto.randomUUID(),
      userId,
      projectId: sourceWorkspace?.projectId ?? null,
      hostId: host.id,
      cwd: worktreePath,
      branch,
      kind: "worktree",
      parentWorkspaceId: sourceWorkspace?.id ?? null,
    }).workspace;
  }

  const mappingBefore = getPathMappingForWorkspace(userId, workspace.id);
  const report = await reportHostPath(host.config, workspace.cwd);
  const commit = commitVerifiedPathReport(
    userId,
    host,
    workspace,
    report,
    mappingBefore,
    host.updatedAt,
  );
  if (commit.conflict) {
    return {
      workspace,
      verification: getPathMappingForWorkspace(userId, workspace.id),
    };
  }
  return { workspace: commit.workspace, verification: commit.mapping };
}

gitRouter.get("/:id/git/status", requireUser, async (req: Request, res: Response) => {
  const ctx = requireGitHost(req, res, true);
  if (!ctx) return;
  try {
    if (ctx.host.config.kind === "ssh") {
      const cwd = resolveAuthorizedSshGitCwd(
        String(req.query.cwd ?? ""),
        listAuthorizedGitRootsForHost(ctx.userId, ctx.host.id),
      );
      res.json(await inspectSshGitStatus(ctx.host, cwd));
      return;
    }
    const { cwd } = await resolveAuthorizedGitCwd(ctx.userId, ctx.host, String(req.query.cwd ?? ""));
    const status = await inspectGitStatus(cwd);
    res.json(status);
  } catch (error) {
    sendGitError(res, error);
  }
});

gitRouter.get("/:id/git/diff", requireUser, async (req: Request, res: Response) => {
  const ctx = requireGitHost(req, res, true);
  if (!ctx) return;
  const scopeRaw = String(req.query.scope ?? "unstaged").trim() as GitDiffScope;
  const fileRaw = typeof req.query.file === "string" && req.query.file.trim()
    ? req.query.file.trim()
    : undefined;
  try {
    if (ctx.host.config.kind === "ssh") {
      const cwd = resolveAuthorizedSshGitCwd(
        String(req.query.cwd ?? ""),
        listAuthorizedGitRootsForHost(ctx.userId, ctx.host.id),
      );
      res.json(await inspectSshGitDiff(ctx.host, cwd, scopeRaw, fileRaw));
      return;
    }
    const { cwd } = await resolveAuthorizedGitCwd(ctx.userId, ctx.host, String(req.query.cwd ?? ""));
    const diff = await inspectGitDiff(cwd, scopeRaw, fileRaw);
    res.json(diff);
  } catch (error) {
    sendGitError(res, error);
  }
});

gitRouter.post("/:id/git/commit-message", requireUser, async (req: Request, res: Response) => {
  const ctx = requireLocalHost(req, res);
  if (!ctx) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const { cwd } = await resolveAuthorizedGitCwd(ctx.userId, ctx.host, String(body.cwd ?? ""));
    const suggestion = await suggestCommitMessage(cwd);
    res.json(suggestion);
  } catch (error) {
    sendGitError(res, error);
  }
});

gitRouter.post("/:id/git/commit", requireUser, async (req: Request, res: Response) => {
  const ctx = requireLocalHost(req, res);
  if (!ctx) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const { cwd } = await resolveAuthorizedGitCwd(ctx.userId, ctx.host, String(body.cwd ?? ""));
    const result = await commitGitChanges(cwd, {
      message: typeof body.message === "string" ? body.message : "",
      stageAll: body.stageAll === true,
    });
    res.json(result);
  } catch (error) {
    sendGitError(res, error);
  }
});

gitRouter.post("/:id/git/push", requireUser, async (req: Request, res: Response) => {
  const ctx = requireLocalHost(req, res);
  if (!ctx) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const { cwd } = await resolveAuthorizedGitCwd(ctx.userId, ctx.host, String(body.cwd ?? ""));
    const result = await pushGitChanges(cwd);
    res.json(result);
  } catch (error) {
    sendGitError(res, error);
  }
});

gitRouter.post("/:id/git/worktree", requireUser, async (req: Request, res: Response) => {
  const ctx = requireGitHost(req, res, true);
  if (!ctx) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const settings = getUserGitWorktreeSettings(ctx.userId);
    const requestedBranch = typeof body.branchName === "string" && body.branchName.trim()
      ? body.branchName.trim()
      : settings.branchPrefix
        ? `${settings.branchPrefix}wt-${crypto.randomBytes(4).toString("hex")}`
        : undefined;
    const requestedBase = typeof body.baseBranch === "string" && body.baseBranch.trim()
      ? body.baseBranch.trim()
      : settings.defaultBaseBranch || undefined;

    if (ctx.host.config.kind === "ssh") {
      const hostWorkspaces = listWorkspaces(ctx.userId);
      const sshCwd = resolveAuthorizedSshGitCwd(
        String(body.cwd ?? ""),
        listAuthorizedGitRootsForHost(ctx.userId, ctx.host.id),
      );
      const sourceWorkspace = hostWorkspaces.find((w) => w.hostId === ctx.host.id && w.cwd === sshCwd) ?? null;
      const created = await createSshSessionWorktree(ctx.host, sshCwd, {
        branchName: requestedBranch,
        baseBranch: requestedBase,
      });
      let workspace: WorkspaceRow | undefined =
        findWorkspaceByCanonicalPath(ctx.userId, ctx.host, created.worktreePath) ??
        hostWorkspaces.find(
          (w) =>
            w.hostId === ctx.host.id &&
            sameCanonicalWorkspacePath(w.cwd, created.worktreePath, ctx.host.config),
        );
      if (!workspace) {
        workspace = insertWorkspaceIfMissing({
          id: crypto.randomUUID(),
          userId: ctx.userId,
          projectId: sourceWorkspace?.projectId ?? null,
          hostId: ctx.host.id,
          cwd: created.worktreePath,
          branch: created.branch,
          kind: "worktree",
          parentWorkspaceId: sourceWorkspace?.id ?? null,
        }).workspace;
      }
      const hookResult = settings.postCreateHook
        ? await runPostCreateHook(ctx.host, created.worktreePath, settings.postCreateHook)
        : undefined;
      res.status(201).json({
        ...created,
        workspace: publicWorkspaceWithMapping(
          workspace,
          getPathMappingForWorkspace(ctx.userId, workspace.id),
        ),
        ...(hookResult ? { hookResult } : {}),
      });
      return;
    }

    const { cwd, sourceWorkspace } = await resolveAuthorizedGitCwd(
      ctx.userId,
      ctx.host,
      String(body.cwd ?? ""),
    );
    const created = await createSessionWorktree(cwd, {
      branchName: requestedBranch,
      baseBranch: requestedBase,
      worktreeRootDir: settings.worktreeBaseDir || undefined,
    });
    const registered = await registerAndVerifyWorktreeWorkspace(
      ctx.userId,
      ctx.host,
      created.worktreePath,
      created.branch,
      sourceWorkspace,
    );
    const hookResult = settings.postCreateHook
      ? await runPostCreateHook(ctx.host, created.worktreePath, settings.postCreateHook)
      : undefined;
    res.status(201).json({
      ...created,
      workspace: publicWorkspaceWithMapping(
        registered.workspace,
        registered.verification,
      ),
      ...(hookResult ? { hookResult } : {}),
    });
  } catch (error) {
    sendGitError(res, error);
  }
});
