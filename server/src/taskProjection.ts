import type {
  HostRow,
  QueuedMessageIntentRow,
  TurnActivityRow,
  TurnFailureRow,
} from "./db.js";
import type { DelegationRuntimeRun } from "./delegationRuntime.js";
import { conversationIdentityKey, type ProviderId } from "./contracts.js";
import { redactAbsolutePaths } from "./probe.js";
import type {
  SessionRelationEndpoint,
  SessionRelationResolution,
} from "./sessionRelationsContract.js";

/**
 * Read-only projection of the workbench's persisted task evidence.
 *
 * This module never writes, probes, or asks a Provider for a status. Task state
 * is copied from an explicit persisted source; Host reachability is projected
 * on a separate axis so an offline Host cannot rewrite a task's outcome.
 */

export const TASK_KINDS = [
  "turn",
  "queued_message",
  "delegation_run",
  "host_operation",
] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

export const TASK_STATES = [
  "queued",
  "running",
  "waiting_approval",
  "cancel_requested",
  "succeeded",
  "failed",
  "stopped",
  "outcome_unknown",
] as const;
export type TaskState = (typeof TASK_STATES)[number];

export const TASK_AVAILABILITIES = ["reachable", "offline", "unknown"] as const;
export type TaskAvailability = (typeof TASK_AVAILABILITIES)[number];

export const TASK_SOURCE_FRESHNESS = [
  "live",
  "recent",
  "stale",
  "unknown",
] as const;
export type TaskSourceFreshness = (typeof TASK_SOURCE_FRESHNESS)[number];

export type TaskSource =
  | "turn_activity"
  | "turn_failure"
  | "approval_request"
  | "queue_intent"
  | "delegation_runtime"
  | "host_event";

export interface TaskAllowedAction {
  id: "cancel_delegation_runtime";
  method: "POST";
  path: string;
}

export interface TaskItem {
  id: string;
  kind: TaskKind;
  state: TaskState;
  availability: TaskAvailability;
  provider: ProviderId | null;
  hostId: string;
  hostName: string;
  conversationId?: string;
  nativeId?: string;
  /**
   * Delegation rows carry a bounded source binding. The source conversation is
   * intentionally a separate axis: its archive state never changes this task's
   * persisted runtime state or target Host availability.
   */
  sourceConversationId?: string;
  sourceResolution?: SessionRelationResolution;
  sourceArchived?: boolean;
  sourceArchivedByUnresolved?: boolean;
  startedAt?: number;
  updatedAt: number;
  endedAt?: number;
  source: TaskSource;
  /**
   * Freshness of the Host availability evidence used above. `live` means an
   * in-memory Host connection or Agent heartbeat answered; `recent`/`stale`
   * mean the last persisted `host_events` transition; `unknown` means no
   * availability evidence. Task state itself is always the persisted evidence.
   */
  sourceFreshness: TaskSourceFreshness;
  errorCode?: string;
  errorMessage?: string;
  title?: string;
  allowedActions: TaskAllowedAction[];
}

export interface HostAvailabilityEvidence {
  availability: TaskAvailability;
  freshness: TaskSourceFreshness;
}

/**
 * Only the safe routing identity of a pending approval is accepted here.
 * Request parameters, prompts, and command details stay in the approval inbox.
 */
export interface TaskPendingApproval {
  userId: string;
  hostId: string;
  requestId: string;
  threadId: string;
  turnId: string;
  at: number;
}

export interface TaskProjectionInput {
  userId: string;
  hosts: HostRow[];
  /** Keyed by Host ID. Missing entries project as unknown availability. */
  availability: Map<string, HostAvailabilityEvidence>;
  turnActivity: TurnActivityRow[];
  turnFailures: TurnFailureRow[];
  /** Provider-acknowledged queue writes. Delivered rows are settled by turns. */
  queuedMessages?: QueuedMessageIntentRow[];
  /** Live pending approvals with a stable Host/thread/turn identity. */
  pendingApprovals?: TaskPendingApproval[];
  delegationRuns: DelegationRuntimeRun[];
  /** Keyed by delegation ID. Missing entries project no source binding. */
  delegationSources?: Map<string, SessionRelationEndpoint>;
  /** Conversation title lookup. Implementations must not expose prompts. */
  titleForThread?: (hostId: string, threadId: string) => string | null;
}

export const TASK_ID_PREFIX = "task:v1:";
export const TASK_CURSOR_PREFIX = "task-cursor:v1:";
const TASK_TITLE_LIMIT = 200;

function isTaskKind(value: string): value is TaskKind {
  return (TASK_KINDS as readonly string[]).includes(value);
}

function isSafeIdentityPart(value: string): boolean {
  return (
    value.length > 0
    && value.length <= 500
    && !/[\u0000-\u001f\u007f]/.test(value)
  );
}

/**
 * Stable opaque identity. It is derived from Provider/Host/native identities,
 * never from a lone database row ID, so a replayed terminal event maps to the
 * same task.
 */
export function taskIdFor(kind: TaskKind, parts: readonly string[]): string {
  if (!parts.every(isSafeIdentityPart)) {
    throw new Error("task identity is invalid");
  }
  return `${TASK_ID_PREFIX}${kind}:${Buffer.from(JSON.stringify(parts), "utf8").toString("base64url")}`;
}

export function parseTaskId(value: string): { kind: TaskKind; parts: string[] } | null {
  if (typeof value !== "string" || value.length > 2_048 || !value.startsWith(TASK_ID_PREFIX)) {
    return null;
  }
  const rest = value.slice(TASK_ID_PREFIX.length);
  const separator = rest.indexOf(":");
  if (separator <= 0) return null;
  const kind = rest.slice(0, separator);
  if (!isTaskKind(kind)) return null;
  let parts: unknown;
  try {
    parts = JSON.parse(
      Buffer.from(rest.slice(separator + 1), "base64url").toString("utf8"),
    );
  } catch {
    return null;
  }
  if (
    !Array.isArray(parts)
    || parts.length < 2
    || parts.length > 4
    || !parts.every((part) => typeof part === "string" && isSafeIdentityPart(part))
  ) {
    return null;
  }
  return { kind, parts: parts as string[] };
}

export interface TaskCursorPosition {
  updatedAt: number;
  id: string;
}

export function encodeTaskCursor(item: TaskItem): string {
  return `${TASK_CURSOR_PREFIX}${Buffer.from(
    JSON.stringify([item.updatedAt, item.id]),
    "utf8",
  ).toString("base64url")}`;
}

export function decodeTaskCursor(value: string): TaskCursorPosition | null {
  if (
    typeof value !== "string"
    || value.length > 2_048
    || !value.startsWith(TASK_CURSOR_PREFIX)
  ) {
    return null;
  }
  let tuple: unknown;
  try {
    tuple = JSON.parse(
      Buffer.from(value.slice(TASK_CURSOR_PREFIX.length), "base64url").toString("utf8"),
    );
  } catch {
    return null;
  }
  if (!Array.isArray(tuple) || tuple.length !== 2) return null;
  const [updatedAt, id] = tuple;
  if (
    typeof updatedAt !== "number"
    || !Number.isSafeInteger(updatedAt)
    || updatedAt < 0
    || typeof id !== "string"
    || parseTaskId(id) === null
  ) {
    return null;
  }
  return { updatedAt, id };
}

/** Stable ordering: newest update first, opaque ID as the deterministic tie-break. */
export function compareTaskItems(left: TaskItem, right: TaskItem): number {
  if (left.updatedAt !== right.updatedAt) return right.updatedAt - left.updatedAt;
  if (left.id === right.id) return 0;
  return left.id < right.id ? -1 : 1;
}

export interface TaskPage {
  items: TaskItem[];
  nextCursor: string | null;
}

/**
 * Keyset pagination over the stable order. `after` is the last item of the
 * previous page; items at the same timestamp resume strictly after its ID.
 */
export function pageTaskItems(
  items: readonly TaskItem[],
  limit: number,
  after: TaskCursorPosition | null,
): TaskPage {
  const ordered = [...items].sort(compareTaskItems);
  const remaining = after
    ? ordered.filter(
        (item) =>
          item.updatedAt < after.updatedAt
          || (item.updatedAt === after.updatedAt && item.id > after.id),
      )
    : ordered;
  const page = remaining.slice(0, limit);
  const nextCursor =
    remaining.length > page.length && page.length > 0
      ? encodeTaskCursor(page[page.length - 1]!)
      : null;
  return { items: page, nextCursor };
}

function boundedText(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const stripped = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (!stripped) return undefined;
  const redacted = redactAbsolutePaths(stripped) ?? stripped;
  const truncated = redacted.slice(0, limit).trim();
  return truncated || undefined;
}

export function inferProviderFromThreadId(threadId: string): ProviderId {
  const lower = String(threadId ?? "").toLowerCase();
  if (lower.startsWith("agy:")) return "agy";
  if (lower.startsWith("claude:")) return "claude-code";
  return "codex";
}

function stripProviderThreadPrefix(threadId: string): string {
  return String(threadId ?? "").replace(/^(?:agy|claude):/i, "");
}

function boundedErrorCode(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(value)
    ? value
    : undefined;
}

export function turnTaskState(status: TurnActivityRow["status"]): TaskState {
  switch (status) {
    case "running":
      return "running";
    case "completed":
      return "succeeded";
    case "failed":
      return "failed";
    case "interrupted":
    case "canceled":
      return "stopped";
    case "outcome_unknown":
      return "outcome_unknown";
  }
  return "outcome_unknown";
}

/**
 * `dispatching` means the adapter start request is in flight; it is active
 * work but not a Provider-confirmed terminal state. The task vocabulary has no
 * dispatching value, so it projects as running rather than fabricating success.
 */
export function delegationTaskState(state: DelegationRuntimeRun["state"]): TaskState {
  switch (state) {
    case "queued":
      return "queued";
    case "dispatching":
    case "running":
      return "running";
    case "cancel_requested":
      return "cancel_requested";
    case "succeeded":
      return "succeeded";
    case "failed":
      return "failed";
    case "canceled":
      return "stopped";
    case "outcome_unknown":
      return "outcome_unknown";
  }
  return "outcome_unknown";
}

export function delegationRuntimeTaskKey(
  run: Pick<DelegationRuntimeRun, "hostId" | "delegationId" | "executionId">,
): string {
  return taskIdFor("delegation_run", [
    run.hostId,
    run.delegationId,
    run.executionId,
  ]);
}

function turnKey(hostId: string, threadId: string, turnId: string): string {
  return `${hostId}\u0000${threadId}\u0000${turnId}`;
}

function availabilityOf(
  input: TaskProjectionInput,
  hostId: string,
): HostAvailabilityEvidence {
  return input.availability.get(hostId) ?? {
    availability: "unknown",
    freshness: "unknown",
  };
}

function hostNameOf(hosts: Map<string, HostRow>, hostId: string): string {
  return boundedText(hosts.get(hostId)?.config.name, 160) ?? hostId;
}

function delegationActions(run: DelegationRuntimeRun): TaskAllowedAction[] {
  // The existing runtime cancel POST accepts every non-terminal runtime state.
  // Re-listing cancel for cancel_requested would invite a duplicate request,
  // so only the states before a recorded cancellation request offer it.
  if (run.state !== "queued" && run.state !== "dispatching" && run.state !== "running") {
    return [];
  }
  return [
    {
      id: "cancel_delegation_runtime",
      method: "POST",
      path: `/api/delegations/${run.delegationId}/runtime/${run.executionId}/cancel`,
    },
  ];
}

/**
 * Called only when the read-only Runtime cancel POST already exists; this
 * projection does not add an action route, retry, or replay.
 */
export function projectTasks(input: TaskProjectionInput): TaskItem[] {
  const hosts = new Map(
    input.hosts
      .filter((host) => host.userId === input.userId)
      .map((host) => [host.id, host]),
  );
  const items: TaskItem[] = [];

  const failures = new Map<string, TurnFailureRow>();
  for (const failure of input.turnFailures) {
    const key = turnKey(failure.hostId, failure.threadId, failure.turnId);
    const existing = failures.get(key);
    if (!existing || failure.at > existing.at) failures.set(key, failure);
  }

  const approvals = new Map<string, TaskPendingApproval>();
  for (const approval of input.pendingApprovals ?? []) {
    if (approval.userId !== input.userId || !hosts.has(approval.hostId)) continue;
    if (
      !isSafeIdentityPart(approval.hostId)
      || !isSafeIdentityPart(approval.threadId)
      || !isSafeIdentityPart(approval.turnId)
      || !Number.isSafeInteger(approval.at)
      || approval.at < 0
    ) {
      continue;
    }
    const key = turnKey(approval.hostId, approval.threadId, approval.turnId);
    const existing = approvals.get(key);
    if (
      !existing
      || approval.at > existing.at
      || (approval.at === existing.at && approval.requestId > existing.requestId)
    ) {
      approvals.set(key, approval);
    }
  }

  const seenTurns = new Set<string>();
  for (const activity of input.turnActivity) {
    const key = turnKey(activity.hostId, activity.threadId, activity.turnId);
    if (seenTurns.has(key)) continue;
    seenTurns.add(key);
    const failure = failures.get(key);
    const approval = approvals.get(key);
    const availability = availabilityOf(input, activity.hostId);
    const isNonTerminal =
      activity.status === "running" || activity.status === "outcome_unknown";
    const failureIsLatest =
      failure !== undefined
      && (isNonTerminal ? failure.at >= activity.updatedAt : failure.at > activity.updatedAt);
    const observedUpdatedAt = failureIsLatest ? failure!.at : activity.updatedAt;
    const updatedAt = approval
      ? Math.max(observedUpdatedAt, approval.at)
      : observedUpdatedAt;
    const state: TaskState = approval
      ? "waiting_approval"
      : failureIsLatest
        ? "failed"
        : turnTaskState(activity.status);
    const endedAt = approval
      ? null
      : failureIsLatest
        ? failure!.at
        : activity.endedAt;
    const errorCode =
      !approval && (failureIsLatest || activity.status === "failed")
        ? boundedErrorCode(failure?.errorCode)
        : undefined;
    const provider = inferProviderFromThreadId(activity.threadId);
    const nativeId = stripProviderThreadPrefix(activity.threadId);
    const item: TaskItem = {
      id: taskIdFor("turn", [activity.hostId, activity.threadId, activity.turnId]),
      kind: "turn",
      state,
      availability: availability.availability,
      provider,
      hostId: activity.hostId,
      hostName: hostNameOf(hosts, activity.hostId),
      conversationId: conversationIdentityKey({
        providerId: provider,
        hostId: activity.hostId,
        nativeId,
      }),
      nativeId: activity.turnId,
      updatedAt,
      source: approval
        ? "approval_request"
        : failureIsLatest
          ? "turn_failure"
          : "turn_activity",
      sourceFreshness: availability.freshness,
      allowedActions: [],
    };
    if (activity.startedAt !== null) item.startedAt = activity.startedAt;
    if (endedAt !== null) item.endedAt = endedAt;
    if (errorCode) item.errorCode = errorCode;
    const errorMessage =
      !approval && (failureIsLatest || activity.status === "failed")
        ? boundedText(failure?.error, 160)
        : undefined;
    if (errorMessage) item.errorMessage = errorMessage;
    const title = input.titleForThread?.(
      activity.hostId,
      activity.threadId,
    );
    const boundedTitle = boundedText(title, TASK_TITLE_LIMIT);
    if (boundedTitle) item.title = boundedTitle;
    items.push(item);
  }

  // A failure notification can arrive without a paired started row. That is an
  // explicit failed terminal observation, but its start time stays absent.
  for (const [key, failure] of failures) {
    if (seenTurns.has(key)) continue;
    seenTurns.add(key);
    const approval = approvals.get(key);
    const availability = availabilityOf(input, failure.hostId);
    const updatedAt = approval ? Math.max(failure.at, approval.at) : failure.at;
    const provider = inferProviderFromThreadId(failure.threadId);
    const nativeId = stripProviderThreadPrefix(failure.threadId);
    const item: TaskItem = {
      id: taskIdFor("turn", [failure.hostId, failure.threadId, failure.turnId]),
      kind: "turn",
      state: approval ? "waiting_approval" : "failed",
      availability: availability.availability,
      provider,
      hostId: failure.hostId,
      hostName: hostNameOf(hosts, failure.hostId),
      conversationId: conversationIdentityKey({
        providerId: provider,
        hostId: failure.hostId,
        nativeId,
      }),
      nativeId: failure.turnId,
      updatedAt,
      source: approval ? "approval_request" : "turn_failure",
      sourceFreshness: availability.freshness,
      allowedActions: [],
    };
    if (!approval) item.endedAt = failure.at;
    const errorCode = approval ? undefined : boundedErrorCode(failure.errorCode);
    if (errorCode) item.errorCode = errorCode;
    const errorMessage = approval ? undefined : boundedText(failure.error, 160);
    if (errorMessage) item.errorMessage = errorMessage;
    const title = input.titleForThread?.(failure.hostId, failure.threadId);
    const boundedTitle = boundedText(title, TASK_TITLE_LIMIT);
    if (boundedTitle) item.title = boundedTitle;
    items.push(item);
  }

  // A live approval can exist before any turn-activity row reaches the Hub.
  // Its Host/thread/turn tuple is still a stable task identity, so show that
  // bounded identity instead of dropping the only evidence of the task.
  for (const [key, approval] of approvals) {
    if (seenTurns.has(key)) continue;
    seenTurns.add(key);
    const availability = availabilityOf(input, approval.hostId);
    const item: TaskItem = {
      id: taskIdFor("turn", [
        approval.hostId,
        approval.threadId,
        approval.turnId,
      ]),
      kind: "turn",
      state: "waiting_approval",
      availability: availability.availability,
      provider: "codex",
      hostId: approval.hostId,
      hostName: hostNameOf(hosts, approval.hostId),
      conversationId: conversationIdentityKey({
        providerId: "codex",
        hostId: approval.hostId,
        nativeId: approval.threadId,
      }),
      nativeId: approval.turnId,
      updatedAt: approval.at,
      source: "approval_request",
      sourceFreshness: availability.freshness,
      allowedActions: [],
    };
    const title = input.titleForThread?.(approval.hostId, approval.threadId);
    const boundedTitle = boundedText(title, TASK_TITLE_LIMIT);
    if (boundedTitle) item.title = boundedTitle;
    items.push(item);
  }

  const seenRuns = new Set<string>();
  for (const run of input.delegationRuns) {
    if (run.userId !== input.userId || seenRuns.has(run.executionId)) continue;
    seenRuns.add(run.executionId);
    const availability = availabilityOf(input, run.hostId);
    const item: TaskItem = {
      id: delegationRuntimeTaskKey(run),
      kind: "delegation_run",
      state: delegationTaskState(run.state),
      availability: availability.availability,
      provider: run.providerId,
      hostId: run.hostId,
      hostName: hostNameOf(hosts, run.hostId),
      updatedAt: run.updatedAt,
      source: "delegation_runtime",
      sourceFreshness: availability.freshness,
      allowedActions: delegationActions(run),
    };
    if (run.nativeRunId) item.nativeId = run.nativeRunId;
    const delegationSource = input.delegationSources?.get(run.delegationId);
    if (delegationSource) {
      item.sourceResolution = delegationSource.resolution;
      if (delegationSource.identityKey) {
        item.sourceConversationId = delegationSource.identityKey;
      }
      item.sourceArchived = delegationSource.archived;
      item.sourceArchivedByUnresolved = delegationSource.archivedByUnresolved;
    }
    if (run.startedAt !== null) item.startedAt = run.startedAt;
    if (run.endedAt !== null) item.endedAt = run.endedAt;
    const errorCode = boundedErrorCode(run.errorCode);
    if (errorCode) item.errorCode = errorCode;
    items.push(item);
  }

  // Only a Provider-acknowledged queue write is projected. Delivered intents
  // are intentionally omitted: their draining turn row is the outcome source,
  // and re-listing them here would duplicate that task with a weaker state.
  const seenQueued = new Set<string>();
  for (const intent of input.queuedMessages ?? []) {
    if (intent.userId !== input.userId || !hosts.has(intent.hostId)) continue;
    if (intent.state !== "queued" && intent.state !== "outcome_unknown") continue;
    if (
      !isSafeIdentityPart(intent.userId)
      || !isSafeIdentityPart(intent.hostId)
      || !isSafeIdentityPart(intent.threadId)
      || !isSafeIdentityPart(intent.clientMessageId)
      || !Number.isSafeInteger(intent.updatedAt)
      || intent.updatedAt < 0
    ) {
      continue;
    }
    const key = `${intent.hostId}\u0000${intent.threadId}\u0000${intent.clientMessageId}`;
    if (seenQueued.has(key)) continue;
    seenQueued.add(key);
    const availability = availabilityOf(input, intent.hostId);
    const item: TaskItem = {
      id: taskIdFor("queued_message", [
        intent.userId,
        intent.hostId,
        intent.threadId,
        intent.clientMessageId,
      ]),
      kind: "queued_message",
      state: intent.state === "queued" ? "queued" : "outcome_unknown",
      availability: availability.availability,
      provider: "codex",
      hostId: intent.hostId,
      hostName: hostNameOf(hosts, intent.hostId),
      conversationId: conversationIdentityKey({
        providerId: "codex",
        hostId: intent.hostId,
        nativeId: intent.threadId,
      }),
      updatedAt: intent.updatedAt,
      source: "queue_intent",
      sourceFreshness: availability.freshness,
      allowedActions: [],
    };
    if (intent.state === "outcome_unknown") item.endedAt = intent.updatedAt;
    const title = input.titleForThread?.(intent.hostId, intent.threadId);
    const boundedTitle = boundedText(title, TASK_TITLE_LIMIT);
    if (boundedTitle) item.title = boundedTitle;
    items.push(item);
  }

  // `host_operation` has no audit table in this slice.
  return items;
}

export interface TaskFilters {
  state?: TaskState;
  kind?: TaskKind;
  hostId?: string;
}

export function filterTaskItems(items: readonly TaskItem[], filters: TaskFilters): TaskItem[] {
  return items.filter((item) => {
    if (filters.state && item.state !== filters.state) return false;
    if (filters.kind && item.kind !== filters.kind) return false;
    if (filters.hostId && item.hostId !== filters.hostId) return false;
    return true;
  });
}
