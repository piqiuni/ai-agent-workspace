import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { inImmediateTransaction } from "../db/core.js";
import { getPmRun } from "../db/pmRuns.js";
import type { ProviderId } from "../contracts.js";
import { getHost, getProject, listWorkspaces, type HostRow, type ProjectRow, type WorkspaceRow } from "../db.js";
import {
  getOrDefaultProjectPmConfig,
  createWorkItemBinding,
  listWorkItemBindings,
  getWorkItemBinding,
} from "../db/pmBindings.js";
import {
  createTaskWorkspace,
  getTaskWorkspace,
  listTaskWorkspaces,
  type TaskWorkspaceRow,
} from "../db/taskWorkspaces.js";
import { createSessionWorktree, type SessionWorktreeResult } from "../git/inspector.js";
import { createSshSessionWorktree } from "../git/worktrees.js";
import { verifiedWorkspaceScopes } from "../hostPathScope.js";
import { McpSkillsError } from "../mcpSkills/fsFence.js";
import { detectOwnerFileConflicts } from "./conflicts.js";
import { redactGitHubOutput, type GhCommandRunner } from "./githubCapabilities.js";
import { GitHubGhAdapter } from "./githubGhAdapter.js";
import { MarkdownTrackerAdapter, slugifyWorkItemTitle } from "./markdownAdapter.js";
import { getProjectDefinitionForResolution } from "./projectDefinition.js";
import type { ProjectDefinitionReadModel } from "./projectDefinitionTypes.js";
import { activeWorkItems, itemArchive, prepareStartRun, recordRunBinding,
  workItemIdentity } from "./runHistory.js";
import { PmRunError, type PmRun } from "./pmRunTypes.js";
import type {
  OwnerFileConflict,
  PhaseSummary,
  ProjectPmConfig,
  ProjectTrackerAdapter,
  WorkItem,
  WorkItemBinding,
  WorkItemRuntimeBindingSummary,
} from "./types.js";

export interface PmWorkspaceContext {
  project: ProjectRow;
  config: ProjectPmConfig;
  definition: ProjectDefinitionReadModel | null;
  workspace: WorkspaceRow | null;
  host: HostRow | null;
  localRoot: string | null;
  workspaceRoot: string | null;
}

export interface PmCouplingDeps {
  ghRunner?: GhCommandRunner;
  createWorktree?: (
    cwd: string,
    options: { branchName?: string; baseBranch?: string; worktreeRootDir?: string },
  ) => Promise<SessionWorktreeResult>;
}

export interface StartWorkInput {
  operationId?: string;
  mode: "primary" | "worktree";
  workspaceId?: string;
  baseBranch?: string;
  branchName?: string;
  provider?: ProviderId;
  worktreeRootDir?: string;
}

export interface StartWorkResult {
  run: PmRun;
  item: WorkItem;
  binding: WorkItemBinding;
  taskWorkspace: TaskWorkspaceRow;
  conflicts: OwnerFileConflict[];
  composerDraft: string;
}

export function sanitizePmErrorMessage(raw: string): string {
  let clean = redactGitHubOutput(raw);
  const home = os.homedir();
  if (home && home.length > 2) {
    clean = clean.split(home).join("~");
  }
  return clean;
}

export function resolveProjectPmContext(
  userId: string,
  projectId: string,
  preferredWorkspaceId?: string,
): PmWorkspaceContext {
  const project = getProject(userId, projectId);
  if (!project) {
    throw new McpSkillsError(`Project not found: ${projectId}`, 404, "not_found");
  }
  const storedConfig = getOrDefaultProjectPmConfig(userId, projectId);
  const definition =
    storedConfig.mode === "markdown"
      ? getProjectDefinitionForResolution(userId, projectId)
      : null;
  const projectWorkspaces = listWorkspaces(userId, projectId);

  const definitionWorkspace =
    definition
      ? projectWorkspaces.find((ws) => ws.id === definition.workspaceId) ?? null
      : null;
  let workspace: WorkspaceRow | null = definitionWorkspace;
  if (preferredWorkspaceId) {
    workspace = projectWorkspaces.find((ws) => ws.id === preferredWorkspaceId) ?? null;
  }
  if (!workspace && storedConfig.mode === "github") {
    workspace =
      projectWorkspaces.find((ws) => ws.kind === "checkout") ??
      projectWorkspaces[0] ??
      null;
  }

  const host = workspace ? getHost(userId, workspace.hostId) : null;
  let localRoot: string | null = null;
  let workspaceRoot: string | null = null;
  if (definitionWorkspace) {
    const definitionHost = getHost(userId, definitionWorkspace.hostId);
    if (definitionHost?.config.kind === "local" && definitionHost.config.enabled !== false) {
      const scopes = verifiedWorkspaceScopes(userId, definitionHost);
      const matched = scopes.find((s) => s.workspaceId === definitionWorkspace.id);
      localRoot = matched ? path.resolve(matched.root) : null;
    }
  }
  if (workspace && host?.config.kind === "local" && host.config.enabled !== false) {
    const scopes = verifiedWorkspaceScopes(userId, host);
    const matched = scopes.find((s) => s.workspaceId === workspace.id);
    workspaceRoot = matched ? path.resolve(matched.root) : path.resolve(workspace.cwd);
  }

  let config = storedConfig;
  if (definition) {
    config = {
      ...storedConfig,
      roadmapPath: definition.definition.documentPaths.roadmap,
    };
    const issuesPath = definition.definition.documentPaths.issues.replace(/\\/g, "/");
    const parts = issuesPath.split("/");
    if (parts.at(-1) === "issues") {
      config.mdRoot = parts.slice(0, -1).join("/") || ".";
    }
  }

  return {
    project,
    config,
    definition,
    workspace,
    host,
    localRoot,
    workspaceRoot,
  };
}

export class PmUnconfiguredError extends McpSkillsError {
  readonly details: Record<string, unknown>;

  constructor(
    message: string,
    code: "workspace_not_configured" | "github_repo_not_configured" | "pm_unconfigured",
    details: Record<string, unknown> = {},
  ) {
    super(message, 400, code);
    this.name = "PmUnconfiguredError";
    this.details = details;
  }
}

export function createAdapterForContext(
  ctx: PmWorkspaceContext,
  deps: PmCouplingDeps = {},
): ProjectTrackerAdapter {
  if (ctx.config.mode === "github") {
    if (!ctx.config.githubRepo) {
      throw new PmUnconfiguredError(
        "Configure githubRepo before accessing GitHub PM mode",
        "github_repo_not_configured",
        { projectId: ctx.project.id, mode: "github", missing: "githubRepo" },
      );
    }
    return new GitHubGhAdapter({
      githubRepo: ctx.config.githubRepo,
      githubProjectNumber: ctx.config.githubProjectNumber,
      runner: deps.ghRunner,
    });
  }

  if (!ctx.localRoot) {
    throw new PmUnconfiguredError(
      "Local workspace root is required for Markdown PM mode",
      "workspace_not_configured",
      { projectId: ctx.project.id, mode: "markdown", missing: "localRoot" },
    );
  }

  return new MarkdownTrackerAdapter(ctx.localRoot, {
    mdRoot: ctx.config.mdRoot,
    issuesPath: ctx.definition?.definition.documentPaths.issues,
    roadmapPath: ctx.config.roadmapPath,
  });
}

export function renderBranchName(template: string, item: WorkItem): string {
  const safeId = item.id.toLowerCase().replace(/[^a-z0-9_-]+/g, "");
  const safeRef = item.ref.toLowerCase().replace(/[^a-z0-9_-]+/g, "");
  const slug = slugifyWorkItemTitle(item.title);
  const rendered = template
    .replace(/\{id\}/g, safeId || "task")
    .replace(/\{ref\}/g, safeRef || safeId || "task")
    .replace(/\{slug\}/g, slug);
  return rendered
    .replace(/[^a-zA-Z0-9/_-]+/g, "-")
    .replace(/^\/+|\/+$/g, "")
    .replace(/-+/g, "-") || `feat/${slug}`;
}

export function buildComposerDraft(item: WorkItem): string {
  const lines = [
    `Implement **${item.ref}: ${item.title}**`,
    item.phase ? `- Phase: ${item.phase}` : "",
    item.ownerFiles.length > 0 ? `- Owner Files: ${item.ownerFiles.join(", ")}` : "",
    "",
    item.body.trim(),
  ].filter((line, idx, arr) => !(line === "" && arr[idx - 1] === ""));
  if (item.dod.length > 0 && !/##\s*(Acceptance|DoD)/i.test(item.body)) {
    lines.push("", "## Definition of Done");
    for (const check of item.dod) {
      lines.push(`- [${check.checked ? "x" : " "}] ${check.text}`);
    }
  }
  return lines.join("\n").trim();
}

export function buildIntakePrompt(projectName: string, initialNotes?: string): string {
  const base = [
    `Use \`sovrel-pm-plan\` to scope a concrete, bounded work item for **${projectName}**.`,
    "Identify explicit non-goals, ownerFiles paths/globs, dependencies, and verifiable DoD checks.",
    "Finish by emitting a fenced `sovrel-issue-draft` block so Sovrel can create the tracked issue.",
  ];
  if (initialNotes?.trim()) {
    base.push("", "Context / Notes:", initialNotes.trim());
  }
  return base.join("\n");
}

export function enrichItemsWithBindings(
  userId: string,
  projectId: string,
  items: readonly WorkItem[],
  includeArchived = true,
): WorkItem[] {
  const bindings = listWorkItemBindings(userId, { projectId });
  const byRef = new Map<string, WorkItemRuntimeBindingSummary[]>();
  for (const b of bindings) {
    const key = b.workItemRef.toLowerCase();
    const list = byRef.get(key) ?? [];
    list.push({
      id: b.id,
      role: b.role,
      taskWorkspaceId: b.taskWorkspaceId,
      hostId: b.hostId,
      sessionId: b.sessionId,
      provider: b.provider,
      branch: b.branch,
    });
    byRef.set(key, list);
  }
  const visible = includeArchived ? items : activeWorkItems(userId, projectId, [...items]);
  return visible.map((item) => ({
    ...item,
    bindings: byRef.get(item.ref.toLowerCase()) ?? byRef.get(item.id.toLowerCase()) ?? [],
  }));
}

export function enrichPhasesWithBindings(
  userId: string,
  projectId: string,
  phases: readonly PhaseSummary[],
): PhaseSummary[] {
  return phases.map((phase) => {
    const items = enrichItemsWithBindings(userId, projectId, phase.items, false);
    return { ...phase, items, total: items.length,
      done: items.filter((item) => item.status === "done").length,
      inProgress: items.filter((item) => item.status === "in_progress").length,
      ready: items.filter((item) => item.status === "ready").length,
      blocked: items.filter((item) => item.status === "blocked").length };
  });
}

export function prepareIntakeSession(
  userId: string,
  projectId: string,
  input: {
    initialNotes?: string;
    hostId?: string | null;
    sessionId?: string | null;
    provider?: ProviderId | null;
  } = {},
): { binding: WorkItemBinding; intakePrompt: string } {
  const ctx = resolveProjectPmContext(userId, projectId);
  const binding = createWorkItemBinding({
    userId,
    projectId,
    workItemRef: "pending-intake",
    role: "intake",
    hostId: input.hostId ?? ctx.workspace?.hostId ?? null,
    sessionId: input.sessionId ?? null,
    provider: input.provider ?? null,
  });
  return {
    binding,
    intakePrompt: buildIntakePrompt(ctx.project.name, input.initialNotes),
  };
}

export async function startWorkOnItem(
  userId: string,
  projectId: string,
  ref: string,
  input: StartWorkInput,
  deps: PmCouplingDeps = {},
): Promise<StartWorkResult> {
  const ctx = resolveProjectPmContext(userId, projectId, input.workspaceId);
  if (!ctx.workspace || !ctx.host) {
    throw new PmUnconfiguredError(
      "Project has no verified workspace or online Host attached",
      "workspace_not_configured",
      { projectId: ctx.project.id, missing: "workspace" },
    );
  }

  const adapter = createAdapterForContext(ctx, deps);
  const item = await adapter.getItem(ref);
  if (!item) {
    throw new McpSkillsError(`WorkItem not found: ${ref}`, 404, "not_found");
  }
  if (itemArchive(userId, projectId, item.ref).state === "archived") {
    throw new PmRunError("Restore the archived WorkItem before starting work", 409, "work_item_archived");
  }

  const allItems = await adapter.listItems();
  const activePeers = allItems.filter(
    (other) =>
      other.ref !== item.ref &&
      (other.status === "ready" || other.status === "in_progress" || other.status === "review"),
  ).filter((other) => itemArchive(userId, projectId, other.ref).state === "active");
  const conflicts =
    item.ownerFiles.length > 0 ? detectOwnerFileConflicts([item, ...activePeers]) : [];

  const operationId = input.operationId ?? `start-work_${crypto.randomUUID()}`;
  const prepared = prepareStartRun(userId, workItemIdentity(userId, projectId, item.ref), {
    operationId, role: input.mode, workspaceId: ctx.workspace.id,
    hostId: ctx.host.id, provider: input.provider ?? null,
  }, {
    ref: item.ref, mode: input.mode, workspaceId: ctx.workspace.id,
    provider: input.provider ?? null, branchName: input.branchName ?? null,
    baseBranch: input.baseBranch ?? null, worktreeRootDir: input.worktreeRootDir ?? null,
  });
  if (!prepared.created) {
    const binding = prepared.run.legacyBindingId
      ? getWorkItemBinding(userId, prepared.run.legacyBindingId) : null;
    const taskWorkspace = prepared.run.taskWorkspaceId
      ? getTaskWorkspace(userId, prepared.run.taskWorkspaceId) : null;
    if (binding && taskWorkspace) {
      return { item, binding, taskWorkspace, conflicts,
        composerDraft: buildComposerDraft(item), run: prepared.run };
    }
    throw new PmRunError("Earlier start-work outcome requires reconciliation; no operation was replayed",
      409, "operation_outcome_unknown", operationId, { runId: prepared.run.id });
  }
  try {
  let worktreeResult: SessionWorktreeResult | null = null;
  if (input.mode === "worktree") {
    const branchName = input.branchName?.trim() || renderBranchName(ctx.config.branchTemplate, item);
    if (ctx.host.config.kind === "local") {
      const rootDir = ctx.workspaceRoot ?? ctx.workspace.cwd;
      const runCreate = deps.createWorktree ?? createSessionWorktree;
      worktreeResult = await runCreate(rootDir, {
        branchName,
        baseBranch: input.baseBranch,
        worktreeRootDir: input.worktreeRootDir ?? ctx.config.worktreeRoot ?? undefined,
      });
    } else if (ctx.host.config.kind === "ssh") {
      worktreeResult = await createSshSessionWorktree(ctx.host, ctx.workspace.cwd, {
        branchName,
        baseBranch: input.baseBranch,
      });
    } else {
      throw new McpSkillsError(
        `Worktree creation unsupported for host kind: ${ctx.host.config.kind}`,
        400,
        "validation_failed",
      );
    }
  }

  const host = ctx.host;
  const workspace = ctx.workspace;
  return inImmediateTransaction(() => {
  let taskWorkspace: TaskWorkspaceRow | null = null;
  if (input.mode === "primary") {
    const existingList = listTaskWorkspaces(userId, { hostId: host.id });
    taskWorkspace =
      existingList.find(
        (tw) => tw.projectCwd === ctx.workspace!.cwd && !tw.worktreePath && !tw.archived,
      ) ?? null;
  }

  if (!taskWorkspace) {
    taskWorkspace = createTaskWorkspace({
      userId,
      hostId: host.id,
      projectCwd: workspace.cwd,
      title: `${item.ref} ${item.title}`.slice(0, 140),
      branchName: worktreeResult?.branch ?? workspace.branch ?? null,
      worktreePath: worktreeResult?.worktreePath ?? null,
      tags: ["pm", item.ref],
    });
  }

  const binding = createWorkItemBinding({
    userId,
    projectId,
    workItemRef: item.ref,
    role: input.mode,
    taskWorkspaceId: taskWorkspace.id,
    hostId: host.id,
    provider: input.provider ?? null,
    externalRef: item.githubIssue ?? null,
    branch: worktreeResult?.branch ?? null,
    worktreePath: worktreeResult?.worktreePath ?? null,
  });

  return {
    item,
    binding,
    taskWorkspace,
    conflicts,
    composerDraft: buildComposerDraft(item),
    run: recordRunBinding(userId, prepared.run, binding),
  };
  });
  } catch (cause) {
    // A rejected transport may have created the worktree. Keep the durable
    // prepared Run unknown and require reconciliation instead of a write replay.
    const run = getPmRun(userId, projectId, prepared.run.id);
    throw new PmRunError("Start-work outcome is unknown; inspect the Run before creating another",
      409, "operation_outcome_unknown", operationId, { runId: run?.id ?? prepared.run.id,
        causeCode: cause instanceof PmRunError ? cause.code : "start_work_unsettled" });
  }
}
