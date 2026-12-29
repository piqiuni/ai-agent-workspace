import express, { type Request, type Response, type Router } from "express";
import { createPmAgentRouter } from "./pmAgent.js";
import { createPmTemplatesRouter } from "./pmTemplates.js";
import { createPmReviewsRouter } from "./pmReviews.js";
import { createPmAutomationRouter } from "./pmAutomation.js";
import { projectAutomation } from "../pm/automation/service.js";
import { createPmChatIntakeRouter } from "./pmChatIntake.js";
import { createPmRunsRouter } from "./pmRuns.js";
import { createPmMilestonesRouter } from "./pmMilestones.js";
import { createPmOkrRouter } from "./pmOkr.js";
import { createPmArtifactsRouter } from "./pmArtifacts.js";
import { createPmContextRouter } from "./pmContext.js";
import { createPmExtensionsRouter } from "./pmExtensions.js";
import { PmRunError } from "../pm/pmRunTypes.js";
import { activeWorkItems } from "../pm/runHistory.js";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { createPmDocumentsRouter } from "./pmDocuments.js";
import { getProject } from "../db.js";
import {
  getOrDefaultProjectPmConfig,
  listWorkItemBindings,
  updateWorkItemBinding,
  upsertProjectPmConfig,
} from "../db/pmBindings.js";
import { GitInspectorError } from "../git/inspector.js";
import { WorkspaceScopeError } from "../hostPathScope.js";
import { McpSkillsError } from "../mcpSkills/fsFence.js";
import { previewOrBootstrapProjectPm, previewOrSyncPmSkills } from "../pm/bootstrap.js";
import { detectOwnerFileConflicts } from "../pm/conflicts.js";
import { probeGitHubCapabilities } from "../pm/githubCapabilities.js";
import { GitHubGhAdapter } from "../pm/githubGhAdapter.js";
import { handlePmCatalogRequest, inferLocalGithubRepoForProject } from "../pm/managedCatalog.js";
import {
  archiveProjectDefinition,
  confirmProjectDefinitionSource,
  getProjectArchive,
  getProjectDefinitionSelection,
  normalizeProjectOperationId,
  previewProjectDefinitionSource,
  projectHardDeleteContract,
  restoreProjectDefinition,
} from "../pm/projectDefinition.js";
import {
  confirmProjectInitialization,
  previewProjectInitialization,
} from "../pm/projectDefinitionInit.js";
import {
  ProjectDefinitionError,
  type ProjectInitializationInput,
} from "../pm/projectDefinitionTypes.js";
import { exportGitHubProgressSnapshot, promoteMarkdownPhaseToGitHub } from "../pm/promote.js";
import { listProjectPmDocs, readProjectPmDoc } from "../pm/roadmapParser.js";
import {
  createAdapterForContext,
  enrichItemsWithBindings,
  enrichPhasesWithBindings,
  prepareIntakeSession,
  resolveProjectPmContext,
  sanitizePmErrorMessage,
  startWorkOnItem,
  type PmCouplingDeps,
} from "../pm/workspaceCoupling.js";

function uid(req: Request): string {
  return (req as AuthenticatedRequest).user!.id;
}

function handlePmError(res: Response, error: unknown): void {
  if (error instanceof PmRunError) {
    res.status(error.status).json({
      error: { code: error.code, message: error.message, operationId: error.operationId,
        details: error.details },
    });
    return;
  }
  if (error instanceof ProjectDefinitionError) {
    res.status(error.status).json({
      error: {
        code: error.code,
        message: sanitizePmErrorMessage(error.message),
        ...(error.details ? { details: error.details } : {}),
      },
    });
    return;
  }
  if (error instanceof McpSkillsError || error instanceof GitInspectorError || error instanceof WorkspaceScopeError) {
    const status = error.status >= 400 && error.status < 600 ? error.status : 500;
    const details = (error as { details?: unknown }).details;
    res.status(status).json({
      error: {
        code: error.code,
        message: sanitizePmErrorMessage(error.message),
        ...(details === undefined ? {} : { details }),
      },
    });
    return;
  }
  const msg = error instanceof Error ? error.message : "PM operation failed";
  res.status(500).json({ error: { code: "internal_error", message: sanitizePmErrorMessage(msg) } });
}

function handleDefinitionError(
  res: Response,
  error: unknown,
  operationId: string,
): void {
  if (error instanceof ProjectDefinitionError) {
    res.status(error.status).json({
      error: sanitizePmErrorMessage(error.message),
      code: error.code,
      operationId,
      details: error.details,
    });
    return;
  }
  if (error instanceof McpSkillsError || error instanceof WorkspaceScopeError) {
    res.status(error.status).json({
      error: sanitizePmErrorMessage(error.message),
      code: error.status === 403 ? "path_forbidden" : error.code,
      operationId,
      details: {},
    });
    return;
  }
  res.status(500).json({
    error: sanitizePmErrorMessage(error instanceof Error ? error.message : "PM operation failed"),
    code: "internal_error",
    operationId,
    details: {},
  });
}

function bodyOf(req: Request): Record<string, unknown> {
  return (req.body ?? {}) as Record<string, unknown>;
}

export function createPmRouter(deps: PmCouplingDeps = {}): Router {
  const router = express.Router({ mergeParams: true });
  router.use("/agent", createPmAgentRouter(deps));
  router.use("/reviews", createPmReviewsRouter(deps));
  router.use("/automation", createPmAutomationRouter());
  router.use("/context", createPmContextRouter());
  router.use("/documents", createPmDocumentsRouter());
  router.use("/templates", createPmTemplatesRouter());
  router.use("/chat-intake", createPmChatIntakeRouter(deps));
  router.use(createPmRunsRouter(deps));
  router.use(createPmMilestonesRouter());
  router.use(createPmOkrRouter());
  router.use(createPmArtifactsRouter());
  router.use(createPmExtensionsRouter());

  router.get("/catalog", requireUser, handlePmCatalogRequest);

  router.get("/config", requireUser, (req: Request, res: Response) => {
    try {
      const userId = uid(req);
      const projectId = String(req.params.id ?? "");
      const project = getProject(userId, projectId);
      if (!project) {
        res.status(404).json({ error: { code: "not_found", message: "Project not found" } });
        return;
      }
      res.json({ config: getOrDefaultProjectPmConfig(userId, projectId) });
    } catch (error) {
      handlePmError(res, error);
    }
  });

  router.get("/definition", requireUser, (req: Request, res: Response) => {
    const operationId = normalizeProjectOperationId(req.header("Idempotency-Key"), bodyOf(req));
    try { res.json(getProjectDefinitionSelection(uid(req), String(req.params.id ?? ""))); }
    catch (error) { handleDefinitionError(res, error, operationId); }
  });

  router.post("/definition/source/preview", requireUser, (req: Request, res: Response) => {
    const body = bodyOf(req);
    const operationId = normalizeProjectOperationId(req.header("Idempotency-Key"), body);
    try { res.json(previewProjectDefinitionSource(uid(req), String(req.params.id ?? ""), String(body.workspaceId ?? "").trim(), operationId)); }
    catch (error) { handleDefinitionError(res, error, operationId); }
  });

  router.post("/definition/source/confirm", requireUser, (req: Request, res: Response) => {
    const body = bodyOf(req);
    const operationId = normalizeProjectOperationId(req.header("Idempotency-Key"), body);
    try { res.json(confirmProjectDefinitionSource(uid(req), String(req.params.id ?? ""), String(body.workspaceId ?? "").trim(), String(body.previewDigest ?? "").trim(), operationId)); }
    catch (error) { handleDefinitionError(res, error, operationId); }
  });

  router.post("/definition/init/preview", requireUser, (req: Request, res: Response) => {
    const body = bodyOf(req);
    const operationId = normalizeProjectOperationId(req.header("Idempotency-Key"), body);
    try { res.json(previewProjectInitialization(uid(req), String(req.params.id ?? ""), body as ProjectInitializationInput, operationId)); }
    catch (error) { handleDefinitionError(res, error, operationId); }
  });

  router.post("/definition/init/confirm", requireUser, (req: Request, res: Response) => {
    const body = bodyOf(req);
    const operationId = normalizeProjectOperationId(req.header("Idempotency-Key"), body);
    try { res.json(confirmProjectInitialization(uid(req), String(req.params.id ?? ""), body as ProjectInitializationInput, String(body.previewDigest ?? "").trim(), operationId)); }
    catch (error) { handleDefinitionError(res, error, operationId); }
  });

  router.get("/definition/archive", requireUser, (req: Request, res: Response) => {
    const operationId = normalizeProjectOperationId(req.header("Idempotency-Key"), bodyOf(req));
    try { res.json({ archive: getProjectArchive(uid(req), String(req.params.id ?? "")) }); }
    catch (error) { handleDefinitionError(res, error, operationId); }
  });

  router.post("/definition/archive", requireUser, (req: Request, res: Response) => {
    const body = bodyOf(req);
    const operationId = normalizeProjectOperationId(req.header("Idempotency-Key"), body);
    const reason = typeof body.reason === "string" ? body.reason.trim() || null : null;
    try { res.json(archiveProjectDefinition(uid(req), String(req.params.id ?? ""), reason, operationId)); }
    catch (error) { handleDefinitionError(res, error, operationId); }
  });

  router.post("/definition/archive/restore", requireUser, (req: Request, res: Response) => {
    const body = bodyOf(req);
    const operationId = normalizeProjectOperationId(req.header("Idempotency-Key"), body);
    try {
      const userId = uid(req);
      const projectId = String(req.params.id ?? "");
      res.json(restoreProjectDefinition(userId, projectId, operationId));
    } catch (error) {
      handleDefinitionError(res, error, operationId);
    }
  });

  router.post("/definition/hard-delete", requireUser, (req: Request, res: Response) => {
    const body = bodyOf(req);
    const operationId = normalizeProjectOperationId(req.header("Idempotency-Key"), body);
    const contract = projectHardDeleteContract();
    res.status(contract.status).json({
      error: contract.message,
      code: contract.code,
      operationId,
      details: contract.details,
    });
  });

  router.put("/config", requireUser, (req: Request, res: Response) => {
    try {
      const userId = uid(req);
      const projectId = String(req.params.id ?? "");
      if (!getProject(userId, projectId)) {
        res.status(404).json({ error: { code: "not_found", message: "Project not found" } });
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const existing = getOrDefaultProjectPmConfig(userId, projectId);
      const nextMode =
        body.mode === "github" ? "github" : body.mode === "markdown" ? "markdown" : undefined;
      const nextSync =
        typeof body.syncGitHubBoard === "boolean" ? body.syncGitHubBoard : undefined;
      let nextGithubRepo =
        typeof body.githubRepo === "string" || body.githubRepo === null
          ? body.githubRepo
          : undefined;
      const effectiveMode = nextMode ?? existing.mode;
      const effectiveSync = nextSync ?? Boolean(existing.syncGitHubBoard);
      const effectiveRepo =
        (nextGithubRepo !== undefined ? nextGithubRepo : existing.githubRepo)?.trim() || "";
      if ((effectiveMode === "github" || effectiveSync) && !effectiveRepo) {
        const inferred = inferLocalGithubRepoForProject(userId, projectId);
        if (inferred) nextGithubRepo = inferred;
      }
      const config = upsertProjectPmConfig(userId, projectId, {
        mode: nextMode,
        mdRoot: typeof body.mdRoot === "string" ? body.mdRoot : undefined,
        roadmapPath: typeof body.roadmapPath === "string" ? body.roadmapPath : undefined,
        githubRepo: nextGithubRepo,
        githubProjectNumber:
          typeof body.githubProjectNumber === "number" || body.githubProjectNumber === null
            ? body.githubProjectNumber
            : undefined,
        syncGitHubBoard: nextSync,
        branchTemplate: typeof body.branchTemplate === "string" ? body.branchTemplate : undefined,
        worktreeRoot:
          typeof body.worktreeRoot === "string" || body.worktreeRoot === null
            ? body.worktreeRoot
            : undefined,
      });
      res.json({ config });
    } catch (error) {
      handlePmError(res, error);
    }
  });

  router.get("/capabilities", requireUser, async (req: Request, res: Response) => {
    try {
      const userId = uid(req);
      const projectId = String(req.params.id ?? "");
      const ctx = resolveProjectPmContext(userId, projectId);
      const docs = ctx.localRoot
        ? listProjectPmDocs(ctx.localRoot, {
            mdRoot: ctx.config.mdRoot,
            roadmapPath: ctx.config.roadmapPath,
          })
        : [];
      const github = await probeGitHubCapabilities(deps.ghRunner);
      res.json({
        capabilities: {
          markdown: {
            available: Boolean(ctx.localRoot),
            mdRoot: ctx.config.mdRoot,
            hasRoadmap: docs.some((d) => d.category === "roadmap"),
          },
          github,
        },
      });
    } catch (error) {
      handlePmError(res, error);
    }
  });

  const adapterForRead = (ctx: ReturnType<typeof resolveProjectPmContext>) =>
    ctx.config.mode === "github"
      ? ctx.config.syncGitHubBoard === true
        ? ctx.config.githubRepo
          ? new GitHubGhAdapter({
              githubRepo: ctx.config.githubRepo,
              githubProjectNumber: ctx.config.githubProjectNumber,
              syncGitHubBoard: true,
              runner: deps.ghRunner,
            })
          : createAdapterForContext(ctx, deps)
        : null
      : createAdapterForContext(ctx, deps);

  router.get("/board", requireUser, async (req: Request, res: Response) => {
    try {
      const userId = uid(req);
      const projectId = String(req.params.id ?? "");
      const ctx = resolveProjectPmContext(userId, projectId);
      const adapter = adapterForRead(ctx);
      if (!adapter) { res.json({ items: [], conflicts: [], githubSyncDisabled: true }); return; }
      const rawItems = await adapter.listItems({
        status: typeof req.query.status === "string" ? (req.query.status as never) : undefined,
        phase: typeof req.query.phase === "string" ? req.query.phase : undefined,
        type: typeof req.query.type === "string" ? (req.query.type as never) : undefined,
        search: typeof req.query.q === "string" ? req.query.q : undefined,
      });
      const items = enrichItemsWithBindings(userId, projectId, rawItems, req.query.includeArchived === "true");
      res.json({ items, conflicts: detectOwnerFileConflicts(items) });
    } catch (error) { handlePmError(res, error); }
  });

  router.get("/phases", requireUser, async (req: Request, res: Response) => {
    try {
      const userId = uid(req);
      const projectId = String(req.params.id ?? "");
      const ctx = resolveProjectPmContext(userId, projectId);
      const adapter = adapterForRead(ctx);
      if (!adapter) { res.json({ phases: [], githubSyncDisabled: true }); return; }
      res.json({ phases: enrichPhasesWithBindings(userId, projectId, await adapter.listPhases()) });
    } catch (error) { handlePmError(res, error); }
  });

  router.get("/docs", requireUser, (req: Request, res: Response) => {
    try {
      const userId = uid(req);
      const projectId = String(req.params.id ?? "");
      const ctx = resolveProjectPmContext(userId, projectId);
      if (!ctx.localRoot) {
        res.json({ docs: [] });
        return;
      }
      const docs = listProjectPmDocs(ctx.localRoot, {
        mdRoot: ctx.config.mdRoot,
        roadmapPath: ctx.config.roadmapPath,
      });
      res.json({ docs });
    } catch (error) {
      handlePmError(res, error);
    }
  });

  router.get("/docs/content", requireUser, (req: Request, res: Response) => {
    try {
      const userId = uid(req);
      const projectId = String(req.params.id ?? "");
      const relPath = String(req.query.path ?? "").trim();
      if (!relPath) {
        res.status(400).json({ error: { code: "validation_failed", message: "path query is required" } });
        return;
      }
      const ctx = resolveProjectPmContext(userId, projectId);
      if (!ctx.localRoot) {
        res.status(404).json({ error: { code: "not_found", message: "No verified local root" } });
        return;
      }
      const doc = readProjectPmDoc(ctx.localRoot, relPath);
      if (!doc) {
        res.status(404).json({ error: { code: "not_found", message: "Document not found" } });
        return;
      }
      res.json({ doc });
    } catch (error) {
      handlePmError(res, error);
    }
  });

  router.post("/items", requireUser, async (req: Request, res: Response) => {
    try {
      const userId = uid(req);
      const projectId = String(req.params.id ?? "");
      const ctx = resolveProjectPmContext(userId, projectId);
      const adapter = createAdapterForContext(ctx, deps);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const item = await adapter.createItem({
        title: String(body.title ?? ""),
        type: typeof body.type === "string" ? (body.type as never) : undefined,
        phase: typeof body.phase === "string" || body.phase === null ? body.phase : undefined,
        status: typeof body.status === "string" ? (body.status as never) : undefined,
        priority: typeof body.priority === "string" ? (body.priority as never) : undefined,
        ownerFiles: Array.isArray(body.ownerFiles) ? body.ownerFiles.map(String) : undefined,
        dependsOn: Array.isArray(body.dependsOn) ? body.dependsOn.map(String) : undefined,
        parentRef: typeof body.parentRef === "string" || body.parentRef === null ? body.parentRef : undefined,
        dod: Array.isArray(body.dod)
          ? body.dod.map((d) => ({
              text: String((d as { text?: unknown }).text ?? ""),
              checked: Boolean((d as { checked?: unknown }).checked),
            }))
          : undefined,
        body: typeof body.body === "string" ? body.body : undefined,
        githubIssue:
          typeof body.githubIssue === "string" || body.githubIssue === null
            ? body.githubIssue
            : undefined,
        milestoneRef:
          typeof body.milestoneRef === "string" || body.milestoneRef === null
            ? body.milestoneRef
            : undefined,
        keyResultRefs: Array.isArray(body.keyResultRefs)
          ? body.keyResultRefs.map(String)
          : undefined,
        startDate:
          typeof body.startDate === "string" || body.startDate === null
            ? body.startDate
            : undefined,
        dueDate:
          typeof body.dueDate === "string" || body.dueDate === null ? body.dueDate : undefined,
        estimateMinutes:
          typeof body.estimateMinutes === "number" || body.estimateMinutes === null
            ? body.estimateMinutes
            : undefined,
        labels: Array.isArray(body.labels) ? body.labels.map(String) : undefined,
      });

      if (typeof body.intakeBindingId === "string" && body.intakeBindingId.trim()) {
        updateWorkItemBinding(userId, body.intakeBindingId.trim(), {
          workItemRef: item.ref,
          externalRef: item.githubIssue ?? null,
        });
      }
      const [enriched] = enrichItemsWithBindings(userId, projectId, [item]);
      res.status(201).json({ item: enriched ?? item });
    } catch (error) {
      handlePmError(res, error);
    }
  });

  router.get("/items/:ref", requireUser, async (req: Request, res: Response) => {
    try {
      const userId = uid(req);
      const projectId = String(req.params.id ?? "");
      const ref = String(req.params.ref ?? "");
      const ctx = resolveProjectPmContext(userId, projectId);
      const adapter = createAdapterForContext(ctx, deps);
      const item = await adapter.getItem(ref);
      if (!item) {
        res.status(404).json({ error: { code: "not_found", message: "WorkItem not found" } });
        return;
      }
      const bindings = listWorkItemBindings(userId, { projectId, workItemRef: item.ref });
      res.json({ item, bindings });
    } catch (error) {
      handlePmError(res, error);
    }
  });

  router.patch("/items/:ref", requireUser, async (req: Request, res: Response) => {
    try {
      const userId = uid(req);
      const projectId = String(req.params.id ?? "");
      const ref = String(req.params.ref ?? "");
      const ctx = resolveProjectPmContext(userId, projectId);
      const adapter = createAdapterForContext(ctx, deps);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const beforeStatus = typeof body.status === "string" ? await adapter.getItem(ref) : null;
      const updated = await adapter.updateItem(ref, {
        title: typeof body.title === "string" ? body.title : undefined,
        type: typeof body.type === "string" ? (body.type as never) : undefined,
        phase: typeof body.phase === "string" || body.phase === null ? body.phase : undefined,
        status: typeof body.status === "string" ? (body.status as never) : undefined,
        priority: typeof body.priority === "string" ? (body.priority as never) : undefined,
        ownerFiles: Array.isArray(body.ownerFiles) ? body.ownerFiles.map(String) : undefined,
        dependsOn: Array.isArray(body.dependsOn) ? body.dependsOn.map(String) : undefined,
        parentRef: typeof body.parentRef === "string" || body.parentRef === null ? body.parentRef : undefined,
        githubIssue:
          typeof body.githubIssue === "string" || body.githubIssue === null
            ? body.githubIssue
            : undefined,
        dod: Array.isArray(body.dod)
          ? body.dod.map((d) => ({
              text: String((d as { text?: unknown }).text ?? ""),
              checked: Boolean((d as { checked?: unknown }).checked),
            }))
          : undefined,
        dodIndex: typeof body.dodIndex === "number" ? body.dodIndex : undefined,
        dodChecked: typeof body.dodChecked === "boolean" ? body.dodChecked : undefined,
        body: typeof body.body === "string" ? body.body : undefined,
        milestoneRef:
          typeof body.milestoneRef === "string" || body.milestoneRef === null
            ? body.milestoneRef
            : undefined,
        keyResultRefs: Array.isArray(body.keyResultRefs)
          ? body.keyResultRefs.map(String)
          : undefined,
        startDate:
          typeof body.startDate === "string" || body.startDate === null
            ? body.startDate
            : undefined,
        dueDate:
          typeof body.dueDate === "string" || body.dueDate === null ? body.dueDate : undefined,
        estimateMinutes:
          typeof body.estimateMinutes === "number" || body.estimateMinutes === null
            ? body.estimateMinutes
            : undefined,
        labels: Array.isArray(body.labels) ? body.labels.map(String) : undefined,
        expectedDigest:
          typeof body.expectedDigest === "string" || body.expectedDigest === null
            ? body.expectedDigest
            : undefined,
        expectedUpdatedAt:
          typeof body.expectedUpdatedAt === "number" || body.expectedUpdatedAt === null
            ? body.expectedUpdatedAt
            : undefined,
      });
      const [enriched] = enrichItemsWithBindings(userId, projectId, [updated]);
      if (beforeStatus && beforeStatus.status !== updated.status) {
        void projectAutomation.statusEvent({ userId, projectId, status: updated.status,
          eventId: `${updated.ref}:${updated.updatedAt}`, origin: "tracker" }).catch(() => {});
      }
      res.json({ item: enriched ?? updated });
    } catch (error) {
      handlePmError(res, error);
    }
  });

  router.post("/items/:ref/comments", requireUser, async (req: Request, res: Response) => {
    try {
      const userId = uid(req);
      const projectId = String(req.params.id ?? "");
      const ref = String(req.params.ref ?? "");
      const comment = String((req.body as { comment?: unknown } | undefined)?.comment ?? "").trim();
      if (!comment) {
        res.status(400).json({ error: { code: "validation_failed", message: "comment is required" } });
        return;
      }
      const ctx = resolveProjectPmContext(userId, projectId);
      const adapter = createAdapterForContext(ctx, deps);
      const revision = req.body as { expectedDigest?: unknown; expectedUpdatedAt?: unknown };
      if ((revision.expectedDigest !== undefined && typeof revision.expectedDigest !== "string") ||
          (revision.expectedUpdatedAt !== undefined && (typeof revision.expectedUpdatedAt !== "number" || !Number.isFinite(revision.expectedUpdatedAt)))) {
        throw new McpSkillsError("Invalid comment revision", 400, "validation_failed");
      }
      const updated = await adapter.appendComment(ref, comment, {
        expectedDigest: revision.expectedDigest as string | undefined,
        expectedUpdatedAt: revision.expectedUpdatedAt as number | undefined,
      });
      const [enriched] = enrichItemsWithBindings(userId, projectId, [updated]);
      res.status(201).json({ item: enriched ?? updated });
    } catch (error) {
      handlePmError(res, error);
    }
  });

  router.post("/wave-check", requireUser, async (req: Request, res: Response) => {
    try {
      const userId = uid(req);
      const projectId = String(req.params.id ?? "");
      const refs = Array.isArray((req.body as { refs?: unknown } | undefined)?.refs)
        ? (req.body as { refs: unknown[] }).refs.map(String)
        : [];
      const ctx = resolveProjectPmContext(userId, projectId);
      const adapter = adapterForRead(ctx);
      if (!adapter) { res.json({ items: [], conflicts: [], githubSyncDisabled: true }); return; }
      const all = activeWorkItems(userId, projectId, await adapter.listItems());
      const wanted = new Set(refs.map((r) => r.trim().toLowerCase()));
      const selected = wanted.size > 0
        ? all.filter((i) => wanted.has(i.ref.toLowerCase()) || wanted.has(i.id.toLowerCase()))
        : all.filter((i) => i.status === "ready");
      res.json({ items: selected, conflicts: detectOwnerFileConflicts(selected) });
    } catch (error) {
      handlePmError(res, error);
    }
  });

  router.post("/bootstrap", requireUser, (req: Request, res: Response) => {
    try {
      const userId = uid(req);
      const projectId = String(req.params.id ?? "");
      const ctx = resolveProjectPmContext(userId, projectId);
      if (!ctx.localRoot) {
        res.status(400).json({ error: { code: "workspace_not_configured", message: "Verified local root required", details: { projectId, missing: "localRoot" } } });
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = previewOrBootstrapProjectPm(ctx.localRoot, {
        mode: body.mode === "github" ? "github" : ctx.config.mode,
        mdRoot: ctx.config.mdRoot,
        roadmapPath: ctx.config.roadmapPath,
        dryRun: body.dryRun === true,
        includeGitHubTemplates: body.includeGitHubTemplates === true,
        projectName: ctx.project.name,
      });
      res.json({ result });
    } catch (error) {
      handlePmError(res, error);
    }
  });

  router.post("/skills/sync", requireUser, (req: Request, res: Response) => {
    try {
      const userId = uid(req);
      const projectId = String(req.params.id ?? "");
      const ctx = resolveProjectPmContext(userId, projectId);
      if (!ctx.localRoot) {
        res.status(400).json({ error: { code: "workspace_not_configured", message: "Verified local root required", details: { projectId, missing: "localRoot" } } });
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const files = previewOrSyncPmSkills(ctx.localRoot, {
        targets: Array.isArray(body.targets) ? (body.targets.map(String) as never) : undefined,
        dryRun: body.dryRun === true,
        overwrite: body.overwrite === true,
      });
      res.json({ files });
    } catch (error) {
      handlePmError(res, error);
    }
  });

  router.post("/intake", requireUser, (req: Request, res: Response) => {
    try {
      const userId = uid(req);
      const projectId = String(req.params.id ?? "");
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = prepareIntakeSession(userId, projectId, {
        initialNotes: typeof body.initialNotes === "string" ? body.initialNotes : undefined,
        hostId: typeof body.hostId === "string" ? body.hostId : undefined,
        sessionId: typeof body.sessionId === "string" ? body.sessionId : undefined,
        provider: typeof body.provider === "string" ? (body.provider as never) : undefined,
      });
      res.status(201).json(result);
    } catch (error) {
      handlePmError(res, error);
    }
  });

  router.post("/items/:ref/start-work", requireUser, async (req: Request, res: Response) => {
    try {
      const userId = uid(req);
      const projectId = String(req.params.id ?? "");
      const ref = String(req.params.ref ?? "");
      const body = (req.body ?? {}) as Record<string, unknown>;
      const mode = body.mode === "worktree" ? "worktree" : "primary";
      const result = await startWorkOnItem(
        userId,
        projectId,
        ref,
        {
          mode,
          operationId: req.header("Idempotency-Key") ||
            (typeof body.operationId === "string" ? body.operationId : undefined),
          workspaceId: typeof body.workspaceId === "string" ? body.workspaceId : undefined,
          baseBranch: typeof body.baseBranch === "string" ? body.baseBranch : undefined,
          branchName: typeof body.branchName === "string" ? body.branchName : undefined,
          provider: typeof body.provider === "string" ? (body.provider as never) : undefined,
          worktreeRootDir: typeof body.worktreeRootDir === "string" ? body.worktreeRootDir : undefined,
        },
        deps,
      );
      res.status(201).json(result);
    } catch (error) {
      handlePmError(res, error);
    }
  });

  router.post("/promote", requireUser, async (req: Request, res: Response) => {
    try {
      const userId = uid(req);
      const projectId = String(req.params.id ?? "");
      const ctx = resolveProjectPmContext(userId, projectId);
      if (!ctx.localRoot) {
        res.status(400).json({ error: { code: "workspace_not_configured", message: "Verified local root required", details: { projectId, missing: "localRoot" } } });
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const githubRepo =
        typeof body.githubRepo === "string" && body.githubRepo.trim()
          ? body.githubRepo.trim()
          : (ctx.config.githubRepo ?? "");
      if (!githubRepo) {
        res.status(400).json({ error: { code: "github_repo_not_configured", message: "githubRepo is required", details: { projectId, missing: "githubRepo" } } });
        return;
      }
      const result = await promoteMarkdownPhaseToGitHub(
        ctx.localRoot,
        {
          projectId,
          issuesPath: ctx.definition?.definition.documentPaths.issues,
          mdRoot: ctx.config.mdRoot,
          roadmapPath: ctx.config.roadmapPath,
          phase: typeof body.phase === "string" && body.phase.trim() ? body.phase.trim() : null,
          githubRepo,
          githubProjectNumber:
            typeof body.githubProjectNumber === "number"
              ? body.githubProjectNumber
              : ctx.config.githubProjectNumber,
          dryRun: body.dryRun !== false,
        },
        { ghRunner: deps.ghRunner },
      );
      res.json({ result });
    } catch (error) {
      handlePmError(res, error);
    }
  });

  router.post("/snapshot", requireUser, async (req: Request, res: Response) => {
    try {
      const userId = uid(req);
      const projectId = String(req.params.id ?? "");
      const ctx = resolveProjectPmContext(userId, projectId);
      if (!ctx.localRoot) {
        res.status(400).json({ error: { code: "workspace_not_configured", message: "Verified local root required", details: { projectId, missing: "localRoot" } } });
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const adapter = adapterForRead(ctx);
      if (!adapter) {
        res.status(409).json({ error: { code: "github_sync_disabled", message: "Enable GitHub board reading first" } });
        return;
      }
      const result = await exportGitHubProgressSnapshot(ctx.localRoot, adapter, {
        phase: typeof body.phase === "string" && body.phase.trim() ? body.phase.trim() : null,
        writePath: typeof body.writePath === "string" && body.writePath.trim() ? body.writePath.trim() : undefined,
        dryRun: body.dryRun !== false,
      });
      res.json({ result });
    } catch (error) {
      handlePmError(res, error);
    }
  });

  return router;
}

export { handlePmCatalogRequest };
export const pmRouter = createPmRouter();
