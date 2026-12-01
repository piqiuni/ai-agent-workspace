import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import type { HostPathSemantics } from "../contracts.js";
import {
  getHost,
  getPathMappingForWorkspace,
  getProject,
  getWorkspace,
  listHosts,
  listWorkspaces,
  type HostConfig,
} from "../db.js";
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
} from "../memoryIndex.js";
import {
  applyWorkspaceMemory,
  MEMORY_APPLY_DOCUMENT,
  MemoryApplyError,
} from "../memoryWrite.js";
import {
  buildMemoryDiffIntent,
  buildWorkspaceMemoryIndex,
  isWorkspaceMemoryDocumentName,
  memoryDocumentDescriptors,
  type WorkspaceMemoryDocumentName,
} from "../memoryScope.js";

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
  return false;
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
