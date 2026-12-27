import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import type { ProviderId } from "../contracts.js";
import {
  getHost,
  getPathMappingForWorkspace,
  listHosts,
  listWorkspaces,
  type HostRow,
} from "../db.js";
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
const REMOTE_SYNC_AWAIT_TIMEOUT_MS = 4_000;
const lastPaseoSyncByHost = new Map<string, number>();
const inFlightRemoteSyncByHost = new Map<string, Promise<void>>();

export function resetTaskWorkspacePaseoSyncCache(): void {
  lastPaseoSyncByHost.clear();
  inFlightRemoteSyncByHost.clear();
}

const userIdOf = (req: Request): string => (req as AuthenticatedRequest).user!.id;

async function raceWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function syncRemoteHostPaseoInBackground(
  userId: string,
  host: HostRow,
  allowedProjectCwds: string[] | undefined,
  cacheKey: string,
): Promise<void> {
  const existing = inFlightRemoteSyncByHost.get(cacheKey);
  if (existing) return existing;

  const task = (async () => {
    try {
      const snapshot = await fetchRemotePaseoSnapshot(host.config);
      lastPaseoSyncByHost.set(cacheKey, Date.now());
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
      /* read-only remote Paseo sync must never break workspace listing; do not stamp cooldown on failure */
    } finally {
      inFlightRemoteSyncByHost.delete(cacheKey);
    }
  })();

  inFlightRemoteSyncByHost.set(cacheKey, task);
  return task;
}

function collectAllowedProjectCwdsByHost(
  userId: string,
  existingTaskWorkspaces: ReturnType<typeof listTaskWorkspaces>,
): { cwdsByHost: Map<string, string[]>; managedCountByHost: Map<string, number> } {
  const cwdsByHost = new Map<string, Set<string>>();
  const managedCountByHost = new Map<string, number>();
  const addCwd = (hostId: string, raw: string | null | undefined) => {
    const clean = typeof raw === "string" ? raw.trim() : "";
    if (!clean) return;
    const set = cwdsByHost.get(hostId) ?? new Set<string>();
    set.add(clean);
    cwdsByHost.set(hostId, set);
  };

  for (const ws of listWorkspaces(userId)) {
    managedCountByHost.set(ws.hostId, (managedCountByHost.get(ws.hostId) ?? 0) + 1);
    addCwd(ws.hostId, ws.cwd);
    const mapping = getPathMappingForWorkspace(userId, ws.id);
    addCwd(ws.hostId, mapping?.hostRoot);
  }
  for (const tw of existingTaskWorkspaces) {
    addCwd(tw.hostId, tw.projectCwd);
    addCwd(tw.hostId, tw.worktreePath);
  }

  const normalized = new Map<string, string[]>();
  for (const [hostId, set] of cwdsByHost) normalized.set(hostId, [...set]);
  return { cwdsByHost: normalized, managedCountByHost };
}

function maybeAutoSyncPaseo(
  userId: string,
  hostId: string | undefined,
  options: { awaitRemote: boolean; existingTaskWorkspaces: ReturnType<typeof listTaskWorkspaces> },
): Promise<void>[] {
  const now = Date.now();
  const hosts = hostId
    ? ([getHost(userId, hostId)].filter(Boolean) as HostRow[])
    : listHosts(userId);
  const { cwdsByHost, managedCountByHost } = collectAllowedProjectCwdsByHost(
    userId,
    options.existingTaskWorkspaces,
  );
  const rowCountByHost = new Map<string, number>();
  for (const tw of options.existingTaskWorkspaces) {
    rowCountByHost.set(tw.hostId, (rowCountByHost.get(tw.hostId) ?? 0) + 1);
  }
  const awaited: Promise<void>[] = [];

  for (const host of hosts) {
    if (isHostDisabled(host.config)) continue;
    if (host.config.kind !== "local" && host.config.kind !== "ssh") continue;
    const managedCount = managedCountByHost.get(host.id) ?? 0;
    const collectedCwds = cwdsByHost.get(host.id) ?? [];
    // If a host has 0 managed workspaces yet, allow Paseo discovery rather than silently skipping.
    const allowedProjectCwds =
      managedCount === 0 || collectedCwds.length === 0 ? undefined : collectedCwds;

    const cacheKey = `${userId}:${host.id}`;
    const hostRowCount = rowCountByHost.get(host.id) ?? 0;
    const cooldown =
      host.config.kind === "ssh" ? SSH_PASEO_SYNC_COOLDOWN_MS : PASEO_SYNC_COOLDOWN_MS;
    const inFlight = host.config.kind === "ssh" ? inFlightRemoteSyncByHost.get(cacheKey) : undefined;
    if (inFlight) {
      if (options.awaitRemote || hostRowCount === 0) awaited.push(inFlight);
      continue;
    }
    const cooldownActive = now - (lastPaseoSyncByHost.get(cacheKey) ?? 0) < cooldown;
    if (cooldownActive && !(host.config.kind === "ssh" && options.awaitRemote)) continue;

    if (host.config.kind === "local") {
      try {
        syncLocalPaseoTaskWorkspaces(userId, host, { allowedProjectCwds });
        lastPaseoSyncByHost.set(cacheKey, now);
      } catch {
        /* read-only Paseo sync must never break workspace listing */
      }
      continue;
    }

    const promise = syncRemoteHostPaseoInBackground(userId, host, allowedProjectCwds, cacheKey);
    if (options.awaitRemote || hostRowCount === 0) awaited.push(promise);
  }

  return awaited;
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
  const userId = userIdOf(req);
  const hostId =
    typeof req.query.hostId === "string" && req.query.hostId.trim()
      ? req.query.hostId.trim()
      : undefined;
  const includeArchived =
    req.query.includeArchived === "1" || req.query.includeArchived === "true";
  const syncPaseo = req.query.syncPaseo !== "0" && req.query.syncPaseo !== "false";
  const awaitRemote = req.query.awaitRemote === "1" || req.query.awaitRemote === "true";

  const awaited = await withTaskWorkspaceFence(() => {
    ensureTaskWorkspacesSchema();
    if (!syncPaseo) return [] as Promise<void>[];
    const existingTaskWorkspaces = listTaskWorkspaces(userId, { hostId, includeArchived: true });
    return maybeAutoSyncPaseo(userId, hostId, { awaitRemote, existingTaskWorkspaces });
  });

  if (awaited.length > 0) {
    await raceWithTimeout(Promise.allSettled(awaited), REMOTE_SYNC_AWAIT_TIMEOUT_MS);
  }

  const taskWorkspaces = await withTaskWorkspaceFence(() => {
    ensureTaskWorkspacesSchema();
    return listTaskWorkspaces(userId, { hostId, includeArchived });
  });
  res.json({ taskWorkspaces });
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
