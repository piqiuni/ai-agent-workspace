import crypto from "node:crypto";
import fs from "node:fs";
import type { ProviderId } from "../contracts.js";
import { PROVIDER_IDS } from "../contracts.js";
import { getHost, getWorkspace } from "../db/hosts.js";
import { getProject } from "../db/projects.js";
import { getOrDefaultProjectPmConfig, listWorkItemBindings } from "../db/pmBindings.js";
import { getTaskWorkspace } from "../db/taskWorkspaces.js";
import { listHostEvents } from "../db/hostEvents.js";
import { db, inImmediateTransaction } from "../db/core.js";
import { appendPmRunEvent, getPmRun, listPmRunEvents, listPmRuns, preparePmRun,
  getWorkItemArchive, setWorkItemArchived } from "../db/pmRuns.js";
import { observedConnectionFor } from "../hub.js";
import { agentHostState } from "../agents.js";
import { PmRunError, type PmRun, type PmRunView, type PmRunState,
  type PmWorkItemIdentity } from "./pmRunTypes.js";
import type { BindingRole, WorkItemBinding } from "./types.js";

export function assertRunProject(userId: string, projectId: string): void {
  if (!getProject(userId, projectId)) throw new PmRunError("Project not found", 404, "not_found");
}

export function workItemIdentity(
  userId: string, projectId: string, ref: string,
): PmWorkItemIdentity {
  const config = getOrDefaultProjectPmConfig(userId, projectId);
  const trackerInstanceId = config.mode === "github"
    ? `github:${config.githubRepo?.toLowerCase() ?? ""}` : "markdown";
  const nativeRef = ref.trim();
  if (!nativeRef || nativeRef.length > 1024) {
    throw new PmRunError("A bounded WorkItem reference is required", 400, "validation_failed");
  }
  return { projectId, trackerInstanceId, nativeRef,
    canonicalRef: `sovrel-ref:v1:${JSON.stringify([projectId, "work-item", trackerInstanceId, nativeRef])}` };
}

export function newRunSnapshot(
  identity: PmWorkItemIdentity,
  input: { operationId: string; role: BindingRole; workspaceId: string | null;
    hostId: string | null; provider: ProviderId | null },
): PmRun {
  return { ...identity, ...input, id: `run_${crypto.randomUUID()}`, legacyBindingId: null,
    taskWorkspaceId: null, sessionId: null, branch: null, worktreePath: null,
    createdAt: Date.now(), startedAt: null, endedAt: null,
    state: "outcome_unknown", revision: 0, source: "run" };
}

export function prepareStartRun(
  userId: string, identity: PmWorkItemIdentity,
  input: Parameters<typeof newRunSnapshot>[1], request: unknown,
): { run: PmRun; created: boolean } {
  assertRunProject(userId, identity.projectId);
  if (!/^[A-Za-z0-9._:-]{1,160}$/.test(input.operationId)) {
    throw new PmRunError("Invalid operation ID", 400, "validation_failed");
  }
  if (input.provider && !PROVIDER_IDS.includes(input.provider)) {
    throw new PmRunError("Unknown provider", 400, "validation_failed");
  }
  const digest = crypto.createHash("sha256").update(JSON.stringify(request)).digest("hex");
  return preparePmRun(userId, newRunSnapshot(identity, input), digest);
}

export function recordRunBinding(userId: string, run: PmRun, binding: WorkItemBinding): PmRun {
  appendPmRunEvent(userId, run.projectId, run.id, {
    sourceEventId: `binding:${binding.id}`, kind: "binding", state: "queued",
    at: binding.createdAt, source: "hub:start-work",
    patch: { legacyBindingId: binding.id, taskWorkspaceId: binding.taskWorkspaceId,
      hostId: binding.hostId, provider: binding.provider, sessionId: binding.sessionId,
      branch: binding.branch, worktreePath: binding.worktreePath },
  });
  return getPmRun(userId, run.projectId, run.id)!;
}

function legacyRun(userId: string, binding: WorkItemBinding): PmRun {
  const id = `run_${crypto.createHash("sha256").update(binding.id).digest("hex").slice(0, 32)}`;
  return { ...newRunSnapshot(workItemIdentity(userId, binding.projectId, binding.workItemRef), {
    operationId: `legacy:${binding.id}`, role: binding.role, workspaceId: null,
    hostId: binding.hostId, provider: binding.provider,
  }), id, legacyBindingId: binding.id, taskWorkspaceId: binding.taskWorkspaceId,
    sessionId: binding.sessionId, branch: binding.branch, worktreePath: binding.worktreePath,
    createdAt: binding.createdAt, state: "outcome_unknown", source: "legacy-binding" };
}

function viewRun(userId: string, run: PmRun): PmRunView {
  const host = run.hostId ? getHost(userId, run.hostId) : null;
  let availability: PmRunView["availability"] = "unknown";
  if (host && host.config.enabled !== false) {
    const connection = observedConnectionFor(userId, host.id);
    if (host.config.kind === "agent") {
      availability = agentHostState(userId, host.id).state === "online" ? "reachable" : "offline";
    } else if (connection) {
      availability = connection.state.status === "online" ? "reachable"
        : ["offline", "auth-required"].includes(connection.state.status) ? "offline" : "unknown";
    } else {
      const event = listHostEvents(userId, { hostId: host.id, limit: 1 })[0];
      if (event && event.status !== "online") availability = "offline";
    }
  }
  let worktreeValidity: PmRunView["worktreeValidity"] = run.worktreePath ? "unknown" : "not_applicable";
  if (run.worktreePath && host?.config.kind === "local") {
    try {
      worktreeValidity = fs.statSync(run.worktreePath).isDirectory() ? "valid" : "missing";
    } catch (error) {
      worktreeValidity = ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")
        ? "missing" : "unknown";
    }
  }
  const workspaceValidity: PmRunView["workspaceValidity"] = run.taskWorkspaceId
    ? getTaskWorkspace(userId, run.taskWorkspaceId) ? "valid" : "missing" : "unknown";
  const active = ["running", "waiting_approval", "blocked"].includes(run.state);
  const state = active && availability !== "reachable"
    ? availability === "offline" ? "disconnected" : "outcome_unknown" : run.state;
  return { ...run, state, availability, worktreeValidity, workspaceValidity };
}

export function listRunHistory(userId: string, projectId: string, ref?: string): PmRunView[] {
  assertRunProject(userId, projectId);
  const runs = listPmRuns(userId, projectId);
  const migrated = new Set(runs.map((run) => run.legacyBindingId).filter(Boolean));
  const legacy = listWorkItemBindings(userId, { projectId })
    .filter((binding) => !migrated.has(binding.id) && binding.workItemRef !== "pending-intake")
    .map((binding) => legacyRun(userId, binding));
  return [...runs, ...legacy].filter((run) => !ref || run.nativeRef === ref)
    .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
    .map((run) => viewRun(userId, run));
}

export function getRunHistory(userId: string, projectId: string, runId: string) {
  const run = listRunHistory(userId, projectId).find((candidate) => candidate.id === runId);
  if (!run) throw new PmRunError("Run not found", 404, "not_found");
  return { run, events: run.source === "run" ? listPmRunEvents(userId, projectId, run.id) : [] };
}

function requireStoredRun(userId: string, projectId: string, runId: string): PmRun {
  assertRunProject(userId, projectId);
  const run = getPmRun(userId, projectId, runId);
  if (!run) throw new PmRunError("Stored Run not found; legacy bindings are read only", 404, "not_found");
  return run;
}

export function associateRunSession(
  userId: string, projectId: string, runId: string,
  input: { taskWorkspaceId: string; hostId: string; provider: ProviderId; sessionId: string },
): PmRunView {
  return inImmediateTransaction(() => {
    const run = requireStoredRun(userId, projectId, runId);
    const tw = getTaskWorkspace(userId, input.taskWorkspaceId);
    const workspace = run.workspaceId ? getWorkspace(userId, run.workspaceId) : null;
    if (!tw || !workspace || workspace.projectId !== projectId ||
        workspace.hostId !== input.hostId || tw.hostId !== input.hostId ||
        tw.projectCwd !== workspace.cwd || run.taskWorkspaceId !== tw.id ||
        run.hostId !== input.hostId ||
        (run.provider !== null && run.provider !== input.provider)) {
      throw new PmRunError("Session workspace must belong to the Run's project", 409, "project_mismatch");
    }
    if (!tw.sessions.some((session) => session.hostId === input.hostId &&
      session.sessionId === input.sessionId && session.provider === input.provider)) {
      throw new PmRunError("Session is not registered with the task workspace", 409, "session_unbound");
    }
    if (run.sessionId) {
      if (run.sessionId === input.sessionId && run.provider === input.provider) return viewRun(userId, run);
      throw new PmRunError("Run session identity is immutable; create a new Run", 409, "revision_conflict");
    }
    appendPmRunEvent(userId, projectId, run.id, {
      sourceEventId: `session:${JSON.stringify([input.hostId, input.provider, input.sessionId])}`,
      kind: "session", state: run.state, at: Date.now(), source: "hub:session-association",
      patch: { sessionId: input.sessionId, provider: input.provider },
    }, run.revision);
    return viewRun(userId, getPmRun(userId, projectId, run.id)!);
  });
}

/** Reconcile only authenticated Hub observations; browser-provided states are never evidence. */
export function reconcileRun(userId: string, projectId: string, runId: string, turnId: string): PmRunView {
  const run = requireStoredRun(userId, projectId, runId);
  if (run.provider !== "codex" || !run.hostId || !run.sessionId || !turnId) {
    throw new PmRunError("An associated Codex session and explicit turn ID are required",
      409, "evidence_unavailable", run.operationId);
  }
  const row = db.prepare(`SELECT * FROM turn_activity
    WHERE user_id = ? AND host_id = ? AND thread_id = ? AND turn_id = ?
  `).get(userId, run.hostId, run.sessionId, turnId) as {
    status: string; started_at: number | null; ended_at: number | null; updated_at: number;
  } | undefined;
  if (!row || row.started_at === null || row.started_at < run.createdAt) {
    throw new PmRunError("No matching execution evidence after Run creation", 409,
      "evidence_unavailable", run.operationId);
  }
  const events = listPmRunEvents(userId, projectId, run.id);
  const execution = events.filter((event) => event.kind === "execution");
  if (execution.some((event) => event.source !== `turn:${turnId}`)) {
    throw new PmRunError("Run already references another execution", 409, "revision_conflict");
  }
  const state: PmRunState = row.status === "running" ? "running"
    : row.status === "completed" ? "completed"
    : row.status === "failed" ? "failed"
    : row.status === "outcome_unknown" ? "outcome_unknown" : "blocked";
  const eventId = `turn:${turnId}:${row.status}:${row.updated_at}`;
  if (!events.some((event) => event.sourceEventId === eventId)) {
    if (["failed", "completed"].includes(run.state)) return viewRun(userId, run);
    appendPmRunEvent(userId, projectId, run.id, {
      sourceEventId: eventId, kind: "execution", state, at: row.updated_at,
      source: `turn:${turnId}`, patch: { startedAt: row.started_at, endedAt: row.ended_at },
    }, run.revision);
  }
  return viewRun(userId, getPmRun(userId, projectId, run.id)!);
}

export function itemArchive(userId: string, projectId: string, ref: string) {
  assertRunProject(userId, projectId);
  return getWorkItemArchive(userId, workItemIdentity(userId, projectId, ref));
}

export function archiveItem(
  userId: string, projectId: string, ref: string, archived: boolean, reason: string | null,
) {
  assertRunProject(userId, projectId);
  if (reason && reason.length > 500) {
    throw new PmRunError("Archive reason exceeds 500 characters", 400, "validation_failed");
  }
  return setWorkItemArchived(userId, workItemIdentity(userId, projectId, ref), archived, reason);
}

export function activeWorkItems<T extends { ref: string }>(
  userId: string, projectId: string, items: T[],
): T[] {
  return items.filter((item) => itemArchive(userId, projectId, item.ref).state === "active");
}
