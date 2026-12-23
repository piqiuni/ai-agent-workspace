import {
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
import { cachedSummary as cachedSessionTitle } from "../../sessions.js";
import { projectDelegationSources } from "../../sessionRelations.js";
import {
  cachedAgyConversations,
  hostSupportsAgy,
} from "../../agy.js";
import { sanitizeAgySwarmSummary } from "../../agySwarm/firewall.js";
import { projectDelegationQueue } from "../../delegationQueue.js";
import { availabilityForHost } from "../../routes/tasks.js";
import {
  parseConversationIdentityKey,
} from "../../contracts.js";
import {
  projectTasks,
  type HostAvailabilityEvidence,
  type TaskItem,
  type TaskPendingApproval,
} from "../../taskProjection.js";
import {
  gatewaySessionId,
  mobileSessionStatus,
} from "../protocol/sessionProjection.js";
import { projectRunsTask } from "./projection.js";
import {
  delegationArtifactCandidates,
  hash,
  turnArtifactCandidates,
} from "./sourceArtifacts.js";
import {
  createDirectRunsTranscriptReader,
  type MobileRunsTranscriptProvider,
  type MobileRunsTranscriptReader,
} from "./sourceTranscript.js";
import { resolvePersistedTaskWorkspace } from "./sourceWorkspaces.js";
import {
  selectBoundedAgyCandidates,
  type CachedAgySource,
} from "./sourceSwarms.js";
import {
  GatewayMobileRunsSourceError,
  type MobileRunsAccess,
  type MobileRunsSource,
  type MobileRunsSourceArtifact,
  type MobileRunsSourceArtifacts,
  type MobileRunsSourceChange,
  type MobileRunsSourceData,
  type MobileRunsSourceDelegation,
  type MobileRunsSourceService,
  type MobileRunsSourceSwarm,
} from "./types.js";

const MAX_TRANSCRIPT_TURNS = 500;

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
): WorkspaceRow | undefined {
  const persisted = resolvePersistedTaskWorkspace(userId, task, workspaces);
  if (persisted) return persisted;
  // Legacy Codex sessions may have only a trusted same-user summary/cwd hint.
  const identity = parseConversationIdentityKey(
    task.conversationId ?? task.sourceConversationId ?? "",
  );
  if (!identity || identity.hostId !== task.hostId) return undefined;
  const summary = cachedSessionTitle(identity.hostId, identity.nativeId);
  const cwd = typeof summary?.cwd === "string" ? summary.cwd.trim() : "";
  if (!cwd || cwd.length > 4_096) return undefined;
  const normalized = normalizePathForMatch(cwd);
  return workspaces.find(
    (workspace) =>
      workspace.hostId === identity.hostId &&
      normalizePathForMatch(workspace.cwd) === normalized,
  );
}

function collectTaskItems(
  userId: string,
  now: number,
  hosts = listHosts(userId),
  readAvailability: (
    userId: string,
    host: HostRow,
    now: number,
  ) => HostAvailabilityEvidence = availabilityForHost,
): TaskItem[] {
  const hostMap = new Map(hosts.map((host) => [host.id, host]));
  const availability = new Map<string, HostAvailabilityEvidence>(
    hosts.map((host) => [host.id, readAvailability(userId, host, now)]),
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
    titleForThread: (hostId, threadId) =>
      cachedSessionTitle(hostId, threadId)?.title ?? null,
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
  if (status === "completed") return "idle";
  if (status === "failed") return "error";
  return status === "outcome-unknown" ? "unknown" : status;
}

function agyWorkspaceFor(
  conversation: {
    readonly workspace: string | null;
    readonly workspaces: readonly string[];
  },
  host: HostRow,
  workspaces: readonly WorkspaceRow[],
): WorkspaceRow | undefined {
  const paths = new Set(
    [conversation.workspace, ...conversation.workspaces]
      .filter((value): value is string => typeof value === "string" && value.length > 0)
      .map(normalizePathForMatch),
  );
  return workspaces.find(
    (workspace) =>
      workspace.hostId === host.id &&
      paths.has(normalizePathForMatch(workspace.cwd)),
  );
}

function collectSwarms(
  userId: string,
  hosts: readonly HostRow[],
  workspaces: readonly WorkspaceRow[],
  projects: ReadonlyMap<string, string>,
  access: MobileRunsAccess,
  now: number,
): {
  readonly swarms: readonly MobileRunsSourceSwarm[];
  readonly capability: "supported" | "unsupported" | "unknown";
  readonly omittedSwarms: number;
  readonly truncated: boolean;
} {
  if (!access.gatewayTaskScope) {
    return {
      swarms: Object.freeze([]),
      capability: "unsupported",
      omittedSwarms: 0,
      truncated: false,
    };
  }
  const agyHosts = hosts.filter(
    (host) => host.config.enabled !== false && hostSupportsAgy(host),
  );
  if (agyHosts.length === 0 || workspaces.length === 0) {
    return {
      swarms: Object.freeze([]),
      capability: "supported",
      omittedSwarms: 0,
      truncated: false,
    };
  }
  let capability: "supported" | "unknown" = "supported";
  let omittedFromCache = 0;
  const cachedSources: CachedAgySource[] = [];
  for (const host of agyHosts) {
    const cached = cachedAgyConversations(userId, host.id, now);
    if (!cached?.fresh) {
      capability = "unknown";
      continue;
    }
    omittedFromCache += Math.max(
      0,
      cached.totalCandidates - cached.conversations.length,
    );
    cachedSources.push({ host, conversations: cached.conversations });
  }
  const selected = selectBoundedAgyCandidates(cachedSources, {
    accept: (source, conversation) =>
      agyWorkspaceFor(conversation, source.host, workspaces) !== undefined,
  });
  const swarms: MobileRunsSourceSwarm[] = [];
  for (const { host, conversation } of selected.candidates) {
    const rawSummary = conversation.swarmSummary;
    const summary = sanitizeAgySwarmSummary(rawSummary);
    if (!summary) continue;
    const workspace = agyWorkspaceFor(conversation, host, workspaces);
    if (!workspace) continue;
    swarms.push({
      conversationId: gatewaySessionId(host.id, "agy", conversation.conversationId),
      sessionStatus: swarmStatus(conversation.status),
      title: summary.title,
      hostName: host.config.name,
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
    capability,
    omittedSwarms: omittedFromCache + selected.omitted,
    truncated: selected.scanTruncated || omittedFromCache > 0,
  };
}

function serviceCandidates(
  userId: string,
  host: HostRow,
  access: MobileRunsAccess,
  now: number,
  readAvailability: (
    userId: string,
    host: HostRow,
    now: number,
  ) => HostAvailabilityEvidence,
): MobileRunsSourceService[] {
  const availability = readAvailability(userId, host, now).availability;
  return listServices(userId, host.id).map((service) => {
    const canOpen =
      availability === "reachable" && access.serviceIds.includes(service.id);
    return {
      id: service.id,
      label: service.label,
      hostLabel: host.config.name,
      ...(canOpen ? { resource: `service:v1:${service.id}` } : {}),
      state:
        availability !== "reachable"
          ? "unavailable"
          : canOpen
            ? "confirmation-required"
            : "permission-denied",
      modes: ["host-browser"],
      embedSecurity: "unavailable",
    };
  });
}

function artifactScopeAllows(
  task: TaskItem,
  wireTask: ReturnType<typeof projectRunsTask>,
  sessionId: string,
  workspace: WorkspaceRow | undefined,
  access: MobileRunsAccess,
): boolean {
  if (access.artifactGatewayScope) return true;
  if (workspace && access.workspaceIds.includes(workspace.id)) return true;
  const identity = parseConversationIdentityKey(
    task.conversationId ?? task.sourceConversationId ?? "",
  );
  const candidates = new Set(
    [
      sessionId,
      wireTask?.conversationId,
      task.conversationId,
      task.sourceConversationId,
      identity?.nativeId,
    ].filter((value): value is string => typeof value === "string" && value.length > 0),
  );
  return access.conversationIds.some((id) => candidates.has(id));
}

export interface GatewayMobileRunsSourceOptions {
  readonly transcriptReader?: MobileRunsTranscriptReader;
  readonly now?: () => number;
  readonly hostAvailability?: (
    userId: string,
    host: HostRow,
    now: number,
  ) => HostAvailabilityEvidence;
}

export function createGatewayMobileRunsSource(
  options: GatewayMobileRunsSourceOptions = {},
): MobileRunsSource {
  const transcriptReader =
    options.transcriptReader ?? createDirectRunsTranscriptReader();
  const now = options.now ?? Date.now;
  const readAvailability = options.hostAvailability ?? availabilityForHost;

  return {
    async readRuns(userId, _grants, signal, access): Promise<MobileRunsSourceData> {
      signal.throwIfAborted();
      const current = now();
      const hosts = listHosts(userId);
      const workspaces = listWorkspaces(userId);
      const projects = new Map(listProjects(userId).map((project) => [project.id, project.name]));
      const allTasks = collectTaskItems(userId, current, hosts, readAvailability);
      const tasks = access.gatewayTaskScope
        ? allTasks
        : allTasks.filter((task) => access.taskIds.includes(task.id));
      signal.throwIfAborted();
      const delegations = access.gatewayTaskScope
        ? collectDelegations(userId, hosts, workspaces, projects, current)
        : Object.freeze([] as ReturnType<typeof collectDelegations>);
      const swarmResult = collectSwarms(
        userId,
        hosts,
        workspaces,
        projects,
        access,
        current,
      );
      signal.throwIfAborted();
      return {
        tasks,
        delegations,
        swarms: swarmResult.swarms,
        omitted: {
          swarms: swarmResult.omittedSwarms,
        },
        truncated: swarmResult.truncated,
        capabilities: {
          tasks: "supported",
          delegations: access.gatewayTaskScope ? "supported" : "unsupported",
          swarms: swarmResult.capability,
          cancelDelegation: "unsupported",
        },
      };
    },

    async readArtifacts(
      userId,
      input,
      _grants,
      signal,
      access,
    ): Promise<MobileRunsSourceArtifacts> {
      signal.throwIfAborted();
      const current = now();
      const hosts = listHosts(userId);
      const hostById = new Map(hosts.map((host) => [host.id, host]));
      const workspaces = listWorkspaces(userId);
      const projects = new Map(listProjects(userId).map((project) => [project.id, project.name]));
      const task = collectTaskItems(userId, current, hosts, readAvailability).find(
        (candidate) => candidate.id === input.taskId,
      );
      if (!task) throw new GatewayMobileRunsSourceError("not_found");
      const wireTask = projectRunsTask(task);
      const expectedScope = wireTask?.conversationId ?? wireTask?.id ?? null;
      if (!wireTask || expectedScope !== input.sessionId) {
        throw new GatewayMobileRunsSourceError("conflict");
      }
      const workspace = workspaceForTask(userId, task, workspaces);
      if (!artifactScopeAllows(task, wireTask, input.sessionId, workspace, access)) {
        throw new GatewayMobileRunsSourceError("forbidden");
      }
      const host = hostById.get(task.hostId);
      if (!host) throw new GatewayMobileRunsSourceError("not_found");
      let changes: MobileRunsSourceChange[] = [];
      let artifacts: MobileRunsSourceArtifact[] = [];
      if (task.kind === "delegation_run") {
        ({ changes, artifacts } = delegationArtifactCandidates(userId, task));
      } else if (wireTask.conversationId) {
        try {
          const conversation = parseConversationIdentityKey(
            task.conversationId ?? task.sourceConversationId ?? "",
          );
          if (
            !conversation ||
            conversation.hostId !== task.hostId ||
            !isMobileTranscriptProvider(conversation.providerId) ||
            (task.provider !== null && task.provider !== conversation.providerId)
          ) {
            throw new GatewayMobileRunsSourceError("unavailable");
          }
          const transcript = await transcriptReader.readTranscript(
            userId,
            {
              host,
              provider: conversation.providerId,
              nativeId: conversation.nativeId,
              conversationId: task.conversationId ?? task.sourceConversationId ?? "",
            },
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
        services: serviceCandidates(userId, host, access, current, readAvailability),
      };
    },
  };
}

function isMobileTranscriptProvider(
  value: string,
): value is MobileRunsTranscriptProvider {
  return value === "codex" || value === "claude-code" || value === "agy";
}
