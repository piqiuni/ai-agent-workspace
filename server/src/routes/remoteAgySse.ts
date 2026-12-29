import type { Request, Response } from "express";
import { conversationIdentityKey } from "../contracts.js";
import { getConversationState, type HostRow } from "../db.js";
import { acpSessionFor, subscribeAcpState } from "../providers/acp.js";
import { subscribeAcpSessionActivated, type AcpSessionState } from "../providers/acp/sessionStore.js";
import { rememberSummary } from "../sessions/cache.js";
import {
  REMOTE_AGY_ACTIVE_POLL_MS,
  REMOTE_AGY_IDLE_POLL_MS,
  readRemoteAgySessionTranscriptChecked,
  recordRemoteAgySpeedEvent,
} from "../sessions/remoteAgySessions.js";
import type { SessionSummary } from "../sessions/types.js";

export function shouldForceRemoteAgyStatusRefresh(input: {
  status: string;
  externalBusy: boolean;
  externalExpiresAt: number | null;
  now?: number;
}): boolean {
  if (input.status !== "running" && !input.externalBusy) return false;
  if (input.externalExpiresAt === null) return true;
  return (input.now ?? Date.now()) >= input.externalExpiresAt;
}

export function computeRemoteIdleBackoffDelayMs(input: {
  status: string;
  externalBusy: boolean;
  unchangedTicks: number;
  lastSnapshotElapsedMs: number;
}): number {
  const active = input.status === "running" || input.externalBusy;
  const baseDelay = active
    ? REMOTE_AGY_ACTIVE_POLL_MS
    : Math.min(60_000, REMOTE_AGY_IDLE_POLL_MS * 2 ** Math.min(Math.max(0, input.unchangedTicks), 3));
  if (input.lastSnapshotElapsedMs >= 2_000) {
    return Math.min(60_000, Math.max(baseDelay, input.lastSnapshotElapsedMs * 2));
  }
  return baseDelay;
}

export function enrichRemoteAgySummary<T extends SessionSummary>(
  userId: string,
  hostId: string,
  summary: T,
): T & { customTitle?: string | null } {
  const nativeId = summary.id.startsWith("agy:") ? summary.id.slice(4) : summary.id;
  const identityKey = conversationIdentityKey({
    providerId: "agy",
    hostId,
    nativeId,
  });
  const savedCustomTitle = getConversationState(userId, identityKey)?.customTitle ?? null;
  const enriched = savedCustomTitle
    ? { ...summary, customTitle: savedCustomTitle, title: savedCustomTitle }
    : summary;
  rememberSummary(hostId, enriched.id, enriched);
  if (nativeId !== enriched.id) rememberSummary(hostId, nativeId, enriched);
  return enriched;
}

/**
 * Serves a unified SSE stream for SSH AGY conversations:
 * - Attaches immediately to an active ACP session when present.
 * - Falls back to stat-gated SSH transcript polling with exponential backoff.
 * - Switches seamlessly into live ACP streaming the instant `POST .../messages`
 *   hydrates an ACP session, and back to polling upon ACP `handoff`.
 */
export async function startRemoteAgySseStream(
  req: Request,
  res: Response,
  params: { userId: string; host: HostRow; cid: string },
): Promise<void> {
  const { userId, host } = params;
  const cid = params.cid.replace(/^agy:/, "");
  const hostConfig = host.config;
  const initialAcp = acpSessionFor(userId, host.id, cid);

  let nextId = 0;
  let closed = false;
  let timer: NodeJS.Timeout | null = null;
  let unsubAcp: (() => void) | null = null;
  let unsubActivated: (() => void) | null = null;
  let lastMtimeMs: number | null = null;
  let lastSize: number | null = null;
  let lastSig = "";
  let lastStatus = "idle";
  let lastExternalBusy = false;
  let lastExternalExpiresAt: number | null = null;
  let unchangedTicks = 0;
  let lastSnapshotElapsedMs = 0;
  let pollingActive = false;

  const stopTimer = (): void => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    pollingActive = false;
  };

  const detachAcp = (): void => {
    if (unsubAcp) {
      unsubAcp();
      unsubAcp = null;
    }
  };

  const send = (event: string, data: unknown): void => {
    if (closed || res.writableEnded || res.destroyed) return;
    nextId += 1;
    res.write(`id: ${nextId}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const recordSpeed = (
    snap: { session: Record<string, unknown>; usage?: unknown },
    isInitial: boolean,
  ): void => {
    recordRemoteAgySpeedEvent({
      userId,
      hostId: host.id,
      hostName: hostConfig.name,
      sessionId: `agy:${cid}`,
      snapshot: snap,
      isInitial,
    });
  };

  const startPolling = (sendInitial: boolean): void => {
    if (closed || pollingActive) return;
    pollingActive = true;
    let forceRead = sendInitial;
    const schedule = (): void => {
      if (closed || !pollingActive) return;
      const delay = computeRemoteIdleBackoffDelayMs({
        status: lastStatus,
        externalBusy: lastExternalBusy,
        unchangedTicks,
        lastSnapshotElapsedMs,
      });
      timer = setTimeout(() => void tick(), delay);
    };
    const tick = async (): Promise<void> => {
      if (closed || !pollingActive) return;
      const startedAt = Date.now();
      try {
        const refreshExpired = shouldForceRemoteAgyStatusRefresh({
          status: lastStatus,
          externalBusy: lastExternalBusy,
          externalExpiresAt: lastExternalExpiresAt,
        });
        const checked = await readRemoteAgySessionTranscriptChecked(hostConfig, cid, {
          turns: 80,
          prevMtimeMs: forceRead || refreshExpired ? null : lastMtimeMs,
          prevSize: forceRead || refreshExpired ? null : lastSize,
        });
        if (closed || !pollingActive) return;
        lastSnapshotElapsedMs = Date.now() - startedAt;
        if (checked.status === "unchanged") {
          unchangedTicks = Math.min(10, unchangedTicks + 1);
        } else if (checked.status === "ok") {
          forceRead = false;
          const snap = checked.result;
          const enrichedSession = enrichRemoteAgySummary(userId, host.id, snap.session);
          const payload = { ...snap, session: enrichedSession, provider: "agy" };
          lastMtimeMs = checked.mtimeMs;
          lastSize = checked.size;
          lastStatus = enrichedSession.status;
          lastExternalBusy = enrichedSession.externalBusy === true;
          lastExternalExpiresAt = enrichedSession.externalActivity?.expiresAt ?? null;
          recordSpeed(payload as unknown as { session: Record<string, unknown>; usage?: unknown }, false);
          const sig = JSON.stringify([enrichedSession, snap.turns.length, snap.turns.at(-1) ?? null]);
          if (sig !== lastSig) {
            lastSig = sig;
            unchangedTicks = 0;
            send("snapshot", payload);
          } else {
            unchangedTicks = Math.min(10, unchangedTicks + 1);
          }
        }
      } catch {
        lastSnapshotElapsedMs = Date.now() - startedAt;
        unchangedTicks = Math.min(10, unchangedTicks + 1);
      }
      if (!closed && pollingActive) schedule();
    };
    if (sendInitial) {
      void tick();
    } else {
      schedule();
    }
  };

  const attachAcp = (acp: AcpSessionState, preserveHistory = false): void => {
    if (closed) return;
    stopTimer();
    detachAcp();
    let skipInitialSnapshot = preserveHistory;
    unsubAcp = subscribeAcpState(acp, (event, data) => {
      if (skipInitialSnapshot && event === "snapshot") {
        skipInitialSnapshot = false;
        const snap = data as { session?: unknown; turns?: unknown[] } | null;
        if (snap && Array.isArray(snap.turns) && snap.turns.length > 0) {
          send("patch", { session: snap.session, turns: snap.turns });
        }
        return;
      }
      send(event, data);
      if (event === "handoff" && !closed) {
        detachAcp();
        lastMtimeMs = null;
        lastSize = null;
        lastExternalExpiresAt = null;
        unchangedTicks = 0;
        startPolling(true);
      }
    });
  };

  const installLifecycle = (): void => {
    unsubActivated = subscribeAcpSessionActivated((state) => {
      if (closed) return;
      if (
        state.userId === userId &&
        state.hostId === host.id &&
        state.acpSessionId === cid
      ) {
        attachAcp(state, true);
      }
    });
    req.on("close", () => {
      closed = true;
      stopTimer();
      detachAcp();
      unsubActivated?.();
      unsubActivated = null;
    });
  };

  if (initialAcp) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    });
    installLifecycle();
    attachAcp(initialAcp);
    return;
  }

  const initialStartedAt = Date.now();
  let initial;
  try {
    initial = await readRemoteAgySessionTranscriptChecked(hostConfig, cid, { turns: 80 });
  } catch (error) {
    res.status(502).json({
      error: (error as Error).message || "could not read remote AGY session transcript",
      code: "upstream_failed",
    });
    return;
  }
  if (initial.status !== "ok") {
    res.status(404).json({ error: "AGY conversation not found", code: "not_found" });
    return;
  }
  lastSnapshotElapsedMs = Date.now() - initialStartedAt;
  const enrichedInitial = enrichRemoteAgySummary(userId, host.id, initial.result.session);
  const initialPayload = { ...initial.result, session: enrichedInitial, provider: "agy" };
  lastMtimeMs = initial.mtimeMs;
  lastSize = initial.size;
  lastStatus = enrichedInitial.status;
  lastExternalBusy = enrichedInitial.externalBusy === true;
  lastExternalExpiresAt = enrichedInitial.externalActivity?.expiresAt ?? null;
  lastSig = JSON.stringify([enrichedInitial, initial.result.turns.length, initial.result.turns.at(-1) ?? null]);

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
  });
  installLifecycle();
  recordSpeed(initialPayload as unknown as { session: Record<string, unknown>; usage?: unknown }, true);
  send("meta", { session: enrichedInitial });
  send("snapshot", initialPayload);
  // If ACP hydrated while the initial SSH transcript read was in flight, attach now.
  const lateAcp = acpSessionFor(userId, host.id, cid);
  if (lateAcp) {
    attachAcp(lateAcp, true);
  } else {
    startPolling(false);
  }
}
