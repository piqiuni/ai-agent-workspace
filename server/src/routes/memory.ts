import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import type { HostPathSemantics } from "../contracts.js";
import {
  getHost,
  getPathMappingForWorkspace,
  getProject,
  getWorkspace,
  listHosts,
  listProjects,
  listWorkspaces,
  type HostConfig,
} from "../db.js";
import { env } from "../env.js";
import {
  disabledHostPayload,
  HostDisabledError,
  isHostDisabled,
} from "../hostDisabled.js";
import { verifiedWorkspaceScope, WorkspaceScopeError } from "../hostPathScope.js";
import {
  MAX_MEMORY_DOCUMENT_BYTES,
  MemoryReadError,
  readWorkspaceMemoryDocuments,
} from "../memoryRead.js";
import {
  MEMORY_INDEX_LIMITS,
  MemoryIndexQueryError,
  buildMemoryIndexResponse,
  parseMemoryIndexQuery,
  planMemoryIndexWorkspaces,
  scanMemoryIndexWorkspaces,
  type MemoryIndexQuery,
} from "../memoryIndex.js";
import {
  applyWorkspaceMemory,
  MEMORY_APPLY_DOCUMENT,
  MemoryApplyError,
} from "../memoryWrite.js";
import {
  applyEntryStale,
  buildEntryStaleIntent,
  MemoryEntryEditError,
} from "../memoryEntryEdit.js";
import {
  buildMemoryDiffIntent,
  buildWorkspaceMemoryIndex,
  isWorkspaceMemoryDocumentName,
  memoryDocumentDescriptors,
  type WorkspaceMemoryDocumentName,
} from "../memoryScope.js";
import {
  applyUserMemoryIndex,
  buildUserMemoryIndex,
  inspectUserMemoryIndex,
  listUserMemoryIndexHistory,
  rollbackUserMemoryIndex,
  UserMemoryIndexError,
  userMemoryIndexRelativePath,
  type UserMemoryIndexPreview,
} from "../userMemoryIndex.js";

export const memoryRouter = express.Router();

function userIdOf(req: Request): string {
  return (req as AuthenticatedRequest).user!.id;
}

function respondScopeError(res: Response, error: unknown): boolean {
  if (error instanceof HostDisabledError) {
    res.status(error.status).json(disabledHostPayload());
    return true;
  }
  if (error instanceof WorkspaceScopeError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return true;
  }
  if (error instanceof MemoryReadError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return true;
  }
  if (error instanceof MemoryApplyError) {
    res.status(error.status).json({
      error: error.message,
      code: error.code,
      currentHash: error.currentHash ?? null,
    });
    return true;
  }
  if (error instanceof MemoryEntryEditError) {
    res.status(error.status).json({
      error: error.message,
      code: error.code,
      currentHash: error.currentHash ?? null,
    });
    return true;
  }
  if (error instanceof UserMemoryIndexError) {
    res.status(error.status).json({
      error: error.message,
      code: error.code,
      currentHash: error.currentHash ?? null,
    });
    return true;
  }
  return false;
}

async function computeUserMemoryIndex(
  userId: string,
  query: MemoryIndexQuery,
): Promise<UserMemoryIndexPreview> {
  const workspaces = listWorkspaces(userId);
  const capped = workspaces.slice(0, MEMORY_INDEX_LIMITS.maxWorkspaces);
  const plans = planMemoryIndexWorkspaces(
    userId,
    capped,
    listHosts(userId),
    (workspaceId) => getPathMappingForWorkspace(userId, workspaceId),
  );
  const scans = await scanMemoryIndexWorkspaces(plans);
  const index = buildMemoryIndexResponse({
    query,
    scans,
    workspaceTruncated: workspaces.length > capped.length,
  });
  const projectNames = new Map(
    listProjects(userId).map((project) => [project.id, project.name]),
  );
  return buildUserMemoryIndex({ index, projectNames });
}

/**
 * Cross-project PROJECT_MEMORY.md index. Candidate Workspaces are resolved
 * from the requesting user's own records; disabled Hosts, unverified mappings
 * and unsupported Host kinds are skipped rather than read, and a failed read
 * is reported per Workspace instead of being folded into "no entries".
 */
memoryRouter.get("/memory/index", requireUser, async (req: Request, res: Response) => {
  const userId = userIdOf(req);
  let query;
  try {
    query = parseMemoryIndexQuery(req.query as Record<string, unknown>);
  } catch (error) {
    if (error instanceof MemoryIndexQueryError) {
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    }
    throw error;
  }
  if (query.projectId && !getProject(userId, query.projectId)) {
    res.status(404).json({ error: "project not found", code: "not_found" });
    return;
  }
  if (query.hostId && !getHost(userId, query.hostId)) {
    res.status(404).json({ error: "host not found", code: "not_found" });
    return;
  }

  const workspaces = listWorkspaces(userId);
  const capped = workspaces.slice(0, MEMORY_INDEX_LIMITS.maxWorkspaces);
  const plans = planMemoryIndexWorkspaces(
    userId,
    capped,
    listHosts(userId),
    (workspaceId) => getPathMappingForWorkspace(userId, workspaceId),
  );
  const scans = await scanMemoryIndexWorkspaces(plans);
  res.setHeader("Cache-Control", "no-store");
  res.json(
    buildMemoryIndexResponse({
      query,
      scans,
      workspaceTruncated: workspaces.length > capped.length,
    }),
  );
});

/**
 * User-level MEMORY.md index. The GET is a filtered preview; the document that
 * can actually be written is always built from the full, unfiltered index so a
 * filtered view cannot silently become the stored index.
 */
memoryRouter.get("/memory/user-index", requireUser, async (req: Request, res: Response) => {
  const userId = userIdOf(req);
  let query: MemoryIndexQuery;
  try {
    query = parseMemoryIndexQuery(req.query as Record<string, unknown>);
  } catch (error) {
    if (error instanceof MemoryIndexQueryError) {
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    }
    throw error;
  }
  if (query.projectId && !getProject(userId, query.projectId)) {
    res.status(404).json({ error: "project not found", code: "not_found" });
    return;
  }
  if (query.hostId && !getHost(userId, query.hostId)) {
    res.status(404).json({ error: "host not found", code: "not_found" });
    return;
  }

  try {
    const preview = await computeUserMemoryIndex(userId, query);
    res.setHeader("Cache-Control", "no-store");
    res.json({
      ...preview,
      readOnly: true,
      writeAuthority: "none",
      automaticWrite: false,
      current: inspectUserMemoryIndex(env.dataDir, userId),
    });
  } catch (error) {
    if (respondScopeError(res, error)) return;
    throw error;
  }
});

memoryRouter.post(
  "/memory/user-index/diff-intent",
  requireUser,
  async (req: Request, res: Response) => {
    const userId = userIdOf(req);
    try {
      const preview = await computeUserMemoryIndex(userId, parseMemoryIndexQuery({}));
      const current = inspectUserMemoryIndex(env.dataDir, userId);
      res.setHeader("Cache-Control", "no-store");
      res.json({
        ...preview,
        document: {
          kind: "user_memory_index",
          relativePath: userMemoryIndexRelativePath(userId),
          scope: "user",
          authority: "index",
        },
        baseline: {
          state: current.state,
          hash: current.hash,
          bytes: current.bytes,
        },
        baselineHash: current.hash,
        apply: "blocked",
        writeAuthority: "none",
        automaticWrite: false,
        requiresHumanConfirmation: true,
        reason: "memory_writes_require_human_confirmation",
        applyEndpoint: {
          method: "POST",
          path: "/api/memory/user-index/apply",
          requiresConfirm: true,
          requiresBaselineHash: true,
        },
      });
    } catch (error) {
      if (respondScopeError(res, error)) return;
      throw error;
    }
  },
);

memoryRouter.post(
  "/memory/user-index/apply",
  requireUser,
  async (req: Request, res: Response) => {
    const userId = userIdOf(req);
    if (req.body?.confirm !== true) {
      res.status(400).json({
        error: "confirm must be true; the user memory index is never written automatically",
        code: "confirmation_required",
      });
      return;
    }
    const baselineHash =
      typeof req.body?.baselineHash === "string" ? req.body.baselineHash.trim() : "";
    if (!baselineHash) {
      res.status(400).json({
        error: "baselineHash from the reviewed diff intent is required",
        code: "validation_failed",
      });
      return;
    }
    const expectedIndexHash =
      typeof req.body?.indexHash === "string" && req.body.indexHash.trim()
        ? req.body.indexHash.trim()
        : null;

    try {
      const preview = await computeUserMemoryIndex(userId, parseMemoryIndexQuery({}));
      const receipt = await applyUserMemoryIndex({
        dataDir: env.dataDir,
        userId,
        confirm: true,
        baselineHash,
        markdown: preview.markdown,
        expectedIndexHash,
        entryCount: preview.stats.entries,
      });
      res.setHeader("Cache-Control", "no-store");
      res.json(receipt);
    } catch (error) {
      if (respondScopeError(res, error)) return;
      throw error;
    }
  },
);

memoryRouter.get(
  "/memory/user-index/history",
  requireUser,
  async (req: Request, res: Response) => {
    const userId = userIdOf(req);
    try {
      const history = listUserMemoryIndexHistory(env.dataDir, userId);
      res.setHeader("Cache-Control", "no-store");
      res.json(history);
    } catch (error) {
      if (respondScopeError(res, error)) return;
      throw error;
    }
  },
);

memoryRouter.post(
  "/memory/user-index/rollback",
  requireUser,
  async (req: Request, res: Response) => {
    const userId = userIdOf(req);
    if (req.body?.confirm !== true) {
      res.status(400).json({
        error: "confirm must be true; MEMORY.md is never rolled back automatically",
        code: "confirmation_required",
      });
      return;
    }
    const snapshotId =
      typeof req.body?.snapshotId === "string" ? req.body.snapshotId.trim() : "";
    if (!snapshotId) {
      res.status(400).json({
        error: "snapshotId from the history list is required",
        code: "validation_failed",
      });
      return;
    }
    const baselineHash =
      typeof req.body?.baselineHash === "string" ? req.body.baselineHash.trim() : "";
    if (!baselineHash) {
      res.status(400).json({
        error: "baselineHash of the current MEMORY.md is required",
        code: "validation_failed",
      });
      return;
    }

    try {
      const receipt = await rollbackUserMemoryIndex({
        dataDir: env.dataDir,
        userId,
        confirm: true,
        snapshotId,
        baselineHash,
      });
      res.setHeader("Cache-Control", "no-store");
      res.json(receipt);
    } catch (error) {
      if (respondScopeError(res, error)) return;
      throw error;
    }
  },
);

interface MemoryTarget {
  workspace: {
    id: string;
    projectId: string | null;
    hostId: string;
    cwd: string;
    branch: string | null;
  };
  host: { id: string; config: HostConfig };
  scope: {
    workspaceId: string;
    hostId: string;
    root: string;
    semantics: HostPathSemantics;
  };
}

function memoryTarget(userId: string, workspaceId: string): MemoryTarget {
  const workspace = getWorkspace(userId, workspaceId);
  if (!workspace) {
    throw new WorkspaceScopeError("not_found", "workspace not found");
  }
  const host = getHost(userId, workspace.hostId);
  if (!host) {
    throw new WorkspaceScopeError("not_found", "workspace host not found");
  }
  if (isHostDisabled(host.config)) {
    throw new HostDisabledError();
  }
  const scope = verifiedWorkspaceScope(userId, host, workspace.id);
  return {
    workspace: {
      id: workspace.id,
      projectId: workspace.projectId,
      hostId: workspace.hostId,
      cwd: workspace.cwd,
      branch: workspace.branch,
    },
    host: { id: host.id, config: host.config },
    scope: {
      workspaceId: scope.workspaceId,
      hostId: scope.hostId,
      root: scope.root,
      semantics: scope.semantics,
    },
  };
}

memoryRouter.get("/workspaces/:id/memory", requireUser, async (req: Request, res: Response) => {
  const userId = userIdOf(req);
  let target: MemoryTarget;
  try {
    target = memoryTarget(userId, String(req.params.id));
  } catch (error) {
    if (respondScopeError(res, error)) return;
    throw error;
  }
  if (isHostDisabled(target.host.config)) {
    res.status(409).json(disabledHostPayload());
    return;
  }

  try {
    const reads = await readWorkspaceMemoryDocuments(target.host.config, {
      workspaceId: target.scope.workspaceId,
      root: target.scope.root,
      semantics: target.scope.semantics,
    });
    const index = buildWorkspaceMemoryIndex({
      workspaceId: target.workspace.id,
      projectId: target.workspace.projectId,
      hostId: target.workspace.hostId,
      root: target.scope.root,
      reads,
    });
    res.setHeader("Cache-Control", "no-store");
    res.json({
      revision: "memory-scope-v1",
      readOnly: true,
      writeAuthority: "none",
      automaticWrite: false,
      computedAt: index.computedAt,
      scope: {
        workspaceId: target.workspace.id,
        projectId: target.workspace.projectId,
        hostId: target.workspace.hostId,
        root: target.scope.root,
        pathAuthority: "verified_workspace",
      },
      documents: memoryDocumentDescriptors(),
      index,
    });
  } catch (error) {
    if (respondScopeError(res, error)) return;
    throw error;
  }
});

memoryRouter.post(
  "/workspaces/:id/memory/diff-intent",
  requireUser,
  async (req: Request, res: Response) => {
    const userId = userIdOf(req);
    let target: MemoryTarget;
    try {
      target = memoryTarget(userId, String(req.params.id));
    } catch (error) {
      if (respondScopeError(res, error)) return;
      throw error;
    }
    if (isHostDisabled(target.host.config)) {
      res.status(409).json(disabledHostPayload());
      return;
    }

    const document = String(req.body?.document ?? "");
    if (!isWorkspaceMemoryDocumentName(document)) {
      res.status(400).json({
        error: "document must be AGENTS.md or PROJECT_MEMORY.md",
        code: "validation_failed",
      });
      return;
    }
    const content = req.body?.content;
    if (typeof content !== "string") {
      res.status(400).json({ error: "content must be a string", code: "validation_failed" });
      return;
    }
    if (
      content.includes("\0") ||
      Buffer.byteLength(content, "utf8") > MAX_MEMORY_DOCUMENT_BYTES
    ) {
      res.status(400).json({
        error: `content must be at most ${MAX_MEMORY_DOCUMENT_BYTES} bytes and contain no NUL`,
        code: "validation_failed",
      });
      return;
    }

    try {
      const reads = await readWorkspaceMemoryDocuments(
        target.host.config,
        {
          workspaceId: target.scope.workspaceId,
          root: target.scope.root,
          semantics: target.scope.semantics,
        },
        {},
        [document as WorkspaceMemoryDocumentName],
      );
      const read = reads[0];
      const currentState =
        read?.status === "present"
          ? read.truncated
            ? "truncated"
            : "present"
          : read?.status === "missing"
            ? "missing"
            : "unreadable";
      const current =
        read?.status === "present" ? read.text : read?.status === "missing" ? "" : null;
      const intent = buildMemoryDiffIntent({
        workspaceId: target.workspace.id,
        projectId: target.workspace.projectId,
        hostId: target.workspace.hostId,
        document: document as WorkspaceMemoryDocumentName,
        current,
        proposed: content,
        currentState,
      });
      res.status(409).json({
        error:
          "memory writes require explicit human confirmation; this route only returns a diff intent",
        code: "memory_write_blocked",
        intent,
      });
    } catch (error) {
      if (respondScopeError(res, error)) return;
      throw error;
    }
  },
);

memoryRouter.post(
  "/workspaces/:id/memory/apply",
  requireUser,
  async (req: Request, res: Response) => {
    const userId = userIdOf(req);
    const workspaceId = String(req.params.id);
    let target: MemoryTarget;
    try {
      target = memoryTarget(userId, workspaceId);
    } catch (error) {
      if (respondScopeError(res, error)) return;
      throw error;
    }
    if (isHostDisabled(target.host.config)) {
      res.status(409).json(disabledHostPayload());
      return;
    }

    const document = String(req.body?.document ?? "");
    if (document !== MEMORY_APPLY_DOCUMENT) {
      res.status(403).json({
        error: "AGENTS.md is an instruction file; only PROJECT_MEMORY.md may be applied",
        code: "memory_rules_immutable",
      });
      return;
    }
    const content = req.body?.content;
    const baselineHash = req.body?.baselineHash;
    if (typeof content !== "string") {
      res.status(400).json({ error: "content must be a string", code: "validation_failed" });
      return;
    }
    if (typeof baselineHash !== "string" || !baselineHash.trim()) {
      res.status(400).json({
        error: "baselineHash from the reviewed diff intent is required",
        code: "validation_failed",
      });
      return;
    }

    try {
      const receipt = await applyWorkspaceMemory(
        target.host.config,
        {
          workspaceId: target.scope.workspaceId,
          projectId: target.workspace.projectId,
          hostId: target.workspace.hostId,
          root: target.scope.root,
          semantics: target.scope.semantics,
        },
        {
          document: MEMORY_APPLY_DOCUMENT,
          content,
          baselineHash: baselineHash.trim(),
        },
        {},
        {
          revalidate: () => {
            // A confirmation is valid only while the same Workspace mapping and
            // enabled Host still hold immediately before the write.
            const current = memoryTarget(userId, workspaceId);
            if (current.scope.root !== target.scope.root) {
              throw new MemoryApplyError(
                "workspace_changed",
                "workspace root changed after the diff was reviewed",
              );
            }
          },
        },
      );
      res.setHeader("Cache-Control", "no-store");
      res.json(receipt);
    } catch (error) {
      if (respondScopeError(res, error)) return;
      throw error;
    }
  },
);

memoryRouter.post(
  "/workspaces/:id/memory/entries/:entryId/stale-intent",
  requireUser,
  async (req: Request, res: Response) => {
    const userId = userIdOf(req);
    let target: MemoryTarget;
    try {
      target = memoryTarget(userId, String(req.params.id));
    } catch (error) {
      if (respondScopeError(res, error)) return;
      throw error;
    }
    if (isHostDisabled(target.host.config)) {
      res.status(409).json(disabledHostPayload());
      return;
    }

    const reason = req.body?.reason;
    if (reason !== undefined && reason !== null && typeof reason !== "string") {
      res.status(400).json({
        error: "reason must be a string",
        code: "validation_failed",
      });
      return;
    }
    const line = req.body?.line;
    if (line !== undefined && (typeof line !== "number" || !Number.isSafeInteger(line))) {
      res.status(400).json({
        error: "line must be the entry line from the prior read",
        code: "validation_failed",
      });
      return;
    }

    try {
      const intent = await buildEntryStaleIntent(
        target.host.config,
        {
          workspaceId: target.scope.workspaceId,
          projectId: target.workspace.projectId,
          hostId: target.workspace.hostId,
          root: target.scope.root,
          semantics: target.scope.semantics,
        },
        {
          entryId: String(req.params.entryId),
          reason: reason ?? undefined,
          line,
        },
      );
      res.setHeader("Cache-Control", "no-store");
      res.status(409).json({
        error:
          "marking a memory entry stale requires explicit human confirmation; this route only returns a diff intent",
        code: "memory_write_blocked",
        intent,
      });
    } catch (error) {
      if (respondScopeError(res, error)) return;
      throw error;
    }
  },
);

memoryRouter.post(
  "/workspaces/:id/memory/entries/:entryId/stale-apply",
  requireUser,
  async (req: Request, res: Response) => {
    const userId = userIdOf(req);
    const workspaceId = String(req.params.id);
    let target: MemoryTarget;
    try {
      target = memoryTarget(userId, workspaceId);
    } catch (error) {
      if (respondScopeError(res, error)) return;
      throw error;
    }
    if (isHostDisabled(target.host.config)) {
      res.status(409).json(disabledHostPayload());
      return;
    }

    if (req.body?.confirm !== true) {
      res.status(400).json({
        error: "confirm must be true; entry metadata is never written automatically",
        code: "confirmation_required",
      });
      return;
    }
    const baselineHash =
      typeof req.body?.baselineHash === "string" ? req.body.baselineHash.trim() : "";
    if (!baselineHash) {
      res.status(400).json({
        error: "baselineHash from the reviewed intent is required",
        code: "validation_failed",
      });
      return;
    }
    const reason = req.body?.reason;
    if (reason !== undefined && reason !== null && typeof reason !== "string") {
      res.status(400).json({
        error: "reason must be a string",
        code: "validation_failed",
      });
      return;
    }
    const intentHash = req.body?.intentHash;
    if (
      intentHash !== undefined &&
      intentHash !== null &&
      typeof intentHash !== "string"
    ) {
      res.status(400).json({
        error: "intentHash must be the hash from the reviewed intent",
        code: "validation_failed",
      });
      return;
    }
    const line = req.body?.line;
    if (line !== undefined && (typeof line !== "number" || !Number.isSafeInteger(line))) {
      res.status(400).json({
        error: "line must be the entry line from the prior read",
        code: "validation_failed",
      });
      return;
    }

    try {
      const receipt = await applyEntryStale(
        target.host.config,
        {
          workspaceId: target.scope.workspaceId,
          projectId: target.workspace.projectId,
          hostId: target.workspace.hostId,
          root: target.scope.root,
          semantics: target.scope.semantics,
        },
        {
          entryId: String(req.params.entryId),
          reason: reason ?? undefined,
          line,
          confirm: true,
          baselineHash,
          intentHash: intentHash ?? undefined,
        },
        {},
        {
          revalidate: () => {
            const current = memoryTarget(userId, workspaceId);
            if (current.scope.root !== target.scope.root) {
              throw new MemoryApplyError(
                "workspace_changed",
                "workspace root changed after the entry intent was reviewed",
              );
            }
          },
        },
      );
      res.setHeader("Cache-Control", "no-store");
      res.json(receipt);
    } catch (error) {
      if (respondScopeError(res, error)) return;
      throw error;
    }
  },
);
