import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { getHost, listWorkspaces } from "../db.js";
import { GitInspectorError } from "../git/inspector.js";
import {
  getUserGitWorktreeSettings,
  listGitWorktrees,
  pruneGitWorktrees,
  removeGitWorktree,
  resolveAuthorizedSshGitCwd,
  setUserGitWorktreeSettings,
} from "../git/worktrees.js";
import { disabledHostPayload, isHostDisabled } from "../hostDisabled.js";
import { HostPathError } from "../hostPath.js";
import { HostPathReportError } from "../hostPathReport.js";
import { WorkspaceScopeError } from "../hostPathScope.js";
import { resolveAuthorizedGitCwd } from "./git.js";
import { assertWorktreeUnbound, withTaskWorkspaceFence } from "../taskWorkspaceWorktrees.js";

export const gitWorktreeSettingsRouter = express.Router();
gitWorktreeSettingsRouter.use(requireUser);

export const gitWorktreesRouter = express.Router();
gitWorktreesRouter.use(requireUser);

function userIdOf(req: Request): string {
  return (req as AuthenticatedRequest).user!.id;
}

function sendError(res: Response, error: unknown): void {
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
    error: error instanceof Error ? error.message : "git worktree operation failed",
    code: "git_worktree_failed",
  });
}

async function resolveHostAndGitCwd(req: Request, res: Response, rawCwd: unknown) {
  const userId = userIdOf(req);
  const host = getHost(userId, String(req.params.id ?? ""));
  if (!host) {
    res.status(404).json({ error: "host not found", code: "not_found" });
    return null;
  }
  if (isHostDisabled(host.config)) {
    res.status(409).json(disabledHostPayload());
    return null;
  }
  const candidate = String(rawCwd ?? "").trim();
  if (host.config.kind === "local") {
    const resolved = await resolveAuthorizedGitCwd(userId, host, candidate);
    return { userId, host, cwd: resolved.cwd };
  }
  if (host.config.kind === "ssh") {
    const hostWorkspaces = listWorkspaces(userId)
      .filter((ws) => ws.hostId === host.id)
      .map((ws) => ws.cwd);
    const cwd = resolveAuthorizedSshGitCwd(candidate, hostWorkspaces);
    return { userId, host, cwd };
  }
  res.status(409).json({
    error: "Git worktrees require a local or SSH Host",
    code: "platform_unsupported",
  });
  return null;
}

gitWorktreeSettingsRouter.get("/git-worktrees", (req, res) => {
  res.json({ settings: getUserGitWorktreeSettings(userIdOf(req)) });
});

gitWorktreeSettingsRouter.put("/git-worktrees", (req, res) => {
  try {
    const settings = setUserGitWorktreeSettings(userIdOf(req), req.body);
    res.json({ settings });
  } catch (error) {
    sendError(res, error);
  }
});

gitWorktreesRouter.get("/:id/git/worktrees", async (req, res) => {
  try {
    const ctx = await resolveHostAndGitCwd(req, res, req.query.cwd);
    if (!ctx) return;
    const result = await listGitWorktrees(ctx.host, ctx.cwd);
    res.json(result);
  } catch (error) {
    sendError(res, error);
  }
});

gitWorktreesRouter.post("/:id/git/worktrees/remove", async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const ctx = await resolveHostAndGitCwd(req, res, body.cwd);
    if (!ctx) return;
    const result = await withTaskWorkspaceFence(async () => {
      if (ctx.host.config.kind === "local") assertWorktreeUnbound(String(body.worktreePath ?? ""));
      return removeGitWorktree(ctx.host, ctx.cwd, String(body.worktreePath ?? ""), {
        force: body.force === true,
      });
    });
    res.json(result);
  } catch (error) {
    sendError(res, error);
  }
});

gitWorktreesRouter.post("/:id/git/worktrees/prune", async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const ctx = await resolveHostAndGitCwd(req, res, body.cwd);
    if (!ctx) return;
    const result = await pruneGitWorktrees(ctx.host, ctx.cwd);
    res.json(result);
  } catch (error) {
    sendError(res, error);
  }
});
