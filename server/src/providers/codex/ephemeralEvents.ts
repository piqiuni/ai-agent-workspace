import { observeCodexNotification, type ObservedCodexEvent } from "../../codexProtocolObserver.js";
import {
  getHost,
  markQueuedMessagesDelivered,
  recordTurnActivity,
  recordTurnFailure,
  type HostRow,
} from "../../db.js";
import type { Notification } from "../../rpc/transport.js";
import type { HostEvent } from "../../rpc/host-connection.js";
import { terminalTurnFailureFromNotification } from "../../turnEvents.js";
import { recordSpeedEvent } from "../../usage/speedTracker.js";

export type ObservedForwarder = (
  userId: string,
  hostId: string,
  observed: ObservedCodexEvent,
) => void;

const eventListeners = new Map<string, Set<(event: HostEvent) => void>>();
let observedForwarder: ObservedForwarder | null = null;

export function setEphemeralObservedForwarder(forwarder: ObservedForwarder | null): void {
  observedForwarder = forwarder;
}

function listenerKey(userId: string, hostId: string, threadId: string): string {
  return `${userId}\0${hostId}\0${threadId}`;
}

export function emitEphemeralEvent(
  userId: string,
  hostId: string,
  threadId: string,
  event: HostEvent,
): void {
  const listeners = eventListeners.get(listenerKey(userId, hostId, threadId));
  if (!listeners || listeners.size === 0) return;
  for (const listener of [...listeners]) {
    try {
      listener(event);
    } catch {
      /* isolate listener errors from worker lifecycle */
    }
  }
}

export function subscribeEphemeralCodexEvents(
  userId: string,
  hostId: string,
  threadId: string,
  listener: (event: HostEvent) => void,
): () => void {
  const key = listenerKey(userId, hostId, threadId);
  let bucket = eventListeners.get(key);
  if (!bucket) {
    bucket = new Set();
    eventListeners.set(key, bucket);
  }
  bucket.add(listener);
  return () => {
    const current = eventListeners.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) eventListeners.delete(key);
  };
}

export function isTerminalTurnNotification(method: string): boolean {
  return method === "turn/completed" || method === "turn/failed" || method === "turn/interrupted";
}

export function terminalTurnStatus(method: string, params: Record<string, unknown>): string {
  if (method === "turn/failed") return "failed";
  if (method === "turn/interrupted") return "interrupted";
  const turn = params.turn as Record<string, unknown> | undefined;
  return String(turn?.status ?? params.status ?? "completed").toLowerCase() || "completed";
}

function extractDeltaText(method: string, params: Record<string, unknown>): string {
  if (typeof params.delta === "string") return params.delta;
  if (typeof params.text === "string" && /delta/i.test(method)) return params.text;
  const msg = params.msg as Record<string, unknown> | undefined;
  return msg && typeof msg.delta === "string" ? msg.delta : "";
}

function extractTokenUsage(
  params: Record<string, unknown>,
): { outputTokens: number | null; totalTokens: number | null } | null {
  const usage =
    (params.tokenUsage as Record<string, unknown> | undefined) ??
    (params.total_token_usage as Record<string, unknown> | undefined) ??
    ((params.info as Record<string, unknown> | undefined)?.total_token_usage as
      | Record<string, unknown>
      | undefined);
  if (!usage || typeof usage !== "object") return null;
  const outputRaw = usage.outputTokens ?? usage.output_tokens;
  const totalRaw = usage.totalTokens ?? usage.total_tokens;
  const outputTokens = typeof outputRaw === "number" && Number.isFinite(outputRaw) ? outputRaw : null;
  const totalTokens = typeof totalRaw === "number" && Number.isFinite(totalRaw) ? totalRaw : null;
  return outputTokens === null && totalTokens === null ? null : { outputTokens, totalTokens };
}

export function recordEphemeralNotificationMetrics(options: {
  userId: string;
  host: HostRow;
  threadId: string;
  model: string | null;
  shuttingDown: boolean;
  notification: Notification;
  onObserved?: ObservedForwarder;
  onTurnStarted?: (turnId: string) => void;
  onSpeedStopped?: () => void;
}): void {
  const { userId, host, threadId, model, shuttingDown, notification } = options;
  const { method, params } = notification;
  try {
    const failure = terminalTurnFailureFromNotification(notification);
    if (failure && getHost(userId, host.id)) {
      recordTurnFailure({
        userId,
        hostId: host.id,
        threadId: failure.threadId,
        turnId: failure.turnId,
        errorCode: failure.errorCode,
        error: failure.error,
        at: failure.at,
      });
    }
  } catch {
    /* best-effort failure history */
  }

  const observed = observeCodexNotification(notification);
  if (observed) {
    if (observed.kind === "turn" && getHost(userId, host.id)) {
      try {
        recordTurnActivity({
          userId,
          hostId: host.id,
          threadId: observed.threadId,
          turnId: observed.turnId,
          status:
            observed.status === "started"
              ? "running"
              : (observed.status as "completed" | "failed" | "interrupted" | "canceled"),
          at: observed.at,
        });
      } catch {
        /* best-effort activity history */
      }
      if (observed.status === "started") {
        try {
          markQueuedMessagesDelivered({
            userId,
            hostId: host.id,
            threadId: observed.threadId,
            turnId: observed.turnId,
            at: observed.at,
          });
        } catch {
          /* best-effort queue delivery tracking */
        }
      }
    }
    (options.onObserved ?? observedForwarder)?.(userId, host.id, observed);
  }

  const speedBase = {
    userId,
    hostId: host.id,
    hostName: host.config.name,
    provider: "codex" as const,
    sessionId: threadId,
    model,
  };
  if (method === "turn/started") {
    const startedId = String(
      (params.turn as Record<string, unknown> | undefined)?.id ?? params.turnId ?? "",
    );
    if (startedId) options.onTurnStarted?.(startedId);
    recordSpeedEvent({ ...speedBase, active: true });
    return;
  }
  if (isTerminalTurnNotification(method)) {
    options.onSpeedStopped?.();
    recordSpeedEvent({ ...speedBase, active: false });
    return;
  }
  const delta = extractDeltaText(method, params);
  if (delta) {
    recordSpeedEvent({
      ...speedBase,
      deltaOutputTokens: Math.max(1, Math.ceil(delta.length / 4)),
      active: true,
    });
    return;
  }
  const usage = extractTokenUsage(params);
  if (usage) {
    recordSpeedEvent({
      ...speedBase,
      cumulativeOutputTokens: usage.outputTokens,
      cumulativeTotalTokens: usage.totalTokens,
      active: !shuttingDown,
    });
  }
}
