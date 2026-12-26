import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  clearFailedTurnActivity,
  clearTurnFailures,
  listDelegationRuntimeRuns,
  listDelegations,
  listHostEvents,
  listHosts,
  listQueuedMessageIntents,
  listTaskOperations,
  listTurnActivity,
  listTurnFailures,
  type HostRow,
} from "../db.js";
import { agentHostState } from "../agents.js";
import { observedConnectionFor, pendingRequestsSnapshotFor } from "../hub.js";
import { classifyServerRequest } from "../requestInventory.js";
import { cachedSummary } from "../sessions.js";
import { projectDelegationSources } from "../sessionRelations.js";
import {
  TASK_KINDS,
  TASK_STATES,
  decodeTaskCursor,
  filterTaskItems,
  pageTaskItems,
  parseTaskId,
  projectTasks,
  type HostAvailabilityEvidence,
  type TaskAvailability,
  type TaskItem,
  type TaskKind,
  type TaskPendingApproval,
  type TaskState,
} from "../taskProjection.js";

export const tasksRouter = express.Router();

const TASK_AVAILABILITY_EVENT_TTL_MS = 5 * 60_000;

function userIdOf(req: Request): string {
  return (req as AuthenticatedRequest).user!.id;
}

/**
 * A live connection or Agent heartbeat can prove `reachable`. A persisted
 * `online` event cannot: the Gateway may have restarted or the link may since
 * have dropped without a new settlement. A persisted failure still reports
 * `offline` as the last known state.
 */
export function availabilityForHost(
  userId: string,
  host: HostRow,
  now: number,
): HostAvailabilityEvidence {
  if (host.config.enabled === false) {
    return { availability: "unknown", freshness: "unknown" };
  }
  if (host.config.kind === "agent") {
    const state = agentHostState(userId, host.id);
    return {
      availability: state.state === "online" ? "reachable" : "offline",
      freshness: "live",
    };
  }
  const connection = observedConnectionFor(userId, host.id);
  if (connection) {
    const status = connection.state.status;
    const availability: TaskAvailability =
      status === "online"
        ? "reachable"
        : status === "offline" || status === "auth-required"
          ? "offline"
          : "unknown";
    return { availability, freshness: "live" };
  }
  const event = listHostEvents(userId, { hostId: host.id, limit: 1 })[0];
  if (!event) return { availability: "unknown", freshness: "unknown" };
  return {
    availability: event.status === "online" ? "unknown" : "offline",
    freshness: now - event.at <= TASK_AVAILABILITY_EVENT_TTL_MS ? "recent" : "stale",
  };
}

function allTaskItems(userId: string, now: number): TaskItem[] {
  const hosts = listHosts(userId);
  const hostMap = new Map(hosts.map((host) => [host.id, host]));
  const availability = new Map(
    hosts.map((host) => [host.id, availabilityForHost(userId, host, now)]),
  );
  const pendingApprovals = hosts.flatMap((host) =>
    pendingRequestsSnapshotFor(userId, host.id).requests.flatMap((request) => {
      if (classifyServerRequest(request.method) !== "approval") return [];
      const threadId =
        typeof request.params.threadId === "string" ? request.params.threadId : "";
      const turnId =
        typeof request.params.turnId === "string" ? request.params.turnId : "";
      // ACP permissions have a session and tool-call identity, but no turn ID.
      // They stay read-only rows in the approval inbox rather than becoming a
      // task with an invented turn key.
      if (!threadId || !turnId) return [];
      return [{
        userId,
        hostId: host.id,
        requestId: String(request.id),
        threadId,
        turnId,
        at: request.at,
      } satisfies TaskPendingApproval];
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
      cachedSummary(hostId, threadId)?.title ?? null,
  });
}

function parseLimit(req: Request, res: Response): number | null {
  const raw = req.query.limit;
  if (raw === undefined) return 50;
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    res.status(400).json({ error: "limit is invalid", code: "validation_failed" });
    return null;
  }
  return Math.min(Math.max(Math.trunc(value), 1), 200);
}

function rejectTaskFilter(res: Response, field: string): void {
  res.status(400).json({ error: `${field} is invalid`, code: "validation_failed" });
}

/**
 * Read-only current-user task index. This route never probes a Host, asks a
 * Provider for status, retries, or replays an action. Host availability is a
 * separate field and cannot convert a persisted task outcome.
 */
tasksRouter.get("/", requireUser, (req: Request, res: Response) => {
  const userId = userIdOf(req);
  const now = Date.now();

  const stateValue = typeof req.query.state === "string" ? req.query.state : "";
  if (stateValue && !(TASK_STATES as readonly string[]).includes(stateValue)) {
    rejectTaskFilter(res, "state");
    return;
  }
  const kindValue = typeof req.query.kind === "string" ? req.query.kind : "";
  if (kindValue && !(TASK_KINDS as readonly string[]).includes(kindValue)) {
    rejectTaskFilter(res, "kind");
    return;
  }
  const hostId = typeof req.query.hostId === "string" ? req.query.hostId : "";
  if (hostId && !listHosts(userId).some((host) => host.id === hostId)) {
    res.status(404).json({ error: "host not found", code: "not_found" });
    return;
  }
  const limit = parseLimit(req, res);
  if (limit === null) return;

  let after = null;
  if (req.query.cursor !== undefined) {
    const cursor = typeof req.query.cursor === "string" ? req.query.cursor : "";
    after = decodeTaskCursor(cursor);
    if (!after) {
      res.status(400).json({ error: "cursor is invalid", code: "validation_failed" });
      return;
    }
  }

  const filtered = filterTaskItems(allTaskItems(userId, now), {
    state: stateValue ? (stateValue as TaskState) : undefined,
    kind: kindValue ? (kindValue as TaskKind) : undefined,
    hostId: hostId || undefined,
  });
  const page = pageTaskItems(filtered, limit, after);
  res.json({ tasks: page.items, nextCursor: page.nextCursor, generatedAt: now });
});

tasksRouter.post("/clear-failed", requireUser, (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  const userId = userIdOf(req);
  const rawHostId =
    req.body && typeof req.body === "object" && typeof (req.body as { hostId?: unknown }).hostId === "string"
      ? (req.body as { hostId: string }).hostId.trim()
      : "";
  if (rawHostId && !listHosts(userId).some((host) => host.id === rawHostId)) {
    res.status(404).json({ error: "host not found", code: "not_found" });
    return;
  }
  const clearedFailures = clearTurnFailures(userId, rawHostId || undefined);
  const clearedActivity = clearFailedTurnActivity(userId, rawHostId || undefined);
  res.json({ ok: true, clearedFailures, clearedActivity });
});

tasksRouter.get("/:taskId/operations", requireUser, (req: Request, res: Response) => {
  const userId = userIdOf(req);
  const taskId = String(req.params.taskId ?? "");
  if (parseTaskId(taskId) === null) {
    res.status(404).json({ error: "task not found", code: "not_found" });
    return;
  }
  const tasks = allTaskItems(userId, Date.now());
  if (!tasks.some((task) => task.id === taskId)) {
    res.status(404).json({ error: "task not found", code: "not_found" });
    return;
  }
  const limit = parseLimit(req, res);
  if (limit === null) return;
  const operations = listTaskOperations(userId, taskId, limit).map((operation) => ({
    operationId: operation.operationId,
    action: operation.action,
    outcome: operation.outcome,
    providerCode: operation.providerCode,
    createdAt: operation.createdAt,
    settledAt: operation.settledAt,
  }));
  res.json({ taskId, operations });
});
