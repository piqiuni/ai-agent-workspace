import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  findWorkspaceByCanonicalPath,
  getHost,
  getWorkspace,
  insertWorkspaceIfMissing,
  listWorkspaces,
  WorkspacePathConflictError,
} from "../db.js";
import {
  ensureWorkspaceLifecycleColumns,
  listArchivedWorkspaces,
  listStandaloneWorkspaces,
  setWorkspaceLifecycle,
} from "../db/workspaceLifecycle.js";
import { ensureDataDir, env } from "../env.js";
import { disabledHostPayload, isHostDisabled } from "../hostDisabled.js";
import { publicWorkspace } from "../workspacePayload.js";
import { runArchivePreflight } from "../workspaceArchivePreflight.js";
import { buildWorkspaceVerificationContexts } from "../workspaceVerification.js";
import { autoVerifyWorkspaceOnRegister } from "../workspaceAutoVerify.js";
import { getPathMappingForWorkspace } from "../db.js";
import { publicWorkspaceWithMapping } from "../workspacePayload.js";

export const workspaceLifecycleRouter = express.Router();

const userIdOf = (req: Request): string => (req as AuthenticatedRequest).user!.id;

function isAbsoluteHostPath(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value);
}

function isBroadRootPath(value: string, homePath?: string | null): boolean {
  const normalized = value.replace(/\\/g, "/");
  if (normalized === "/") return true;
  if (/^[A-Za-z]:\/?$/.test(normalized)) return true;
  if (/^\/\/[^/]+\/[^/]+\/?$/.test(normalized)) return true;
  const compare = (input: string) => {
    const clean = input.replace(/\\/g, "/").replace(/\/+$/, "");
    return /^[A-Za-z]:\//.test(clean) || clean.startsWith("//") ? clean.toLowerCase() : clean;
  };
  if (homePath && compare(normalized) === compare(homePath)) return true;
  return /^(?:\/home\/[^/]+|\/Users\/[^/]+|\/root|[A-Za-z]:\/Users\/[^/]+)\/?$/i.test(normalized);
}

function sanitizeStandaloneSlug(raw: unknown): string {
  const base = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return base || "scratch";
}

function serializeWorkspaces(userId: string, rows: ReturnType<typeof listWorkspaces>) {
  const contexts = buildWorkspaceVerificationContexts(userId, listWorkspaces(userId));
  return rows.map((row) =>
    publicWorkspaceWithMapping(
      row,
      getPathMappingForWorkspace(userId, row.id),
      contexts.get(row.id) ?? null,
    ),
  );
}

workspaceLifecycleRouter.get("/workspaces/standalone", requireUser, (req: Request, res: Response) => {
  ensureWorkspaceLifecycleColumns();
  const userId = userIdOf(req);
  const hostId =
    typeof req.query.hostId === "string" && req.query.hostId.trim()
      ? req.query.hostId.trim()
      : undefined;
  const includeArchived =
    req.query.includeArchived === "1" || req.query.includeArchived === "true";
  const rows = listStandaloneWorkspaces(userId, { hostId, includeArchived });
  res.json({ workspaces: serializeWorkspaces(userId, rows) });
});

workspaceLifecycleRouter.get("/workspaces/archived", requireUser, (req: Request, res: Response) => {
  ensureWorkspaceLifecycleColumns();
  const userId = userIdOf(req);
  const hostId =
    typeof req.query.hostId === "string" && req.query.hostId.trim()
      ? req.query.hostId.trim()
      : undefined;
  const rows = listArchivedWorkspaces(userId, { hostId });
  res.json({ workspaces: serializeWorkspaces(userId, rows) });
});

/**
 * Creates a standalone workspace (`projectId = null`) without requiring a
 * project or Git repo first. When `cwd` is omitted on a local Host, a private
 * per-user scratch directory is allocated under the gateway data root.
 */
workspaceLifecycleRouter.post("/workspaces/standalone", requireUser, async (req: Request, res: Response) => {
  ensureWorkspaceLifecycleColumns();
  const userId = userIdOf(req);
  const body = (req.body ?? {}) as Record<string, unknown>;
  const hostId = String(body.hostId ?? "").trim();
  const host = hostId ? getHost(userId, hostId) : null;
  if (!host) {
    res.status(404).json({ error: "host not found", code: "not_found" });
    return;
  }
  if (isHostDisabled(host.config)) {
    res.status(409).json(disabledHostPayload());
    return;
  }

  const wsId = crypto.randomUUID();
  let cwd = typeof body.cwd === "string" ? body.cwd.trim() : "";
  if (!cwd) {
    if (host.config.kind !== "local") {
      res.status(400).json({
        error: "cwd is required when creating a standalone workspace on a remote host",
        code: "validation_failed",
      });
      return;
    }
    ensureDataDir();
    const userHash = crypto.createHash("sha256").update(userId).digest("hex").slice(0, 12);
    const slug = sanitizeStandaloneSlug(body.title ?? body.name);
    cwd = path.join(env.dataDir, "standalone-workspaces", userHash, `${slug}-${wsId.slice(0, 8)}`);
    fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
  } else {
    if (cwd.length > 2048 || /[\u0000-\u001f\u007f]/.test(cwd) || !isAbsoluteHostPath(cwd)) {
      res.status(400).json({
        error: "cwd must be an absolute path on the selected host",
        code: "validation_failed",
      });
      return;
    }
    if (isBroadRootPath(cwd, host.config.homePath)) {
      res.status(400).json({
        error: "cwd must not be a filesystem root or the Host home directory",
        code: "validation_failed",
      });
      return;
    }
  }

  if (findWorkspaceByCanonicalPath(userId, host, cwd)) {
    res.status(409).json({
      error: "workspace path is already registered on this host",
      code: "conflict",
    });
    return;
  }

  try {
    const inserted = insertWorkspaceIfMissing({
      id: wsId,
      userId,
      projectId: null,
      hostId,
      cwd,
      branch: null,
      kind: "checkout",
      parentWorkspaceId: null,
    });
    if (!inserted.created) {
      res.status(409).json({
        error: "workspace path is already registered on this host",
        code: "conflict",
      });
      return;
    }
    const finalRow =
      body.pinned === true
        ? (setWorkspaceLifecycle(userId, inserted.workspace.id, { pinned: true }) ??
            inserted.workspace)
        : inserted.workspace;
    const verifiedRow = await autoVerifyWorkspaceOnRegister(userId, host, finalRow);
    const serialized = serializeWorkspaces(userId, [verifiedRow])[0] ?? publicWorkspace(verifiedRow);
    res.status(201).json({ workspace: serialized });
  } catch (error) {
    if (error instanceof WorkspacePathConflictError) {
      res.status(409).json({ error: error.message, code: "conflict" });
      return;
    }
    throw error;
  }
});

workspaceLifecycleRouter.get(
  "/workspaces/:id/archive-preflight",
  requireUser,
  async (req: Request, res: Response) => {
    const preflight = await runArchivePreflight(userIdOf(req), "workspace", String(req.params.id));
    if (!preflight) {
      res.status(404).json({ error: "workspace not found", code: "not_found" });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.json({ preflight });
  },
);

workspaceLifecycleRouter.get(
  "/projects/:id/archive-preflight",
  requireUser,
  async (req: Request, res: Response) => {
    const preflight = await runArchivePreflight(userIdOf(req), "project", String(req.params.id));
    if (!preflight) {
      res.status(404).json({ error: "project not found", code: "not_found" });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.json({ preflight });
  },
);

workspaceLifecycleRouter.get(
  "/task-workspaces/:id/archive-preflight",
  requireUser,
  async (req: Request, res: Response) => {
    const preflight = await runArchivePreflight(
      userIdOf(req),
      "task-workspace",
      String(req.params.id),
    );
    if (!preflight) {
      res.status(404).json({ error: "task workspace not found", code: "not_found" });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.json({ preflight });
  },
);

workspaceLifecycleRouter.patch(
  "/workspaces/:id/lifecycle",
  requireUser,
  async (req: Request, res: Response) => {
    ensureWorkspaceLifecycleColumns();
    const userId = userIdOf(req);
    const id = String(req.params.id);
    const existing = getWorkspace(userId, id);
    if (!existing) {
      res.status(404).json({ error: "workspace not found", code: "not_found" });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const pinned = typeof body.pinned === "boolean" ? body.pinned : undefined;
    const archived = typeof body.archived === "boolean" ? body.archived : undefined;
    const confirmArchive = body.confirmArchive === true;

    if (archived === true) {
      const preflight = await runArchivePreflight(userId, "workspace", id);
      if (preflight && !preflight.safeToArchive && !confirmArchive) {
        res.status(409).json({
          error: "Workspace has uncommitted changes, active agents, or unverified Git status; explicit confirmation required.",
          code: "archive_confirmation_required",
          preflight,
        });
        return;
      }
    }

    const updated = setWorkspaceLifecycle(userId, id, { pinned, archived });
    if (!updated) {
      res.status(404).json({ error: "workspace not found", code: "not_found" });
      return;
    }
    res.json({ workspace: publicWorkspace(updated) });
  },
);
