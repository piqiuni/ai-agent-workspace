import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { getHost } from "../db.js";
import { GitInspectorError } from "../git/inspector.js";
import {
  getUserGitWorktreeSettings,
  listGitWorktrees,
  pruneGitWorktrees,
  removeGitWorktree,
  resolveAuthorizedSshGitCwd,
  setUserGitWorktreeSettings,
  type GitWorktreeEntry,
} from "../git/worktrees.js";
import { disabledHostPayload, isHostDisabled } from "../hostDisabled.js";
import { HostPathError } from "../hostPath.js";
import { HostPathReportError } from "../hostPathReport.js";
import { WorkspaceScopeError } from "../hostPathScope.js";
import { listAuthorizedGitRootsForHost, resolveAuthorizedGitCwd } from "./git.js";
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
    const authorizedRoots = listAuthorizedGitRootsForHost(userId, host.id);
    const cwd = resolveAuthorizedSshGitCwd(candidate, authorizedRoots);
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
    const rawCwd = String(req.query.cwd ?? "").trim();
    if (rawCwd) {
      const ctx = await resolveHostAndGitCwd(req, res, rawCwd);
      if (!ctx) return;
      const result = await listGitWorktrees(ctx.host, ctx.cwd);
      res.json(result);
      return;
    }

    const userId = userIdOf(req);
    const host = getHost(userId, String(req.params.id ?? ""));
    if (!host) {
      res.status(404).json({ error: "host not found", code: "not_found" });
      return;
    }
    if (isHostDisabled(host.config)) {
      res.status(409).json(disabledHostPayload());
      return;
    }
    if (host.config.kind !== "local" && host.config.kind !== "ssh") {
      res.status(409).json({
        error: "Git worktrees require a local or SSH Host",
        code: "platform_unsupported",
      });
      return;
    }

    const candidateRoots = listAuthorizedGitRootsForHost(userId, host.id);
    const repos: Array<{ repoRoot: string; worktrees: GitWorktreeEntry[]; error?: string }> = [];
    const seenRoots = new Set<string>();
    const allWorktrees: GitWorktreeEntry[] = [];
    const seenWorktreePaths = new Set<string>();
    const norm = (p: string) =>
      host.config.kind === "local" && process.platform === "win32"
        ? p.replace(/\\/g, "/").toLowerCase()
        : p.replace(/\/+$/, "");

    for (const root of candidateRoots) {
      let authorizedCwd: string;
      try {
        if (host.config.kind === "local") {
          authorizedCwd = (await resolveAuthorizedGitCwd(userId, host, root)).cwd;
        } else {
          authorizedCwd = resolveAuthorizedSshGitCwd(root, candidateRoots);
        }
      } catch {
        continue;
      }
      try {
        const result = await listGitWorktrees(host, authorizedCwd);
        if (!result.repoRoot) continue;
        const repoKey = norm(result.repoRoot);
        if (seenRoots.has(repoKey)) continue;
        seenRoots.add(repoKey);
        repos.push({ repoRoot: result.repoRoot, worktrees: result.worktrees });
        for (const wt of result.worktrees) {
          const wtKey = norm(wt.path);
          if (seenWorktreePaths.has(wtKey)) continue;
          seenWorktreePaths.add(wtKey);
          allWorktrees.push(wt);
        }
      } catch (error) {
        repos.push({
          repoRoot: authorizedCwd,
          worktrees: [],
          error: error instanceof Error ? error.message : "git worktree scan failed",
        });
      }
    }

    res.json({
      repoRoot: repos[0]?.repoRoot ?? null,
      worktrees: allWorktrees,
      repos,
    });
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
