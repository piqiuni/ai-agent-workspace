import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import type { HostPathSemantics } from "../contracts.js";
import { getHost, getWorkspace, type HostConfig } from "../db.js";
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
  return false;
}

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
      const current =
        read?.status === "present" ? read.text : read?.status === "missing" ? "" : null;
      const intent = buildMemoryDiffIntent({
        workspaceId: target.workspace.id,
        projectId: target.workspace.projectId,
        hostId: target.workspace.hostId,
        document: document as WorkspaceMemoryDocumentName,
        current,
        proposed: content,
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
