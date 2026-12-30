import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { getHost, getWorkspace } from "../db.js";
import { disabledHostPayload, isHostDisabled } from "../hostDisabled.js";
import {
  HostFilesError,
  listHostDirectoryEntries,
  searchHostFilesByCwd,
  type WorkspaceEntryKindFilter,
} from "../hostFiles.js";
import { pathWithinVerifiedScope, WorkspaceScopeError } from "../hostPathScope.js";
import { connectionFor } from "../hub.js";
import { searchFiles } from "../sessions.js";
import { createSwrReadCache } from "../readCache.js";
import { ensureVerifiedWorkspaceScope, noteHostReachable } from "../workspaceAutoVerify.js";

export const hostFilesRouter = express.Router();
const hostFilesReadCache = createSwrReadCache<unknown>({
  id: "hostFiles",
  maxEntries: 96,
  freshTtlMs: 5_000,
  staleTtlMs: 15_000,
});

hostFilesRouter.get("/:id/files", requireUser, async (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const host = getHost(user.id, String(req.params.id));
  if (!host) {
    res.status(404).json({ error: "host not found", code: "not_found" });
    return;
  }
  if (isHostDisabled(host.config)) {
    res.status(409).json(disabledHostPayload());
    return;
  }
  const requestedPath = typeof req.query.path === "string" ? req.query.path : undefined;
  const query = typeof req.query.q === "string" ? req.query.q : undefined;
  const rawLimit = Number(req.query.limit ?? 200);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 200;

  try {
    res.setHeader("Cache-Control", "no-store");
    const bypass = req.query.fresh === "1" || req.query.fresh === "true";
    const key = `${user.id}:dir:${host.id}:${requestedPath ?? ""}:${query ?? ""}:${limit}`;
    const listing = await hostFilesReadCache.read(
      key,
      () => listHostDirectoryEntries(host.config, requestedPath, { query, limit }),
      { bypass },
    );
    if (host.config.kind === "ssh") {
      noteHostReachable(user.id, host.id);
    }
    res.json(listing);
  } catch (error) {
    if (error instanceof HostFilesError) {
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    }
    res.status(502).json({ error: (error as Error).message || "failed to list files", code: "upstream_failed" });
  }
});

hostFilesRouter.get("/:id/workspace-entries", requireUser, async (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const host = getHost(user.id, String(req.params.id));
  if (!host) {
    res.status(404).json({ error: "host not found", code: "not_found" });
    return;
  }
  if (isHostDisabled(host.config)) {
    res.status(409).json(disabledHostPayload());
    return;
  }
  const workspaceId = typeof req.query.workspaceId === "string" ? req.query.workspaceId.trim() : "";
  const requestedCwd = typeof req.query.cwd === "string" ? req.query.cwd.trim() : "";
  const query = typeof req.query.q === "string" ? req.query.q.trim() : "";
  const rawKind = typeof req.query.kind === "string" ? req.query.kind.trim().toLowerCase() : "all";
  const kind: WorkspaceEntryKindFilter =
    rawKind === "file" || rawKind === "dir" ? rawKind : "all";
  const rawLimit = Number(req.query.limit ?? 40);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.trunc(rawLimit), 100) : 40;

  let resolvedCwd = requestedCwd;
  if (workspaceId) {
    const workspace = getWorkspace(user.id, workspaceId);
    if (!workspace || workspace.hostId !== host.id) {
      res.status(404).json({ error: "workspace not found on this host", code: "not_found" });
      return;
    }
    try {
      const scope = await ensureVerifiedWorkspaceScope(user.id, host, workspaceId);
      resolvedCwd = requestedCwd
        ? pathWithinVerifiedScope(requestedCwd, scope)
        : scope.root;
    } catch (error) {
      if (error instanceof WorkspaceScopeError) {
        res.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
      throw error;
    }
  }
  if (!resolvedCwd) {
    res.json({ entries: [], files: [], root: null });
    return;
  }

  try {
    res.setHeader("Cache-Control", "no-store");
    const bypass = req.query.fresh === "1" || req.query.fresh === "true";
    const key = `${user.id}:ws:${host.id}:${resolvedCwd}:${kind}:${query}:${limit}`;
    const loadedEntries = (await hostFilesReadCache.read(
      key,
      async () =>
        host.config.kind === "ws" || host.config.kind === "agent"
          ? searchFiles(connectionFor(user.id, host), [resolvedCwd], query, limit).then((rows) =>
              kind === "all" ? rows : rows.filter((row) => (row.kind ?? "file") === kind),
            )
          : searchHostFilesByCwd(host.config, resolvedCwd, query, limit, undefined, { kind }),
      { bypass },
    )) as unknown[];
    if (host.config.kind === "ssh") {
      noteHostReachable(user.id, host.id);
    }
    const entries = loadedEntries.slice(0, limit);
    res.json({ entries, files: entries, root: resolvedCwd });
  } catch (error) {
    if (error instanceof HostFilesError) {
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    }
    res.json({ entries: [], files: [], root: resolvedCwd, warning: (error as Error).message });
  }
});
