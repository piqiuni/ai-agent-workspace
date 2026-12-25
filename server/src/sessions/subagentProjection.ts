import type { ProviderId } from "../contracts.js";
import type { SessionStatus, SessionSummary, TranscriptItem, TranscriptTurn } from "./types.js";

export type SubagentProvider = ProviderId | "unknown";

export type SubagentRunStatus =
  | "pending"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled"
  | "stale";

export type StaleSubagentReason =
  | "parent_daemon_exited"
  | "parent_turn_terminal"
  | "parent_inactive"
  | "heartbeat_timeout";

export interface NormalizedSubagentRun {
  id: string;
  parentSessionId: string;
  parentTurnId: string | null;
  provider: SubagentProvider;
  label: string;
  status: SubagentRunStatus;
  rawStatus: string;
  startedAt: number | null;
  updatedAt: number | null;
  completedAt: number | null;
  waitReason: string | null;
  error: string | null;
  staleCleared: boolean;
  staleReason: StaleSubagentReason | null;
}

export type TodoItemStatus = "pending" | "in_progress" | "completed" | "cancelled" | "blocked";

export interface NormalizedTodoItem {
  id: string;
  content: string;
  status: TodoItemStatus;
  activeForm: string | null;
  parentTurnId: string | null;
  source: "claude" | "codex" | "agy" | "markdown";
}

export type WaitingTargetKind = "background_task" | "subagent" | "pr_check" | "approval";

export interface WaitingTarget {
  kind: WaitingTargetKind;
  id: string;
  label: string;
  since: number | null;
}

export interface WaitingProjection {
  isWaiting: boolean;
  waitingCount: number;
  reasons: WaitingTarget[];
  breakdown: {
    backgroundTasks: number;
    subagents: number;
    prChecks: number;
    approvals: number;
  };
  heartbeatActive: boolean;
  heartbeatAt: number | null;
}

export interface SubagentCleanupContext {
  parentStatus: SessionStatus;
  parentTurnStatus?: string | null;
  parentDaemonAlive?: boolean;
  parentExitedAt?: number | null;
  staleAfterMs?: number;
  now?: number;
}

export interface ExternalWaitSignal {
  kind: WaitingTargetKind;
  id: string;
  label: string;
  status: string;
  since?: number | null;
  updatedAt?: number | null;
}

export interface SubagentTimelineProjection {
  subagents: NormalizedSubagentRun[];
  todos: NormalizedTodoItem[];
  waiting: WaitingProjection;
  staleClearedCount: number;
}

export const DEFAULT_SUBAGENT_STALE_MS = 15 * 60_000;
export const HEARTBEAT_FRESH_MS = 120_000;

const TERMINAL_TURN_STATUS_RE = /^(?:completed|complete|done|failed|error|cancelled|canceled|interrupted|aborted|outcome_unknown)$/i;
const SUBAGENT_TOOL_NAMES = new Set([
  "invoke_subagent",
  "subagent",
  "subagent_run",
  "spawn_agent",
  "collab_agent",
  "run_workflow",
  "task",
  "agent",
  "swarm",
  "wait_agent",
]);
const TODO_TOOL_NAMES = new Set([
  "todowrite",
  "todo_write",
  "update_plan",
  "updateplan",
  "write_todos",
]);

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmpty(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function epochMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === "string" && value.trim()) {
    const num = Number(value);
    if (Number.isFinite(num) && num > 0) {
      return num < 1e12 ? Math.round(num * 1000) : Math.round(num);
    }
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function detectProvider(
  explicitProvider: string | null | undefined,
  sessionId: string,
  fallbackProvider?: SubagentProvider,
): SubagentProvider {
  if (explicitProvider) {
    const low = explicitProvider.toLowerCase();
    if (low.includes("agy") || low.includes("antigravity")) return "agy";
    if (low.includes("claude")) return "claude-code";
    if (low.includes("codex")) return "codex";
  }
  if (fallbackProvider && fallbackProvider !== "unknown") return fallbackProvider;
  const lowId = sessionId.toLowerCase();
  if (lowId.includes("agy") || lowId.includes("antigravity")) return "agy";
  if (lowId.includes("claude")) return "claude-code";
  if (lowId.includes("codex")) return "codex";
  return "unknown";
}

export function normalizeSubagentStatus(raw: unknown): SubagentRunStatus {
  const value = (nonEmpty(raw) ?? "").toLowerCase().replace(/[\s-]+/g, "_");
  if (/^(?:running|in_progress|active|started|working|executing|streaming)$/.test(value)) {
    return "running";
  }
  if (/^(?:waiting|pending_approval|awaiting|sleeping|parked|blocked)$/.test(value)) {
    return "waiting";
  }
  if (/^(?:pending|queued|not_started|created)$/.test(value)) return "pending";
  if (/^(?:completed|complete|done|succeeded|success|ok|finished|exited_ok)$/.test(value)) {
    return "completed";
  }
  if (/^(?:cancelled|canceled|aborted|stopped|killed|interrupted)$/.test(value)) {
    return "cancelled";
  }
  if (/^(?:stale|orphaned|lost|timed_out_parent)$/.test(value)) return "stale";
  if (/^(?:failed|error|errored|crashed|timeout|timed_out)$/.test(value)) return "failed";
  return "pending";
}

export function normalizeTodoStatus(raw: unknown): TodoItemStatus {
  const value = (nonEmpty(raw) ?? "").toLowerCase().replace(/[\s-]+/g, "_");
  if (value === "in_progress" || value === "inprogress" || value === "active" || value === "doing" || value === "running") {
    return "in_progress";
  }
  if (value === "completed" || value === "complete" || value === "done" || value === "checked") {
    return "completed";
  }
  if (value === "cancelled" || value === "canceled" || value === "skipped" || value === "dropped") {
    return "cancelled";
  }
  if (value === "blocked" || value === "waiting") return "blocked";
  return "pending";
}

function parseArgsObject(item: TranscriptItem): Record<string, unknown> | null {
  const rawArgs = item.tool?.arguments;
  const rec = recordOf(rawArgs);
  if (rec) return rec;
  if (typeof item.tool?.argumentsText === "string" && item.tool.argumentsText.trim().startsWith("{")) {
    try {
      return recordOf(JSON.parse(item.tool.argumentsText) as unknown);
    } catch {
      return null;
    }
  }
  return recordOf(item.raw);
}

function extractSubagentFromItem(
  item: TranscriptItem,
  sessionId: string,
  turn: TranscriptTurn,
  defaultProvider: SubagentProvider,
): NormalizedSubagentRun | null {
  const toolNameRaw = nonEmpty(item.tool?.name) ?? nonEmpty(item.type) ?? "";
  const toolName = toolNameRaw.toLowerCase().replace(/[\s-]+/g, "_");
  const rawRecord = recordOf(item.raw);
  const explicitKind = nonEmpty(rawRecord?.kind ?? rawRecord?.subagentType ?? rawRecord?.subagent_type);
  const isSubagentTool =
    SUBAGENT_TOOL_NAMES.has(toolName) ||
    toolName.includes("subagent") ||
    Boolean(recordOf(rawRecord?.subagent)) ||
    Boolean(explicitKind && /subagent|worker|delegate/i.test(explicitKind));

  if (!isSubagentTool) return null;

  const args = parseArgsObject(item);
  const nested = recordOf(rawRecord?.subagent);
  const id =
    nonEmpty(nested?.id ?? nested?.subagentId ?? nested?.agentId) ??
    nonEmpty(args?.id ?? args?.subagentId ?? args?.agent_id ?? args?.task_id) ??
    nonEmpty(item.tool?.callId) ??
    item.id;
  const label = (
    nonEmpty(nested?.label ?? nested?.name ?? nested?.role ?? nested?.title) ??
    nonEmpty(args?.description ?? args?.name ?? args?.role ?? args?.prompt ?? args?.Task) ??
    nonEmpty(item.text) ??
    toolNameRaw
  ).slice(0, 120);
  const rawStatus =
    nonEmpty(nested?.status ?? item.tool?.status ?? rawRecord?.status ?? turn.status) ?? "pending";
  const status = normalizeSubagentStatus(rawStatus);
  const startedAt =
    epochMs(nested?.startedAt ?? nested?.started_at ?? rawRecord?.startedAt ?? rawRecord?.createdAt) ??
    turn.startedAt;
  const updatedAt =
    epochMs(nested?.updatedAt ?? nested?.updated_at ?? rawRecord?.updatedAt ?? rawRecord?.lastActivityAt) ??
    turn.completedAt ??
    startedAt;
  const completedAt =
    epochMs(nested?.completedAt ?? nested?.completed_at ?? rawRecord?.completedAt) ??
    (status === "completed" || status === "failed" || status === "cancelled" ? updatedAt : null);
  const waitReason =
    status === "waiting"
      ? nonEmpty(nested?.waitReason ?? rawRecord?.waitReason ?? args?.waitReason ?? label)
      : null;
  const error =
    nonEmpty(nested?.error ?? item.tool?.error ?? rawRecord?.error) ?? null;

  return {
    id,
    parentSessionId: sessionId,
    parentTurnId: turn.id,
    provider: detectProvider(nonEmpty(nested?.provider ?? rawRecord?.provider), sessionId, defaultProvider),
    label,
    status,
    rawStatus,
    startedAt,
    updatedAt,
    completedAt,
    waitReason,
    error,
    staleCleared: false,
    staleReason: null,
  };
}

function pushTodo(
  out: NormalizedTodoItem[],
  seen: Set<string>,
  todo: NormalizedTodoItem,
): void {
  const key = `${todo.id}:${todo.content}`;
  if (!todo.content || seen.has(key)) return;
  seen.add(key);
  out.push(todo);
}

function extractTodosFromItem(
  item: TranscriptItem,
  turnId: string,
  defaultProvider: SubagentProvider,
  out: NormalizedTodoItem[],
  seen: Set<string>,
): void {
  const toolName = (nonEmpty(item.tool?.name) ?? nonEmpty(item.type) ?? "")
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  const args = parseArgsObject(item);
  const rawRecord = recordOf(item.raw);

  // 1) Claude TodoWrite / AGY structured todos
  const todoList = Array.isArray(args?.todos)
    ? args.todos
    : Array.isArray(rawRecord?.todos)
      ? rawRecord.todos
      : null;
  if (todoList && (TODO_TOOL_NAMES.has(toolName) || todoList.length > 0)) {
    const source: NormalizedTodoItem["source"] =
      defaultProvider === "claude-code" ? "claude" : defaultProvider === "codex" ? "codex" : "agy";
    todoList.forEach((entry, idx) => {
      const rec = recordOf(entry);
      if (!rec) return;
      const content = nonEmpty(rec.content ?? rec.text ?? rec.title ?? rec.step);
      if (!content) return;
      pushTodo(out, seen, {
        id: nonEmpty(rec.id) ?? `${item.id}-todo-${idx + 1}`,
        content: content.slice(0, 240),
        status: normalizeTodoStatus(rec.status),
        activeForm: nonEmpty(rec.activeForm ?? rec.active_form),
        parentTurnId: turnId,
        source,
      });
    });
    return;
  }

  // 2) Codex update_plan / ACP plan entries
  const planEntries = Array.isArray(args?.plan)
    ? args.plan
    : Array.isArray(rawRecord?.entries)
      ? rawRecord.entries
      : Array.isArray(rawRecord?.plan)
        ? rawRecord.plan
        : null;
  if (planEntries && (toolName === "plan" || toolName === "update_plan" || planEntries.length > 0)) {
    const source: NormalizedTodoItem["source"] = defaultProvider === "agy" ? "agy" : "codex";
    planEntries.forEach((entry, idx) => {
      const rec = recordOf(entry);
      if (!rec) return;
      const content = nonEmpty(rec.step ?? rec.content ?? rec.title ?? rec.text);
      if (!content) return;
      pushTodo(out, seen, {
        id: nonEmpty(rec.id) ?? `${item.id}-plan-${idx + 1}`,
        content: content.slice(0, 240),
        status: normalizeTodoStatus(rec.status),
        activeForm: nonEmpty(rec.activeForm ?? rec.active_form),
        parentTurnId: turnId,
        source,
      });
    });
    return;
  }

  // 3) Markdown checklist lines inside plan items
  if (toolName === "plan" && typeof item.text === "string" && item.text.trim()) {
    const lines = item.text.split(/\r?\n/);
    lines.forEach((line, idx) => {
      const match = /^\s*[-*]\s+\[([ xX/~-])\]\s+(.+)$/.exec(line);
      if (!match) return;
      const marker = match[1]!.toLowerCase();
      const status: TodoItemStatus =
        marker === "x"
          ? "completed"
          : marker === "/" || marker === "~"
            ? "in_progress"
            : marker === "-"
              ? "cancelled"
              : "pending";
      pushTodo(out, seen, {
        id: `${item.id}-md-${idx + 1}`,
        content: match[2]!.trim().slice(0, 240),
        status,
        activeForm: null,
        parentTurnId: turnId,
        source: "markdown",
      });
    });
  }
}

/**
 * Clears stale "running" or "waiting" subagent statuses whose parent daemon or
 * turn has already exited/crashed/terminated, or whose heartbeat timed out
 * (Paseo #14758 / #14276 class recovery).
 */
export function cleanupStaleRunningSubagents(
  runs: readonly NormalizedSubagentRun[],
  context: SubagentCleanupContext,
): { runs: NormalizedSubagentRun[]; staleClearedCount: number } {
  const now = context.now ?? Date.now();
  const staleAfterMs = Math.max(1_000, context.staleAfterMs ?? DEFAULT_SUBAGENT_STALE_MS);
  const parentTurnTerminal = Boolean(
    context.parentTurnStatus && TERMINAL_TURN_STATUS_RE.test(context.parentTurnStatus.trim()),
  );
  const parentInactive =
    context.parentStatus === "idle" ||
    context.parentStatus === "error" ||
    context.parentStatus === "unknown";
  let staleClearedCount = 0;

  const reconciled = runs.map((run) => {
    if (run.status !== "running" && run.status !== "waiting") return run;

    let reason: StaleSubagentReason | null = null;
    if (context.parentDaemonAlive === false) {
      reason = "parent_daemon_exited";
    } else if (parentTurnTerminal) {
      reason = "parent_turn_terminal";
    } else if (
      typeof context.parentExitedAt === "number" &&
      Number.isFinite(context.parentExitedAt) &&
      (run.startedAt === null || run.startedAt <= context.parentExitedAt)
    ) {
      reason = "parent_daemon_exited";
    } else if (parentInactive) {
      reason = "parent_inactive";
    } else {
      const lastBeat = run.updatedAt ?? run.startedAt ?? 0;
      if (lastBeat > 0 && now - lastBeat > staleAfterMs) {
        reason = "heartbeat_timeout";
      }
    }

    if (!reason) return run;
    staleClearedCount += 1;
    const nextStatus: SubagentRunStatus = run.error ? "failed" : "stale";
    return {
      ...run,
      status: nextStatus,
      completedAt: run.completedAt ?? context.parentExitedAt ?? now,
      waitReason: null,
      staleCleared: true,
      staleReason: reason,
    };
  });

  return { runs: reconciled, staleClearedCount };
}

/**
 * Reconciles a session summary's `running` / `waiting` status when its parent
 * daemon is dead or its activity timestamp is stale past `staleAfterMs`.
 */
export function reconcileStaleParentSessionStatus(
  status: SessionStatus,
  updatedAt: number | null,
  options: {
    daemonAlive?: boolean;
    staleAfterMs?: number;
    now?: number;
  } = {},
): { status: SessionStatus; staleCleared: boolean; heartbeatActive: boolean } {
  const now = options.now ?? Date.now();
  const staleAfterMs = Math.max(1_000, options.staleAfterMs ?? HEARTBEAT_FRESH_MS);
  if (status !== "running" && status !== "waiting") {
    return { status, staleCleared: false, heartbeatActive: false };
  }
  if (options.daemonAlive === false) {
    return { status: "idle", staleCleared: true, heartbeatActive: false };
  }
  const stamp = updatedAt ?? 0;
  if (stamp <= 0 || now - stamp > staleAfterMs) {
    return { status: "idle", staleCleared: true, heartbeatActive: false };
  }
  return { status, staleCleared: false, heartbeatActive: true };
}

export function projectWaitingState(input: {
  sessionStatus: SessionStatus;
  subagents: readonly NormalizedSubagentRun[];
  externalSignals?: readonly ExternalWaitSignal[];
  pendingApprovalCount?: number;
  parentDaemonAlive?: boolean;
  lastHeartbeatAt?: number | null;
  heartbeatFreshMs?: number;
  now?: number;
}): WaitingProjection {
  const now = input.now ?? Date.now();
  const freshMs = Math.max(1_000, input.heartbeatFreshMs ?? HEARTBEAT_FRESH_MS);
  const reasons: WaitingTarget[] = [];
  let backgroundTasks = 0;
  let subagentsCount = 0;
  let prChecks = 0;
  const approvals = Math.max(0, Math.trunc(input.pendingApprovalCount ?? 0));
  let newestBeat: number | null =
    typeof input.lastHeartbeatAt === "number" && input.lastHeartbeatAt > 0
      ? input.lastHeartbeatAt
      : null;

  const trackBeat = (ts: number | null | undefined) => {
    if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) {
      newestBeat = newestBeat === null ? ts : Math.max(newestBeat, ts);
    }
  };

  for (const run of input.subagents) {
    if (run.staleCleared) continue;
    if (run.status === "waiting" || run.status === "running") {
      subagentsCount += 1;
      trackBeat(run.updatedAt ?? run.startedAt);
      reasons.push({
        kind: "subagent",
        id: run.id,
        label: run.waitReason ?? run.label,
        since: run.startedAt,
      });
    }
  }

  for (const signal of input.externalSignals ?? []) {
    const normalized = normalizeSubagentStatus(signal.status);
    if (normalized !== "running" && normalized !== "waiting" && normalized !== "pending") {
      continue;
    }
    trackBeat(signal.updatedAt ?? signal.since ?? null);
    reasons.push({
      kind: signal.kind,
      id: signal.id,
      label: signal.label,
      since: signal.since ?? null,
    });
    if (signal.kind === "background_task") backgroundTasks += 1;
    else if (signal.kind === "subagent") subagentsCount += 1;
    else if (signal.kind === "pr_check") prChecks += 1;
  }

  for (let i = 0; i < approvals; i += 1) {
    reasons.push({
      kind: "approval",
      id: `approval-${i + 1}`,
      label: "Pending approval",
      since: null,
    });
  }

  const waitingCount = backgroundTasks + subagentsCount + prChecks + approvals;
  const isWaiting =
    input.parentDaemonAlive !== false &&
    (waitingCount > 0 || input.sessionStatus === "waiting");
  const heartbeatActive =
    input.parentDaemonAlive !== false &&
    (isWaiting || input.sessionStatus === "running") &&
    newestBeat !== null &&
    now - newestBeat <= freshMs;

  return {
    isWaiting,
    waitingCount,
    reasons,
    breakdown: {
      backgroundTasks,
      subagents: subagentsCount,
      prChecks,
      approvals,
    },
    heartbeatActive,
    heartbeatAt: heartbeatActive ? newestBeat : null,
  };
}

/**
 * Projects normalized subagent runs, todo checklists (preserving `in_progress`),
 * crash-recovery stale-running cleanup, and waiting/heartbeat metadata for a
 * session transcript.
 */
export function projectSessionSubagentTimeline(
  session: Pick<
    SessionSummary,
    "id" | "source" | "status" | "updatedAt" | "lastTurnStatus"
  >,
  turns: readonly TranscriptTurn[],
  options: {
    parentDaemonAlive?: boolean;
    parentExitedAt?: number | null;
    staleAfterMs?: number;
    heartbeatFreshMs?: number;
    externalSignals?: readonly ExternalWaitSignal[];
    pendingApprovalCount?: number;
    now?: number;
  } = {},
): SubagentTimelineProjection {
  const provider = detectProvider(session.source, session.id);
  const subagentMap = new Map<string, NormalizedSubagentRun>();
  const todos: NormalizedTodoItem[] = [];
  const seenTodos = new Set<string>();

  for (const turn of turns) {
    for (const item of turn.items) {
      const subagent = extractSubagentFromItem(item, session.id, turn, provider);
      if (subagent) {
        const existing = subagentMap.get(subagent.id);
        if (!existing || (subagent.updatedAt ?? 0) >= (existing.updatedAt ?? 0)) {
          subagentMap.set(subagent.id, {
            ...subagent,
            startedAt: existing?.startedAt ?? subagent.startedAt,
          });
        }
      }
      extractTodosFromItem(item, turn.id, provider, todos, seenTodos);
    }
  }

  const latestTurn = turns.at(-1);
  const { runs, staleClearedCount } = cleanupStaleRunningSubagents(
    [...subagentMap.values()],
    {
      parentStatus: session.status,
      parentTurnStatus: session.lastTurnStatus ?? latestTurn?.status ?? null,
      parentDaemonAlive: options.parentDaemonAlive,
      parentExitedAt: options.parentExitedAt,
      staleAfterMs: options.staleAfterMs,
      now: options.now,
    },
  );

  // Latest TodoWrite/update_plan snapshot wins per content while strictly keeping in_progress.
  const waiting = projectWaitingState({
    sessionStatus: session.status,
    subagents: runs,
    externalSignals: options.externalSignals,
    pendingApprovalCount: options.pendingApprovalCount,
    parentDaemonAlive: options.parentDaemonAlive,
    lastHeartbeatAt: session.updatedAt,
    heartbeatFreshMs: options.heartbeatFreshMs,
    now: options.now,
  });

  return {
    subagents: runs,
    todos,
    waiting,
    staleClearedCount,
  };
}
