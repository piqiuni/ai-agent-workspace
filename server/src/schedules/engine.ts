import {
  attachScheduledTaskRunSession,
  finishScheduledTaskRun,
  getHost,
  getScheduledTask,
  insertScheduledTaskRun,
  listDueScheduledTasks,
  listRunningScheduledTaskRuns,
  updateScheduledTask,
  type HostRow,
  type ScheduledTaskRow,
  type ScheduledTaskRunRow,
  type ScheduledTaskRunTrigger,
} from "../db.js";
import type { ProviderId } from "../contracts.js";
import { isHostDisabled } from "../hostDisabled.js";
import { acpSessionFor } from "../providers/acp.js";
import { isLocalAgyResumeActive } from "../providers/agy/localResume.js";
import {
  activeLocalClaudeTurns,
  inspectLocalClaudeSessionOccupancy,
  isWithinLocalClaudeHubGrace,
  normalizeClaudeSessionId,
} from "../providers/claude/localResume.js";
import {
  createAndDispatchSession,
  type HandoffCreateAndSendParams,
  type HandoffDispatchResult,
} from "../sessions/handoffDispatch.js";
import { computeNextRunAt } from "./cron.js";

export type ScheduleDispatcher = (
  params: HandoffCreateAndSendParams,
) => Promise<HandoffDispatchResult>;

export type BackgroundWorkChecker = (params: {
  userId: string;
  host: HostRow;
  provider: ProviderId;
  sessionId: string;
}) => boolean;

export function defaultHasRunningBackgroundWork(params: {
  userId: string;
  host: HostRow;
  provider: ProviderId;
  sessionId: string;
}): boolean {
  try {
    if (params.provider === "claude-code") {
      const nativeId = normalizeClaudeSessionId(params.sessionId);
      if (!nativeId) return false;
      if (activeLocalClaudeTurns.has(nativeId)) return true;
      if (params.host.config.kind !== "local") return false;
      const occ = inspectLocalClaudeSessionOccupancy({
        claudeHome: params.host.config.claudeHome || "~/.claude",
        rawId: nativeId,
        inHubGrace: isWithinLocalClaudeHubGrace(nativeId),
      });
      return Boolean(occ.hasActiveBackgroundSubagents);
    }
    if (params.provider === "agy") {
      const cid = params.sessionId.startsWith("agy:") ? params.sessionId.slice(4) : params.sessionId;
      const acp = acpSessionFor(params.userId, params.host.id, cid);
      if (acp && (acp.status === "running" || acp.status === "waiting")) return true;
      if (params.host.config.kind === "local" && isLocalAgyResumeActive(cid)) return true;
      return false;
    }
    return false;
  } catch {
    return false;
  }
}

export interface TriggerScheduleResult {
  schedule: ScheduledTaskRow;
  run: ScheduledTaskRunRow;
}

const POLL_INTERVAL_MS = 15_000;
const inFlightSchedules = new Set<string>();
let pollTimer: NodeJS.Timeout | null = null;
let tickBusy = false;

export function reconcileRunningScheduledRuns(
  nowMs = Date.now(),
  hasRunningBackgroundWork: BackgroundWorkChecker = defaultHasRunningBackgroundWork,
): number {
  let finalized = 0;
  for (const run of listRunningScheduledTaskRuns(32)) {
    if (!run.sessionId || inFlightSchedules.has(run.scheduleId)) continue;
    const host = getHost(run.userId, run.hostId);
    if (host && hasRunningBackgroundWork({ userId: run.userId, host, provider: run.provider, sessionId: run.sessionId })) {
      continue;
    }
    finishScheduledTaskRun(run.id, {
      status: "succeeded",
      sessionId: run.sessionId,
      turnId: run.turnId ?? null,
      summary: run.summary ?? `${run.provider} session ${run.sessionId}`,
      finishedAt: nowMs,
    });
    updateScheduledTask(run.userId, run.scheduleId, {
      lastStatus: "succeeded",
      lastSessionId: run.sessionId,
    });
    finalized += 1;
  }
  return finalized;
}

export async function triggerScheduleNow(
  userId: string,
  scheduleId: string,
  trigger: ScheduledTaskRunTrigger,
  dispatcher: ScheduleDispatcher = createAndDispatchSession,
  hasRunningBackgroundWork: BackgroundWorkChecker = defaultHasRunningBackgroundWork,
): Promise<TriggerScheduleResult> {
  const task = getScheduledTask(userId, scheduleId);
  if (!task) {
    throw Object.assign(new Error("Scheduled task not found"), { status: 404, code: "not_found" });
  }
  if (inFlightSchedules.has(scheduleId)) {
    throw Object.assign(new Error("Scheduled task is already running"), {
      status: 409,
      code: "already_running",
    });
  }

  const startedAt = Date.now();
  const nextRunAt = task.enabled
    ? computeNextRunAt(task.scheduleKind, task.scheduleExpr, startedAt, task.timezone)
    : null;

  const run = insertScheduledTaskRun({
    scheduleId: task.id,
    userId: task.userId,
    hostId: task.hostId,
    provider: task.provider,
    trigger,
    startedAt,
  });

  updateScheduledTask(userId, task.id, {
    lastRunAt: startedAt,
    lastStatus: "running",
    nextRunAt,
  });

  // Initialization above is synchronous. Only claim the lock once it succeeds.
  inFlightSchedules.add(scheduleId);
  try {
    const host = getHost(userId, task.hostId);
    if (!host) {
      throw new Error(`Target Host "${task.hostId}" not found`);
    }
    if (isHostDisabled(host.config)) {
      throw new Error(`Target Host "${host.config.name}" is disabled`);
    }

    const dispatched = await dispatcher({
      userId,
      host,
      provider: task.provider,
      text: task.prompt,
      cwd: task.cwd || null,
      model: task.model,
      effort: task.effort,
      permission: task.permission,
    });

    const summary = dispatched.title?.trim() || `${task.provider} session ${dispatched.sessionId}`;
    if (hasRunningBackgroundWork({ userId, host, provider: task.provider, sessionId: dispatched.sessionId })) {
      const stillRunning =
        attachScheduledTaskRunSession(run.id, {
          sessionId: dispatched.sessionId,
          turnId: dispatched.turnId ?? null,
          summary,
        }) ?? run;
      const updatedSchedule =
        updateScheduledTask(userId, task.id, {
          lastStatus: "running",
          lastSessionId: dispatched.sessionId,
        }) ?? task;
      return { schedule: updatedSchedule, run: stillRunning };
    }

    const finishedRun =
      finishScheduledTaskRun(run.id, {
        status: "succeeded",
        sessionId: dispatched.sessionId,
        turnId: dispatched.turnId ?? null,
        summary,
      }) ?? run;

    const updatedSchedule =
      updateScheduledTask(userId, task.id, {
        lastStatus: "succeeded",
        lastSessionId: dispatched.sessionId,
      }) ?? task;

    return { schedule: updatedSchedule, run: finishedRun };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const finishedRun =
      finishScheduledTaskRun(run.id, {
        status: "failed",
        error: message,
      }) ?? run;

    const updatedSchedule =
      updateScheduledTask(userId, task.id, {
        lastStatus: "failed",
      }) ?? task;

    return { schedule: updatedSchedule, run: finishedRun };
  } finally {
    inFlightSchedules.delete(scheduleId);
  }
}

export async function tickScheduleEngine(
  nowMs = Date.now(),
  dispatcher: ScheduleDispatcher = createAndDispatchSession,
  hasRunningBackgroundWork: BackgroundWorkChecker = defaultHasRunningBackgroundWork,
): Promise<TriggerScheduleResult[]> {
  if (tickBusy) return [];
  tickBusy = true;
  const results: TriggerScheduleResult[] = [];
  try {
    reconcileRunningScheduledRuns(nowMs, hasRunningBackgroundWork);
    const due = listDueScheduledTasks(nowMs, 16);
    for (const task of due) {
      if (inFlightSchedules.has(task.id)) continue;
      // Another dispatch may have yielded long enough for a pause, edit or manual run.
      const current = getScheduledTask(task.userId, task.id);
      if (!current?.enabled || current.nextRunAt == null || current.nextRunAt > nowMs ||
          current.nextRunAt !== task.nextRunAt || current.lastRunAt !== task.lastRunAt) continue;
      results.push(await triggerScheduleNow(task.userId, task.id, "cron", dispatcher, hasRunningBackgroundWork));
    }
    return results;
  } finally {
    tickBusy = false;
  }
}

export function isScheduleEngineActive(): boolean {
  return pollTimer !== null;
}

export function startScheduleEngine(
  dispatcher: ScheduleDispatcher = createAndDispatchSession,
): void {
  if (pollTimer) return;
  if (process.env.NODE_ENV === "test" || process.env.SOVREL_DISABLE_SCHEDULER === "1") {
    return;
  }
  pollTimer = setInterval(() => {
    void tickScheduleEngine(Date.now(), dispatcher);
  }, POLL_INTERVAL_MS);
  pollTimer.unref?.();
}

export function stopScheduleEngine(): void {
  if (!pollTimer) return;
  clearInterval(pollTimer);
  pollTimer = null;
}
