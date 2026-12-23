import { createHash } from "node:crypto";
import { redactDiffText } from "../../delegation/workerDiff/types.js";
import {
  db,
  getDelegation,
  getDelegationRun,
  getDelegationRuntimeRun,
  listDelegationQueueExecutionStatuses,
  listDelegations,
  listDelegationRuns,
  listDelegationRuntimeRuns,
  listHostEvents,
  listHosts,
  listProjects,
  listQueuedMessageIntents,
  listTurnActivity,
  listTurnFailures,
  listWorkspaces,
  type HostRow,
  type WorkspaceRow,
} from "../../db.js";
import { listServices } from "../../services.js";
import {
  pendingRequestsSnapshotFor,
} from "../../hub.js";
import { classifyServerRequest } from "../../requestInventory.js";
import { cachedSummary } from "../../sessions.js";
import { projectDelegationSources } from "../../sessionRelations.js";
import { discoverIndexedSessions } from "../../sessionIndex.js";
import { sanitizeAgySwarmSummary } from "../../agySwarm/firewall.js";
import { projectDelegationQueue } from "../../delegationQueue.js";
import { availabilityForHost } from "../../routes/tasks.js";
import {
  parseConversationIdentityKey,
} from "../../contracts.js";
import {
  parseTaskId,
  projectTasks,
  type HostAvailabilityEvidence,
  type TaskItem,
  type TaskPendingApproval,
} from "../../taskProjection.js";
import type {
  MediaRef,
  TranscriptItem,
  TranscriptTurn,
} from "../../sessions/types.js";
import {
  createGatewayMobileSessionSource,
  type GatewayMobileSessionSource,
} from "../protocol/gatewaySessionSource.js";
import {
  gatewaySessionId,
  mobileSessionStatus,
} from "../protocol/sessionProjection.js";
import { projectRunsTask } from "./projection.js";
import {
  GatewayMobileRunsSourceError,
  type MobileRunsSource,
  type MobileRunsSourceArtifact,
  type MobileRunsSourceArtifacts,
  type MobileRunsSourceChange,
  type MobileRunsSourceData,
  type MobileRunsSourceDelegation,
  type MobileRunsSourceService,
  type MobileRunsSourceSwarm,
} from "./types.js";

interface ReadOnlyMediaRef {
  readonly token: string;
  readonly userId: string;
  readonly hostId: string;
  readonly mime: string | null;
  readonly name: string | null;
  readonly size: number | null;
  readonly expiresAt: number;
}

interface MediaReferenceLookup {
  readonly status: "found" | "missing" | "unavailable";
  readonly row: ReadOnlyMediaRef | null;
}

const MAX_DIFF_FILES = 400;
const MAX_DIFF_TEXT_BYTES = 128 * 1024;
const MAX_TRANSCRIPT_TURNS = 500;
const MAX_ARTIFACT_REFS = 32;
const SAFE_ARTIFACT_REF = /^[A-Za-z0-9._:@-]{1,200}$/;
const SAFE_MEDIA_TOKEN = /^[A-Za-z0-9_-]{12,128}$/;

function hash(value: string, length = 16): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, length);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function workspaceLabel(
  workspace: WorkspaceRow | undefined,
  projects: ReadonlyMap<string, string>,
  fallback: string,
): string {
  if (!workspace) return fallback;
  const projectName = workspace.projectId ? projects.get(workspace.projectId) : undefined;
  if (projectName?.trim()) return projectName.trim();
  const branch = workspace.branch?.replace(/^refs\/heads\//, "").trim();
  if (branch) return branch;
  const segments = workspace.cwd.split(/[\\/]/).filter(Boolean);
  return segments.at(-1) ?? fallback;
}

function normalizePathForMatch(value: string): string {
  return value.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

function workspaceForTask(
  userId: string,
  task: TaskItem,
  workspaces: readonly WorkspaceRow[],
  projects: ReadonlyMap<string, string>,
): WorkspaceRow | undefined {
  const conversation = parseConversationIdentityKey(
    task.conversationId ?? task.sourceConversationId ?? "",
  );
  if (conversation) {
    const summary = cachedSummary(conversation.hostId, conversation.nativeId);
    if (summary?.cwd) {
      const normalized = normalizePathForMatch(summary.cwd);
      const match = workspaces.find(
        (workspace) =>
          workspace.hostId === conversation.hostId &&
          normalizePathForMatch(workspace.cwd) === normalized,
      );
      if (match) return match;
    }
  }
  if (task.kind === "delegation_run") {
    const parsed = parseTaskId(task.id);
    const delegationId = parsed?.parts[1];
    if (delegationId) {
      const delegation = getDelegation(userId, delegationId);
      const target = delegation
        ? workspaces.find(
            (workspace) =>
              workspace.hostId === delegation.targetHostId &&
              workspace.id === delegation.targetWorkspaceId,
          )
        : undefined;
      if (target) return target;
    }
  }
  return undefined;
}

function collectTaskItems(
  userId: string,
  now: number,
  hosts = listHosts(userId),
): TaskItem[] {
  const hostMap = new Map(hosts.map((host) => [host.id, host]));
  const availability = new Map<string, HostAvailabilityEvidence>(
    hosts.map((host) => [host.id, availabilityForHost(userId, host, now)]),
  );
  const pendingApprovals: TaskPendingApproval[] = hosts.flatMap((host) =>
    pendingRequestsSnapshotFor(userId, host.id).requests.flatMap((request) => {
      if (classifyServerRequest(request.method) !== "approval") return [];
      const threadId =
        typeof request.params.threadId === "string" ? request.params.threadId : "";
      const turnId =
        typeof request.params.turnId === "string" ? request.params.turnId : "";
      if (!threadId || !turnId) return [];
      return [{
        userId,
        hostId: host.id,
        requestId: String(request.id),
        threadId,
        turnId,
        at: request.at,
      }];
    }),
  );
  return projectTasks({
    userId,
    hosts,
    availability,
    turnActivity: hosts.flatMap((host) =>
      listTurnActivity(userId, { hostId: host.id, limit: 500 }),
    ),
    turnFailures: hosts.flatMap((host) =>
      listTurnFailures(userId, { hostId: host.id, limit: 200 }),
    ),
    queuedMessages: listQueuedMessageIntents(userId, {
      limit: 1_000,
      readOnly: true,
    }),
    pendingApprovals,
    delegationRuns: listDelegationRuntimeRuns(userId),
    delegationSources: projectDelegationSources(
      userId,
      listDelegations(userId),
      hostMap,
    ),
    titleForThread: (hostId, threadId) => cachedSummary(hostId, threadId)?.title ?? null,
  });
}

function collectDelegations(
  userId: string,
  hosts: readonly HostRow[],
  workspaces: readonly WorkspaceRow[],
  projects: ReadonlyMap<string, string>,
  now: number,
): MobileRunsSourceDelegation[] {
  const plans = listDelegations(userId);
  const queue = projectDelegationQueue(
    plans,
    listDelegationQueueExecutionStatuses(userId),
    now,
  );
  const queueById = new Map(queue.entries.map((entry) => [entry.delegationId, entry]));
  const latestRuntime = new Map<string, ReturnType<typeof listDelegationRuntimeRuns>[number]>();
  for (const run of listDelegationRuntimeRuns(userId)) {
    if (!latestRuntime.has(run.delegationId)) latestRuntime.set(run.delegationId, run);
  }
  const latestLegacy = new Map<string, ReturnType<typeof listDelegationRuns>[number]>();
  for (const run of listDelegationRuns(userId)) {
    if (!latestLegacy.has(run.delegationId)) latestLegacy.set(run.delegationId, run);
  }
  const hostById = new Map(hosts.map((host) => [host.id, host]));
  const workspaceById = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
  return plans.map((plan) => {
    const runtime = latestRuntime.get(plan.id);
    const legacy = latestLegacy.get(plan.id);
    const queueEntry = queueById.get(plan.id);
    const host = hostById.get(plan.targetHostId);
    const workspace = workspaceById.get(plan.targetWorkspaceId);
    const summary = runtime?.result?.summary ?? null;
    const summaryStatus =
      summary
        ? "available"
        : runtime?.state === "failed" || runtime?.state === "outcome_unknown"
          ? "unavailable"
          : "not_generated";
    return {
      id: plan.id,
      title: null,
      sourceAgentName: plan.sourceAgentName,
      targetProvider: plan.targetProviderId,
      targetHostId: plan.targetHostId,
      targetHostName: host?.config.name ?? "Host",
      targetWorkspaceLabel: workspaceLabel(workspace, projects, "Workspace"),
      permission: plan.permission,
      planState:
        plan.status === "planned" && plan.expiresAt <= now ? "expired" : plan.status,
      queueState: queueEntry?.queueState ?? "unknown",
      executionState: runtime?.state ?? legacy?.status ?? null,
      executionId: runtime?.executionId ?? null,
      round: null,
      summaryStatus,
      summaryText: summary,
      changedFileCount:
        runtime?.result?.changedFiles.length ?? legacy?.changedFiles.length ?? 0,
      testCount: plan.acceptanceCommands.length,
      blockedByDependencies: queueEntry?.blockedByDependencies.length ?? 0,
      updatedAt: Math.max(
        plan.updatedAt,
        runtime?.updatedAt ?? 0,
        legacy?.updatedAt ?? 0,
      ),
    };
  });
}

function swarmStatus(value: string): string {
  const status = mobileSessionStatus(value);
  return status === "outcome-unknown" ? "unknown" : status;
}

async function collectSwarms(
  userId: string,
  hosts: readonly HostRow[],
  workspaces: readonly WorkspaceRow[],
  projects: ReadonlyMap<string, string>,
  signal: AbortSignal,
): Promise<{
  readonly swarms: readonly MobileRunsSourceSwarm[];
  readonly capability: "supported" | "unknown";
}> {
  signal.throwIfAborted();
  if (hosts.length === 0 || workspaces.length === 0) {
    return { swarms: Object.freeze([]), capability: "supported" };
  }
  try {
    const discovery = await discoverIndexedSessions(userId, {
      providers: ["agy"],
      hosts: [...hosts],
      workspaces: [...workspaces],
      query: "",
      archiveFilter: "0",
      statusFilter: "",
      projectFilter: "",
      ephemeralFilter: "exclude",
      limit: MAX_TRANSCRIPT_TURNS,
      signal,
    });
    signal.throwIfAborted();
    const workspaceById = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
    const swarms: MobileRunsSourceSwarm[] = [];
    for (const session of discovery.sessions) {
      if (session.provider !== "agy" || !session.workspaceId) continue;
      const rawSummary = (session as Record<string, unknown>).swarmSummary;
      const summary = sanitizeAgySwarmSummary(rawSummary);
      if (!summary) continue;
      const workspace = workspaceById.get(session.workspaceId);
      swarms.push({
        conversationId: gatewaySessionId(session.hostId, "agy", session.nativeId),
        sessionStatus: swarmStatus(session.status),
        title: summary.title,
        hostName: session.hostName,
        workspaceLabel: workspaceLabel(workspace, projects, "Workspace"),
        activeCount: summary.activeCount,
        waitingCount: summary.waitingCount,
        stoppedCount: summary.stoppedCount,
        killedCount: summary.killedCount,
        totalMembers: summary.totalMembers,
        boardHeadSeq: summary.boardHeadSeq,
        planDone: summary.planDone,
        planTotal: summary.planTotal,
        updatedAt: summary.updatedAt,
        members: Object.freeze([]),
      });
    }
    return {
      swarms: Object.freeze(swarms),
      capability: discovery.warnings.length > 0 ? "unknown" : "supported",
    };
  } catch (error) {
    if (signal.aborted) throw error;
    return { swarms: Object.freeze([]), capability: "unknown" };
  }
}

function readMediaReference(token: string): MediaReferenceLookup {
  try {
    const row = db
      .prepare(
        `SELECT token, user_id, host_id, mime, name, size, expires_at
         FROM media_refs WHERE token = ?`,
      )
      .get(token) as Record<string, unknown> | undefined;
    if (!row) return { status: "missing", row: null };
    return {
      status: "found",
      row: {
        token: String(row.token),
        userId: String(row.user_id),
        hostId: String(row.host_id),
        mime: row.mime == null ? null : String(row.mime),
        name: row.name == null ? null : String(row.name),
        size: row.size == null ? null : Number(row.size),
        expiresAt: Number(row.expires_at),
      },
    };
  } catch {
    return { status: "unavailable", row: null };
  }
}

function countPatchLines(patch: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
  }
  return { additions, deletions };
}

function splitUnifiedDiff(patch: string): Map<string, string> {
  const chunks = new Map<string, string>();
  const header = /^diff --git a\/(.+?) b\/(.+)$/gm;
  const matches = [...patch.matchAll(header)];
  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index]!;
    const start = match.index ?? 0;
    const end = matches[index + 1]?.index ?? patch.length;
    const path = match[2];
    if (path) chunks.set(path, patch.slice(start, end));
  }
  return chunks;
}

function diffStatus(value: unknown): string {
  const normalized = typeof value === "string"
    ? value.toLowerCase()
    : isRecord(value) && typeof value.type === "string"
      ? value.type.toLowerCase()
      : "";
  if (normalized === "add" || normalized === "added" || normalized === "create") return "added";
  if (normalized === "delete" || normalized === "deleted" || normalized === "remove") return "deleted";
  if (normalized === "rename" || normalized === "renamed" || normalized === "move") return "renamed";
  if (normalized === "update" || normalized === "updated" || normalized === "modify") return "modified";
  return "modified";
}

function mediaArtifactCandidates(
  media: readonly MediaRef[],
  input: {
    readonly userId: string;
    readonly hostId: string;
    readonly itemId: string;
    readonly now: number;
  },
): MobileRunsSourceArtifact[] {
  return media.map((entry, index) => {
    const token =
      typeof entry.media === "string" && SAFE_MEDIA_TOKEN.test(entry.media)
        ? entry.media
        : null;
    const id = `artifact-${hash(`${input.itemId}:${token ?? entry.name ?? String(index)}`)}`;
    if (!token) {
      return entry.path || entry.url
        ? {
            id,
            kind: entry.kind,
            title: entry.name ?? null,
            state: "permission-denied",
            failureCode: "artifact_out_of_scope",
          }
        : {
            id,
            kind: entry.kind,
            title: entry.name ?? null,
            state: "failed",
            failureCode: "artifact_unavailable",
          };
    }
    const lookup = readMediaReference(token);
    if (lookup.status === "missing") {
      return {
        id,
        kind: entry.kind,
        title: entry.name ?? null,
        state: "expired",
        failureCode: "artifact_expired",
      };
    }
    if (lookup.status === "unavailable" || !lookup.row) {
      return {
        id,
        kind: entry.kind,
        title: entry.name ?? null,
        state: "failed",
        failureCode: "artifact_unavailable",
      };
    }
    if (lookup.row.userId !== input.userId || lookup.row.hostId !== input.hostId) {
      return {
        id,
        kind: entry.kind,
        title: entry.name ?? null,
        state: "permission-denied",
        failureCode: "artifact_out_of_scope",
      };
    }
    if (lookup.row.expiresAt <= input.now) {
      return {
        id,
        kind: entry.kind,
        title: lookup.row.name ?? entry.name ?? null,
        state: "expired",
        failureCode: "artifact_expired",
      };
    }
    return {
      id,
      kind: entry.kind,
      title: lookup.row.name ?? entry.name ?? "Artifact",
      mimeType: lookup.row.mime ?? entry.mime ?? "",
      byteLength: lookup.row.size ?? entry.bytes ?? 0,
      resource: `artifact:v1:${token}`,
      state: "ready",
    };
  });
}

function rawFileChanges(item: TranscriptItem, turn: TranscriptTurn): MobileRunsSourceChange[] {
  if (!isRecord(item.raw)) return [];
  const raw = item.raw;
  const type = String(raw.type ?? item.type).replace(/_/g, "").toLowerCase();
  const changes = Array.isArray(raw.changes) ? raw.changes : [];
  if (type !== "filechange" || changes.length === 0) return [];
  return changes.flatMap((entry, index) => {
    if (!isRecord(entry) || typeof entry.path !== "string") return [];
    const patch = typeof entry.diff === "string" ? entry.diff : null;
    const lines = patch ? countPatchLines(patch) : { additions: 0, deletions: 0 };
    return [{
      id: `diff-${hash(`${turn.id}:${item.id}:${entry.path}:${index}`)}`,
      path: entry.path,
      status: diffStatus(entry.kind),
      additions: lines.additions,
      deletions: lines.deletions,
      binary: patch !== null && /^Binary files |^GIT binary patch/m.test(patch),
      truncated: false,
      patch,
    }];
  });
}

function applyPatchChanges(item: TranscriptItem, turn: TranscriptTurn): MobileRunsSourceChange[] {
  const toolName =
    item.tool?.name ??
    (isRecord(item.raw) && typeof item.raw.name === "string" ? item.raw.name : "");
  if (!/apply_patch/i.test(toolName)) return [];
  const argumentsValue =
    item.tool?.argumentsText ??
    (isRecord(item.raw) ? item.raw.input ?? item.raw.arguments ?? item.raw.patch : null);
  const text =
    typeof argumentsValue === "string"
      ? argumentsValue
      : argumentsValue
        ? JSON.stringify(argumentsValue)
        : "";
  if (!text) return [];
  const changes: MobileRunsSourceChange[] = [];
  const pattern = /^\*\*\* (Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm;
  let index = 0;
  for (const match of text.matchAll(pattern)) {
    const path = match[2] ?? match[3];
    if (!path) continue;
    const action = match[1]?.toLowerCase() ?? "move";
    changes.push({
      id: `diff-${hash(`${turn.id}:${item.id}:${path}:${index}`)}`,
      path,
      status: action === "add" ? "added" : action === "delete" ? "deleted" : action === "move" ? "renamed" : "modified",
      additions: 0,
      deletions: 0,
      binary: false,
      truncated: false,
      patch: null,
    });
    index += 1;
  }
  return changes;
}

function turnArtifactCandidates(
  turns: readonly TranscriptTurn[],
  task: TaskItem,
  input: {
    readonly userId: string;
    readonly now: number;
  },
): { changes: MobileRunsSourceChange[]; artifacts: MobileRunsSourceArtifact[] } {
  const selected = turns.filter((turn) => turn.id === task.nativeId);
  const changes: MobileRunsSourceChange[] = [];
  const artifacts: MobileRunsSourceArtifact[] = [];
  if (selected.length === 0) {
    return {
      changes,
      artifacts: [{
        id: `artifact-${hash(`${task.id}:turn-unavailable`)}`,
        kind: "file",
        title: "Artifacts",
        state: "failed",
        failureCode: "artifact_turn_out_of_window",
      }],
    };
  }
  for (const turn of selected) {
    for (const item of turn.items) {
      changes.push(...rawFileChanges(item, turn), ...applyPatchChanges(item, turn));
      artifacts.push(...mediaArtifactCandidates(item.media, {
        userId: input.userId,
        hostId: task.hostId,
        itemId: item.id,
        now: input.now,
      }));
    }
  }
  return { changes, artifacts };
}

function delegationArtifactCandidates(
  userId: string,
  task: TaskItem,
): { changes: MobileRunsSourceChange[]; artifacts: MobileRunsSourceArtifact[] } {
  const parsed = parseTaskId(task.id);
  if (!parsed || parsed.kind !== "delegation_run") {
    return { changes: [], artifacts: [] };
  }
  const delegationId = parsed.parts[1] ?? "";
  const executionId = parsed.parts[2] ?? "";
  const runtime = executionId ? getDelegationRuntimeRun(userId, executionId) : null;
  const legacy = delegationId ? getDelegationRun(userId, delegationId) : null;
  const redactedPatch = legacy?.diffPatch ? redactDiffText(legacy.diffPatch) : "";
  const patchChunks = splitUnifiedDiff(redactedPatch);
  const paths = new Set<string>([
    ...(runtime?.result?.changedFiles ?? []),
    ...(legacy?.changedFiles ?? []),
    ...patchChunks.keys(),
  ]);
  const changes: MobileRunsSourceChange[] = [...paths].slice(0, MAX_DIFF_FILES).map((path, index) => {
    const patch = patchChunks.get(path.replaceAll("\\", "/")) ??
      (paths.size === 1 && patchChunks.size === 0 ? redactedPatch : null);
    const lines = patch ? countPatchLines(patch) : { additions: 0, deletions: 0 };
    return {
      id: `diff-${hash(`${task.id}:${path}:${index}`)}`,
      path,
      status: "modified",
      additions: lines.additions,
      deletions: lines.deletions,
      binary: patch !== null && /^Binary files |^GIT binary patch/m.test(patch),
      truncated: legacy?.diffPatchTruncated === true,
      patch,
    };
  });
  const artifacts = (runtime?.result?.artifactRefs ?? [])
    .slice(0, MAX_ARTIFACT_REFS)
    .map((reference, index) => {
      const safe = SAFE_ARTIFACT_REF.test(reference)
        ? reference
        : `artifact-${index + 1}`;
      return {
        id: `artifact-${hash(`${task.id}:${safe}:${index}`)}`,
        kind: "file",
        title: safe,
        state: "failed",
        failureCode: "artifact_metadata_unavailable",
      } satisfies MobileRunsSourceArtifact;
    });
  return { changes, artifacts };
}

function serviceCandidates(
  userId: string,
  host: HostRow,
  grants: readonly string[],
  now: number,
): MobileRunsSourceService[] {
  const availability = availabilityForHost(userId, host, now).availability;
  const canOpen = grants.includes("services.open");
  return listServices(userId, host.id).slice(0, 100).map((service) => {
    const resource = `service:v1:${service.id}`;
    return {
      id: service.id,
      label: service.label,
      hostLabel: host.config.name,
      ...(canOpen ? { resource } : {}),
      state:
        availability === "offline"
          ? "unavailable"
          : canOpen
            ? "confirmation-required"
            : "permission-denied",
      modes: ["host-browser"],
      embedSecurity: "unavailable",
    };
  });
}

export interface GatewayMobileRunsSourceOptions {
  readonly sessionSource?: GatewayMobileSessionSource;
  readonly now?: () => number;
}

export function createGatewayMobileRunsSource(
  options: GatewayMobileRunsSourceOptions = {},
): MobileRunsSource {
  const sessionSource = options.sessionSource ?? createGatewayMobileSessionSource();
  const now = options.now ?? Date.now;

  return {
    async readRuns(userId, _grants, signal): Promise<MobileRunsSourceData> {
      signal.throwIfAborted();
      const current = now();
      const hosts = listHosts(userId).filter((host) => host.config.enabled !== false);
      const workspaces = listWorkspaces(userId).filter((workspace) =>
        hosts.some((host) => host.id === workspace.hostId),
      );
      const projects = new Map(listProjects(userId).map((project) => [project.id, project.name]));
      const tasks = collectTaskItems(userId, current, hosts);
      signal.throwIfAborted();
      const delegations = collectDelegations(userId, hosts, workspaces, projects, current);
      const swarmResult = await collectSwarms(
        userId,
        hosts,
        workspaces,
        projects,
        signal,
      );
      signal.throwIfAborted();
      return {
        tasks,
        delegations,
        swarms: swarmResult.swarms,
        capabilities: {
          tasks: "supported",
          delegations: "supported",
          swarms: swarmResult.capability,
          cancelDelegation: "unsupported",
        },
      };
    },

    async readArtifacts(userId, input, grants, signal): Promise<MobileRunsSourceArtifacts> {
      signal.throwIfAborted();
      const current = now();
      const hosts = listHosts(userId).filter((host) => host.config.enabled !== false);
      const hostById = new Map(hosts.map((host) => [host.id, host]));
      const workspaces = listWorkspaces(userId).filter((workspace) =>
        hostById.has(workspace.hostId),
      );
      const projects = new Map(listProjects(userId).map((project) => [project.id, project.name]));
      const task = collectTaskItems(userId, current, hosts).find(
        (candidate) => candidate.id === input.taskId,
      );
      if (!task) throw new GatewayMobileRunsSourceError("not_found");
      const wireTask = projectRunsTask(task);
      const expectedScope = wireTask?.conversationId ?? wireTask?.id ?? null;
      if (!wireTask || expectedScope !== input.sessionId) {
        throw new GatewayMobileRunsSourceError("conflict");
      }
      const host = hostById.get(task.hostId);
      if (!host) throw new GatewayMobileRunsSourceError("not_found");
      const workspace = workspaceForTask(userId, task, workspaces, projects);
      let changes: MobileRunsSourceChange[] = [];
      let artifacts: MobileRunsSourceArtifact[] = [];
      if (task.kind === "delegation_run") {
        ({ changes, artifacts } = delegationArtifactCandidates(userId, task));
      } else if (wireTask.conversationId) {
        try {
          const transcript = await sessionSource.readTranscript(
            userId,
            wireTask.conversationId,
            { turns: MAX_TRANSCRIPT_TURNS, signal },
          );
          ({ changes, artifacts } = turnArtifactCandidates(transcript.turns, task, {
            userId,
            now: current,
          }));
        } catch (error) {
          if (signal.aborted) throw error;
          artifacts = [{
            id: `artifact-${hash(`${task.id}:unavailable`)}`,
            kind: "file",
            title: "Artifacts",
            state: "failed",
            failureCode: "artifact_unavailable",
          }];
        }
      }
      signal.throwIfAborted();
      return {
        revision: Math.max(1, task.updatedAt),
        workspaceLabel: workspaceLabel(workspace, projects, "Workspace"),
        changes,
        artifacts,
        services: serviceCandidates(userId, host, grants, current),
      };
    },
  };
}
