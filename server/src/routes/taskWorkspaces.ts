import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import type { ProviderId } from "../contracts.js";
import { getHost, listHosts, type HostRow } from "../db.js";
import {
  bindTaskWorkspaceSession,
  createTaskWorkspace,
  deleteTaskWorkspace,
  ensureTaskWorkspacesSchema,
  getTaskWorkspace,
  listTaskWorkspaces,
  normalizeTaskWorkspaceTags,
  unbindTaskWorkspaceSession,
  updateTaskWorkspace,
} from "../db/taskWorkspaces.js";
import { disabledHostPayload, isHostDisabled } from "../hostDisabled.js";
import { syncLocalPaseoTaskWorkspaces } from "../sessions/paseoTaskWorkspaceSync.js";
import {
  isAbsoluteHostPath,
  launchLocalOpenFolder,
  OpenFolderValidationError,
  setOpenFolderLauncherForTest,
  validateLocalOpenFolderTarget,
  type OpenFolderLauncher,
} from "./openFolderHelper.js";

export {
  OpenFolderValidationError,
  setOpenFolderLauncherForTest,
  validateLocalOpenFolderTarget,
  type OpenFolderLauncher,
};

export const taskWorkspacesRouter = express.Router();

const PASEO_SYNC_COOLDOWN_MS = 15_000;
const lastPaseoSyncByHost = new Map<string, number>();

export function resetTaskWorkspacePaseoSyncCache(): void {
  lastPaseoSyncByHost.clear();
}

const userIdOf = (req: Request): string => (req as AuthenticatedRequest).user!.id;

function maybeAutoSyncLocalPaseo(userId: string, hostId?: string): void {
  const now = Date.now();
  const hosts = hostId
    ? ([getHost(userId, hostId)].filter(Boolean) as HostRow[])
    : listHosts(userId);
  for (const host of hosts) {
    if (host.config.kind !== "local" || isHostDisabled(host.config)) continue;
    const cacheKey = `${userId}:${host.id}`;
    if (now - (lastPaseoSyncByHost.get(cacheKey) ?? 0) < PASEO_SYNC_COOLDOWN_MS) continue;
    lastPaseoSyncByHost.set(cacheKey, now);
    try {
      syncLocalPaseoTaskWorkspaces(userId, host);
    } catch {
      /* read-only Paseo sync must never break workspace listing */
    }
  }
}

function sendOpenFolder(res: Response, host: HostRow, targetDir: string): void {
  try {
    const resolved = validateLocalOpenFolderTarget(host, targetDir);
    launchLocalOpenFolder(resolved);
    res.json({ ok: true, path: resolved });
  } catch (error) {
    if (error instanceof OpenFolderValidationError) {
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    }
    res.status(500).json({ error: (error as Error).message, code: "internal_error" });
  }
}

taskWorkspacesRouter.get("/", requireUser, (req: Request, res: Response) => {
  ensureTaskWorkspacesSchema();
  const userId = userIdOf(req);
  const hostId =
    typeof req.query.hostId === "string" && req.query.hostId.trim()
      ? req.query.hostId.trim()
      : undefined;
  const includeArchived =
    req.query.includeArchived === "1" || req.query.includeArchived === "true";
  const syncPaseo = req.query.syncPaseo !== "0" && req.query.syncPaseo !== "false";

  if (syncPaseo) maybeAutoSyncLocalPaseo(userId, hostId);
  res.json({ taskWorkspaces: listTaskWorkspaces(userId, { hostId, includeArchived }) });
});

taskWorkspacesRouter.post("/", requireUser, (req: Request, res: Response) => {
  ensureTaskWorkspacesSchema();
  const userId = userIdOf(req);
  const body = (req.body ?? {}) as Record<string, unknown>;
  const hostId = typeof body.hostId === "string" ? body.hostId.trim() : "";
  const projectCwd = typeof body.projectCwd === "string" ? body.projectCwd.trim() : "";
  const title = typeof body.title === "string" ? body.title.trim() : "";

  if (!hostId || !projectCwd || !title) {
    res.status(400).json({
      error: "hostId, projectCwd, and title are required",
      code: "validation_failed",
    });
    return;
  }
  if (/[\u0000-\u001f\u007f]/.test(projectCwd) || !isAbsoluteHostPath(projectCwd)) {
    res.status(400).json({ error: "projectCwd must be an absolute path", code: "invalid_path" });
    return;
  }
  const host = getHost(userId, hostId);
  if (!host) {
    res.status(404).json({ error: "host not found", code: "not_found" });
    return;
  }
  if (isHostDisabled(host.config)) {
    res.status(409).json(disabledHostPayload());
    return;
  }

  const initialSessions = Array.isArray(body.initialSessions)
    ? body.initialSessions
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
        .map((item) => ({
          hostId: typeof item.hostId === "string" ? item.hostId.trim() : hostId,
          sessionId: typeof item.sessionId === "string" ? item.sessionId.trim() : "",
          provider: (typeof item.provider === "string" ? item.provider : "codex") as ProviderId,
        }))
        .filter((item) => item.sessionId.length > 0)
    : undefined;

  const taskWorkspace = createTaskWorkspace({
    userId,
    hostId,
    projectCwd,
    title,
    branchName: typeof body.branchName === "string" ? body.branchName : null,
    worktreePath: typeof body.worktreePath === "string" ? body.worktreePath : null,
    tags: normalizeTaskWorkspaceTags(body.tags),
    pinned: body.pinned === true,
    initialSessions,
  });
  res.status(201).json({ taskWorkspace });
});

taskWorkspacesRouter.post("/open-folder", requireUser, (req: Request, res: Response) => {
  const userId = userIdOf(req);
  const body = (req.body ?? {}) as Record<string, unknown>;
  const hostId = typeof body.hostId === "string" ? body.hostId.trim() : "";
  const cwd = typeof body.cwd === "string" ? body.cwd.trim() : "";
  if (!hostId || !cwd) {
    res.status(400).json({ error: "hostId and cwd are required", code: "validation_failed" });
    return;
  }
  const host = getHost(userId, hostId);
  if (!host) {
    res.status(404).json({ error: "host not found", code: "not_found" });
    return;
  }
  sendOpenFolder(res, host, cwd);
});

taskWorkspacesRouter.patch("/:id", requireUser, (req: Request, res: Response) => {
  ensureTaskWorkspacesSchema();
  const body = (req.body ?? {}) as Record<string, unknown>;
  const updated = updateTaskWorkspace(userIdOf(req), String(req.params.id), {
    title: typeof body.title === "string" ? body.title : undefined,
    branchName:
      body.branchName === null || typeof body.branchName === "string" ? body.branchName : undefined,
    worktreePath:
      body.worktreePath === null || typeof body.worktreePath === "string"
        ? body.worktreePath
        : undefined,
    tags: Array.isArray(body.tags) ? normalizeTaskWorkspaceTags(body.tags) : undefined,
    archived: typeof body.archived === "boolean" ? body.archived : undefined,
    pinned: typeof body.pinned === "boolean" ? body.pinned : undefined,
  });
  if (!updated) {
    res.status(404).json({ error: "task workspace not found", code: "not_found" });
    return;
  }
  res.json({ taskWorkspace: updated });
});

taskWorkspacesRouter.delete("/:id", requireUser, (req: Request, res: Response) => {
  ensureTaskWorkspacesSchema();
  if (!deleteTaskWorkspace(userIdOf(req), String(req.params.id))) {
    res.status(404).json({ error: "task workspace not found", code: "not_found" });
    return;
  }
  res.json({ ok: true });
});

taskWorkspacesRouter.post("/:id/sessions", requireUser, (req: Request, res: Response) => {
  ensureTaskWorkspacesSchema();
  const userId = userIdOf(req);
  const id = String(req.params.id);
  const body = (req.body ?? {}) as Record<string, unknown>;
  const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
  if (!sessionId) {
    res.status(400).json({ error: "sessionId is required", code: "validation_failed" });
    return;
  }
  const existing = getTaskWorkspace(userId, id);
  if (!existing) {
    res.status(404).json({ error: "task workspace not found", code: "not_found" });
    return;
  }
  const hostId =
    typeof body.hostId === "string" && body.hostId.trim() ? body.hostId.trim() : existing.hostId;
  const updated =
    body.action === "unbind"
      ? unbindTaskWorkspaceSession(userId, id, hostId, sessionId)
      : bindTaskWorkspaceSession(userId, id, {
          hostId,
          sessionId,
          provider: (typeof body.provider === "string" ? body.provider : "codex") as ProviderId,
          sortOrder: typeof body.sortOrder === "number" ? body.sortOrder : undefined,
        });
  res.json({ taskWorkspace: updated });
});

taskWorkspacesRouter.post("/:id/open-folder", requireUser, (req: Request, res: Response) => {
  ensureTaskWorkspacesSchema();
  const userId = userIdOf(req);
  const ws = getTaskWorkspace(userId, String(req.params.id));
  if (!ws) {
    res.status(404).json({ error: "task workspace not found", code: "not_found" });
    return;
  }
  const host = getHost(userId, ws.hostId);
  if (!host) {
    res.status(404).json({ error: "host not found", code: "not_found" });
    return;
  }
  sendOpenFolder(res, host, ws.worktreePath || ws.projectCwd);
});
