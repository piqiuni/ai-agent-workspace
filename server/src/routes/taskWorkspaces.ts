import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import type { ProviderId } from "../contracts.js";
import { getHost, listHosts, listWorkspaces, type HostRow } from "../db.js";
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
import {
  syncLocalPaseoTaskWorkspaces,
  syncPaseoTaskWorkspacesFromSnapshot,
} from "../sessions/paseoTaskWorkspaceSync.js";
import { fetchRemotePaseoSnapshot } from "../sessions/remotePaseoSessions.js";
import { GitInspectorError } from "../git/inspector.js";
import { assertInitialTaskWorktreeClean, changeTaskWorktree, taskWorkspaceGitContext, validateTaskWorktree, withTaskWorkspaceFence } from "../taskWorkspaceWorktrees.js";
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
const SSH_PASEO_SYNC_COOLDOWN_MS = 45_000;
const lastPaseoSyncByHost = new Map<string, number>();
const inFlightRemoteSyncByHost = new Set<string>();

export function resetTaskWorkspacePaseoSyncCache(): void {
  lastPaseoSyncByHost.clear();
  inFlightRemoteSyncByHost.clear();
}

const userIdOf = (req: Request): string => (req as AuthenticatedRequest).user!.id;

async function syncRemoteHostPaseoInBackground(
  userId: string,
  host: HostRow,
  allowedProjectCwds: string[],
  cacheKey: string,
): Promise<void> {
  if (inFlightRemoteSyncByHost.has(cacheKey)) return;
  inFlightRemoteSyncByHost.add(cacheKey);
  try {
    const snapshot = await fetchRemotePaseoSnapshot(host.config);
    if (snapshot.workspaces.length === 0 && snapshot.agents.length === 0) return;
    await withTaskWorkspaceFence(() => {
      syncPaseoTaskWorkspacesFromSnapshot(
        userId,
        host,
        { workspaces: snapshot.workspaces, agents: snapshot.agents },
        { allowedProjectCwds, verifyExistsOnDisk: false },
      );
    });
  } catch {
    /* read-only remote Paseo sync must never break workspace listing */
  } finally {
    inFlightRemoteSyncByHost.delete(cacheKey);
  }
}

function maybeAutoSyncPaseo(userId: string, hostId?: string): void {
  const now = Date.now();
  const hosts = hostId
    ? ([getHost(userId, hostId)].filter(Boolean) as HostRow[])
    : listHosts(userId);
  const managedWorkspaces = listWorkspaces(userId);
  const cwdsByHost = new Map<string, string[]>();
  for (const ws of managedWorkspaces) {
    const list = cwdsByHost.get(ws.hostId) ?? [];
    list.push(ws.cwd);
    cwdsByHost.set(ws.hostId, list);
  }

  for (const host of hosts) {
    if (isHostDisabled(host.config)) continue;
    if (host.config.kind !== "local" && host.config.kind !== "ssh") continue;
    const allowedProjectCwds = cwdsByHost.get(host.id) ?? [];
    // Never silently import brand-new unmanaged folders during auto-sync (Item 19).
    if (allowedProjectCwds.length === 0) continue;

    const cacheKey = `${userId}:${host.id}`;
    const cooldown =
      host.config.kind === "ssh" ? SSH_PASEO_SYNC_COOLDOWN_MS : PASEO_SYNC_COOLDOWN_MS;
    if (now - (lastPaseoSyncByHost.get(cacheKey) ?? 0) < cooldown) continue;
    lastPaseoSyncByHost.set(cacheKey, now);

    if (host.config.kind === "local") {
      try {
        syncLocalPaseoTaskWorkspaces(userId, host, { allowedProjectCwds });
      } catch {
        /* read-only Paseo sync must never break workspace listing */
      }
      continue;
    }

    void syncRemoteHostPaseoInBackground(userId, host, allowedProjectCwds, cacheKey);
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

taskWorkspacesRouter.get("/", requireUser, async (req: Request, res: Response) => {
  await withTaskWorkspaceFence(() => {
  ensureTaskWorkspacesSchema();
  const userId = userIdOf(req);
  const hostId =
    typeof req.query.hostId === "string" && req.query.hostId.trim()
      ? req.query.hostId.trim()
      : undefined;
  const includeArchived =
    req.query.includeArchived === "1" || req.query.includeArchived === "true";
  const syncPaseo = req.query.syncPaseo !== "0" && req.query.syncPaseo !== "false";

  if (syncPaseo) maybeAutoSyncPaseo(userId, hostId);
  res.json({ taskWorkspaces: listTaskWorkspaces(userId, { hostId, includeArchived }) });
  });
});

taskWorkspacesRouter.post("/", requireUser, async (req: Request, res: Response) => {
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
  if (initialSessions?.some(session => session.hostId !== hostId)) {
    res.status(409).json({ code: "host_mismatch", error: "Initial sessions must use the workspace Host" });
    return;
  }

  try {
  const taskWorkspace = await withTaskWorkspaceFence(async () => {
  const target = typeof body.worktreePath === "string" ? body.worktreePath.trim() : "";
  const binding = target ? await validateTaskWorktree(userId, hostId, projectCwd, target) : null;
  if (binding) {
    if (initialSessions?.length) throw new GitInspectorError(409, "workspace_busy", "Attach native sessions after creating the isolated workspace");
    await assertInitialTaskWorktreeClean(binding.entry.path);
  }
  return createTaskWorkspace({
    userId,
    hostId,
    projectCwd,
    title,
    branchName: binding?.entry.branch ?? null,
    worktreePath: binding?.entry.path ?? null,
    tags: normalizeTaskWorkspaceTags(body.tags),
    pinned: body.pinned === true,
    initialSessions,
  });
  });
  res.status(201).json({ taskWorkspace });
  } catch (error) { sendWorktreeError(res, error); }
});

function sendWorktreeError(res: Response, error: unknown): void {
  const status = error instanceof GitInspectorError ? error.status : 409;
  const code = error instanceof GitInspectorError ? error.code : "worktree_unavailable";
  res.status(status).json({ code, error: error instanceof Error ? error.message : "Worktree unavailable" });
}

taskWorkspacesRouter.get("/:id/worktree", requireUser, async (req, res) => {
  const workspace = getTaskWorkspace(userIdOf(req), String(req.params.id));
  if (!workspace) { res.status(404).json({ code: "not_found" }); return; }
  res.json({ gitContext: await taskWorkspaceGitContext(workspace) });
});

taskWorkspacesRouter.post("/:id/worktree", requireUser, async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (body.action !== "bind" && body.action !== "cleanup" && body.action !== "unbind") {
    res.status(400).json({ code: "invalid_action" }); return;
  }
  try {
    const taskWorkspace = await changeTaskWorktree(userIdOf(req), String(req.params.id), {
      action: body.action,
      worktreePath: typeof body.worktreePath === "string" ? body.worktreePath : undefined,
      expectedPath: typeof body.expectedPath === "string" ? body.expectedPath : null,
      confirmed: body.confirmed === true,
    });
    res.json({ taskWorkspace });
  } catch (error) { sendWorktreeError(res, error); }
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
  if ("branchName" in body || "worktreePath" in body) {
    res.status(409).json({ code: "guarded_binding_required", error: "Use the confirmed worktree binding endpoint" });
    return;
  }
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

taskWorkspacesRouter.delete("/:id", requireUser, async (req: Request, res: Response) => {
  await withTaskWorkspaceFence(() => {
  ensureTaskWorkspacesSchema();
  if (getTaskWorkspace(userIdOf(req), String(req.params.id))?.worktreePath) {
    res.status(409).json({ code: "worktree_bound", error: "Clean up the bound worktree before deleting this workspace" });
    return;
  }
  if (!deleteTaskWorkspace(userIdOf(req), String(req.params.id))) {
    res.status(404).json({ error: "task workspace not found", code: "not_found" });
    return;
  }
  res.json({ ok: true });
  });
});

taskWorkspacesRouter.post("/:id/sessions", requireUser, async (req: Request, res: Response) => {
  await withTaskWorkspaceFence(() => {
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
  if (hostId !== existing.hostId || !getHost(userId, hostId)) {
    res.status(409).json({ code: "host_mismatch", error: "Session must belong to the workspace Host" });
    return;
  }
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
