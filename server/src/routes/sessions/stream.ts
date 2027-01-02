import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../../auth.js";
import { ClaudeTranscriptError, readClaudeTranscript } from "../../claude.js";
import { cachedSummary, invalidateSessionCache, mapItem, mapThread, readSession, type SessionSummary } from "../../sessions.js";
import { connectionFor } from "../../hub.js";
import { isHarnessContextItem } from "../../chatProjection.js";
import { getSessionSpeed, recordSpeedEvent } from "../../usage/speedTracker.js";
import { getConversationState, type HostRow } from "../../db.js";
import { conversationIdentityKey } from "../../contracts.js";
import { acpSessionFor, subscribeAcpState } from "../../providers/acp.js";
import {
  isLocalCodexThreadHubOwned,
  listEphemeralPendingRequests,
  subscribeEphemeralCodexEvents,
} from "../../providers/codex/ephemeralTurn.js";
import { inspectLocalCodexExternalBusy } from "../../providers/codex/writerLock.js";
import type { HostEvent } from "../../rpc/host-connection.js";
import { LocalAgySessionError } from "../../sessions/localAgySessions.js";
import {
  normalizeExternalActivity,
  withExternalActivity,
} from "../../sessions/ownershipEvidence.js";
import {
  findLocalPaseoAgentForUnderlying,
  isPaseoSessionId,
  LocalPaseoSessionError,
  readLocalPaseoSessionTranscript,
} from "../../sessions/localPaseoSessions.js";
import { readRemotePaseoSessionTranscript } from "../../sessions/remotePaseoSessions.js";
import { enrichNativeSessionWithPaseo } from "../../sessions/paseoMerge.js";
import { startLocalAgyLiveTail } from "../../sessions/localAgyTail.js";
import {
  REMOTE_AGY_IDLE_POLL_MS,
} from "../../sessions/remoteAgySessions.js";
import { startRemoteAgySseStream } from "../remoteAgySse.js";
import { trackSseStream } from "../../runtimeMetrics.js";
import { hostOr404 } from "./shared.js";
import { legacyStreamBuffer } from "../../sessionProjection/legacyStreamBuffer.js";
import { SessionStreamProjectionBridge } from "../../sessionProjection/legacyBridge.js";
import { sessionProjectorFor } from "../../sessionProjection/registry.js";
import { codexProjectionStreamInput } from "../../sessionProjection/codexStreamInput.js";

export const sessionStreamRouter = express.Router();

export type EnrichedCodexStreamSession = SessionSummary & {
  customTitle?: string | null;
};

/**
 * Preserves Paseo merged metadata (`originSource`, `paseoAgentId`, `paseoProvider`)
 * and saved `customTitle`, while overlaying live local writer-lock `externalBusy`
 * and Hub turn-lease state so opening SSE never wipes sidebar metadata.
 */
export function enrichCodexStreamSummary(
  userId: string,
  host: HostRow,
  summary: SessionSummary,
): EnrichedCodexStreamSession {
  const identityKey = conversationIdentityKey({
    providerId: "codex",
    hostId: host.id,
    nativeId: summary.id,
  });
  const savedCustomTitle = getConversationState(userId, identityKey)?.customTitle ?? null;
  if (host.config.kind !== "local") {
    const merged = enrichNativeSessionWithPaseo(
      { ...summary, provider: "codex" as const, nativeId: summary.id },
      null,
      { savedCustomTitle },
    );
    return normalizeExternalActivity(
      savedCustomTitle ? { ...merged, customTitle: savedCustomTitle } : merged,
    );
  }

  const hubOwned = isLocalCodexThreadHubOwned(host.id, summary.id);
  const lockInfo = inspectLocalCodexExternalBusy(summary.id, {
    hubOwned,
    codexHome: host.config.codexHome,
  });
  const paseoMatch = findLocalPaseoAgentForUnderlying("codex", summary.id);
  const base: SessionSummary = hubOwned
    ? {
        ...summary,
        status: "running",
        liveOwner: "hub",
        ownership: "hub-owned",
        externalBusy: false,
        externalActivity: null,
      }
    : lockInfo.externalBusy
      ? withExternalActivity(
          { ...summary, provider: "codex" as const, nativeId: summary.id },
          {
            source: "codex-writer-lock",
            observedAt: Date.now(),
            expiresAt: Date.now() + 15_000,
          },
        )
      : normalizeExternalActivity({
          ...summary,
          externalBusy: false,
          liveOwner: null,
          externalActivity: null,
        });
  const enriched = enrichNativeSessionWithPaseo(
    { ...base, provider: "codex" as const, nativeId: summary.id },
    paseoMatch,
    { savedCustomTitle },
  );
  return normalizeExternalActivity(
    savedCustomTitle ? { ...enriched, customTitle: savedCustomTitle } : enriched,
  );
}

function startReadOnlyTranscriptStream(
  req: Request,
  res: Response,
  loadSnapshot: () => Promise<{ session: Record<string, unknown>; turns: unknown[]; [k: string]: unknown }>,
  pollIntervalMs: number | ((snap: { session: Record<string, unknown>; turns: unknown[]; [k: string]: unknown }) => number),
  formatError: (error: unknown) => string,
  onSnapshot?: (snap: { session: Record<string, unknown>; turns: unknown[]; [k: string]: unknown }, isInitial: boolean) => void,
  options?: { backoffIdle?: boolean },
): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
  });
  let nextId = 0;
  let closed = false;
  let timer: NodeJS.Timeout | null = null;
  let lastSig = "";
  let unchangedTicks = 0;
  let lastSnap: { session: Record<string, unknown>; turns: unknown[]; [k: string]: unknown } | null = null;
  const sendEvent = (event: string, data: unknown): void => {
    if (closed || res.writableEnded || res.destroyed) return;
    nextId += 1;
    res.write(`id: ${nextId}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  req.on("close", () => {
    closed = true;
    if (timer) clearTimeout(timer);
  });

  const emitOnce = async (isInitial: boolean): Promise<boolean> => {
    try {
      const snap = await loadSnapshot();
      if (closed) return false;
      lastSnap = snap;
      onSnapshot?.(snap, isInitial);
      const sig = JSON.stringify([snap.session, snap.turns.length, snap.turns.at(-1) ?? null]);
      if (isInitial) {
        sendEvent("meta", { session: snap.session });
        sendEvent("snapshot", snap);
        lastSig = sig;
        unchangedTicks = 0;
        return true;
      }
      if (sig !== lastSig) {
        lastSig = sig;
        unchangedTicks = 0;
        sendEvent("snapshot", snap);
      } else {
        unchangedTicks = Math.min(10, unchangedTicks + 1);
      }
      return true;
    } catch (error) {
      if (isInitial) {
        sendEvent("error", { message: formatError(error) });
        res.end();
        closed = true;
      }
      return false;
    }
  };

  const nextDelay = (): number => {
    const base =
      typeof pollIntervalMs === "function"
        ? (lastSnap ? pollIntervalMs(lastSnap) : REMOTE_AGY_IDLE_POLL_MS)
        : pollIntervalMs;
    if (options?.backoffIdle && lastSnap?.session.status !== "running") {
      return Math.min(60_000, base * 2 ** Math.min(unchangedTicks, 3));
    }
    return base;
  };

  void emitOnce(true).then((ok) => {
    if (!ok || closed) return;
    const schedule = (): void => {
      timer = setTimeout(async () => {
        if (closed) return;
        await emitOnce(false);
        if (!closed) schedule();
      }, nextDelay());
    };
    schedule();
  });
}

export function computeStreamPollDelayMs(input: {
  status: string;
  externalBusy: boolean;
  unchangedTicks: number;
  lastSnapshotElapsedMs: number;
}): number {
  const active =
    input.status === "running"
    || input.status === "waiting"
    || input.externalBusy;
  const baseDelay = active
    ? 2_500
    : Math.min(60_000, 8_000 * 2 ** Math.min(Math.max(0, input.unchangedTicks), 3));
  if (input.lastSnapshotElapsedMs >= 2_000) {
    return Math.min(60_000, Math.max(baseDelay, input.lastSnapshotElapsedMs * 2));
  }
  return baseDelay;
}

sessionStreamRouter.get("/:id/sessions/:sid/stream", requireUser, async (req: Request, res: Response) => {
  const context = hostOr404(req, res);
  if (!context?.host) return;
  const user = (req as AuthenticatedRequest).user!;
  const hostId = context.host.id;
  const threadId = String(req.params.sid);

  if (isPaseoSessionId(threadId)) {
    if (context.host.config.kind === "ssh") {
      const hostConfig = context.host.config;
      startReadOnlyTranscriptStream(
        req,
        res,
        async () => {
          const result = await readRemotePaseoSessionTranscript(hostConfig, threadId, { turns: 80 });
          if (!result) throw new LocalPaseoSessionError("Paseo session not found", 404, "not_found");
          return result as unknown as { session: Record<string, unknown>; turns: unknown[] };
        },
        (snap) => (snap.session.status === "running" ? 4_000 : REMOTE_AGY_IDLE_POLL_MS),
        (error) =>
          error instanceof LocalPaseoSessionError
            ? error.message
            : (error as Error).message || "could not read remote Paseo session transcript",
        undefined,
        { backoffIdle: true },
      );
      return;
    }
    if (context.host.config.kind !== "local") {
      res.status(404).json({ error: "Paseo session not found", code: "not_found" });
      return;
    }
    startReadOnlyTranscriptStream(
      req,
      res,
      async () =>
        readLocalPaseoSessionTranscript(threadId, { turns: 80 }) as unknown as {
          session: Record<string, unknown>;
          turns: unknown[];
        },
      5_000,
      (error) =>
        error instanceof LocalPaseoSessionError
          ? error.message
          : (error as Error).message || "could not read Paseo session transcript",
    );
    return;
  }

  if (threadId.startsWith("claude:")) {
    const nativeId = threadId.slice("claude:".length);
    const host = context.host;
    startReadOnlyTranscriptStream(
      req,
      res,
      async () => {
        const result = await readClaudeTranscript(host.config, nativeId, { turns: 80 });
        const identityKey = conversationIdentityKey({
          providerId: "claude-code",
          hostId: host.id,
          nativeId,
        });
        const savedCustomTitle = getConversationState(user.id, identityKey)?.customTitle ?? null;
        const paseoMatch =
          host.config.kind === "local"
            ? findLocalPaseoAgentForUnderlying("claude-code", nativeId)
            : null;
        const enriched = enrichNativeSessionWithPaseo(
          {
            ...(result.session as unknown as {
              id: string;
              title: string;
              cwd: string | null;
              updatedAt: number | null;
              status: string;
            }),
            provider: "claude-code" as const,
            nativeId,
          },
          paseoMatch,
          { savedCustomTitle },
        );
        return {
          ...result,
          session: savedCustomTitle ? { ...enriched, customTitle: savedCustomTitle } : enriched,
        } as unknown as { session: Record<string, unknown>; turns: unknown[] };
      },
      4_000,
      (error) =>
        error instanceof ClaudeTranscriptError
          ? error.message
          : (error as Error).message || "could not read Claude Code session transcript",
      (snap, isInitial) => {
        const usage = snap.usage as Record<string, unknown> | null | undefined;
        const sessionObj = snap.session;
        const outputTokens = typeof usage?.outputTokens === "number" ? usage.outputTokens : null;
        const totalTokens = typeof usage?.totalTokens === "number" ? usage.totalTokens : null;
        const model =
          (typeof usage?.model === "string" ? usage.model : null) ??
          (typeof sessionObj.model === "string" ? sessionObj.model : null);
        recordSpeedEvent({
          userId: user.id,
          hostId: host.id,
          hostName: host.config.name,
          provider: "claude-code",
          sessionId: threadId,
          model,
          cumulativeOutputTokens: outputTokens,
          cumulativeTotalTokens: totalTokens,
          ...(isInitial ? { seedBaseline: true } : {}),
          active: sessionObj.status === "running",
        });
      },
    );
    return;
  }

  if (threadId.startsWith("agy:") && context.host.config.kind === "local") {
    const cid = threadId.slice("agy:".length);
    const acp = acpSessionFor(user.id, hostId, cid);
    if (acp) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      let nextId = 0;
      const sendAcp = (event: string, data: unknown): void => {
        if (res.writableEnded || res.destroyed) return;
        nextId += 1;
        res.write(`id: ${nextId}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      const unsub = subscribeAcpState(acp, sendAcp);
      req.on("close", () => unsub());
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    });
    let nextId = 0;
    let agyClosed = false;
    const sendAgy = (event: string, data: unknown): void => {
      if (agyClosed || res.writableEnded || res.destroyed) return;
      nextId += 1;
      res.write(`id: ${nextId}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    try {
      const identityKey = conversationIdentityKey({ providerId: "agy", hostId, nativeId: cid });
      const liveTail = startLocalAgyLiveTail({
        conversationId: cid,
        turns: 80,
        userId: user.id,
        hostId,
        hostName: context.host.config.name,
        enrichSession: (summary) =>
          enrichNativeSessionWithPaseo(
            summary,
            findLocalPaseoAgentForUnderlying("agy", cid),
            { savedCustomTitle: getConversationState(user.id, identityKey)?.customTitle ?? null },
          ),
        send: sendAgy,
      });
      req.on("close", () => {
        agyClosed = true;
        liveTail.stop();
      });
    } catch (error) {
      const message =
        error instanceof LocalAgySessionError ? error.message : (error as Error).message;
      sendAgy("error", { message });
      res.end();
    }
    return;
  }

  if (threadId.startsWith("agy:") && context.host.config.kind === "ssh") {
    const cid = threadId.slice("agy:".length);
    await startRemoteAgySseStream(req, res, {
      userId: user.id,
      host: context.host,
      cid,
    });
    return;
  }

  const connection = connectionFor(user.id, context.host);
  const projector = sessionProjectorFor({
    userId: user.id,
    host: context.host,
    providerId: "codex",
    sessionId: threadId,
    connectionEpoch: connection.connectionEpoch,
  });
  const projectionBridge = new SessionStreamProjectionBridge(
    projector,
    connection.connectionEpoch ?? projector.currentEpoch,
  );

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
  });

  const bufferKey = JSON.stringify([user.id, hostId, "codex", "default", threadId]);
  const buffer = legacyStreamBuffer(bufferKey);
  buffer.selectEpoch(projector.currentEpoch);
  const lastEventId = Number(req.headers["last-event-id"] ?? 0);
  if (Number.isFinite(lastEventId) && lastEventId > 0) {
    for (const entry of buffer.events) {
      if (entry.id > lastEventId) res.write(entry.raw);
    }
  }
  let closed = false;
  let timer: NodeJS.Timeout | null = null;
  const sendRaw = (event: string, data: unknown): void => {
    if (closed) return;
    buffer.selectEpoch(projector.currentEpoch);
    const entry = buffer.push(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    res.write(entry.raw);
  };
  const send = (event: string, data: unknown): void => {
    if (closed) return;
    projectionBridge.syncEpoch(connection.connectionEpoch);
    for (const projected of projectionBridge.project(event, data)) {
      sendRaw(projected.event, projected.data);
    }
  };

  const rawCachedMeta = cachedSummary(hostId, threadId);
  let metaSession: EnrichedCodexStreamSession | null = rawCachedMeta
    ? enrichCodexStreamSummary(user.id, context.host, rawCachedMeta)
    : null;

  // Approvals are live handles, not transcript history. Rebuild them from
  // current state on each SSE attachment instead of replaying old handles.
  const sendRequestState = (event: string, data: unknown): void => {
    if (closed) return;
    projectionBridge.syncEpoch(connection.connectionEpoch);
    buffer.selectEpoch(projector.currentEpoch);
    for (const projected of projectionBridge.project(event, data)) {
      res.write(
        `event: ${projected.event}\ndata: ${JSON.stringify(projected.data)}\n\n`,
      );
    }
  };
  const handleHostEvent = (event: HostEvent): void => {
    if (!("method" in event)) return;
    const candidate = event as unknown as {
      id?: number | string;
      method: string;
      params?: Record<string, unknown>;
    };
    const params = candidate.params ?? {};
    const touched = String(params.threadId ?? "") === threadId;
    if (!touched) {
      const thread = params.thread as Record<string, unknown> | undefined;
      if (!thread || String(thread.id ?? "") !== threadId) return;
    }
    unchangedTicks = 0;
    forceFreshNext = true;
    invalidateSessionCache(hostId, threadId);
    if (timer && lastStatus !== "running" && !closed) {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        timer = null;
        if (closed) return;
        await tick();
        if (!closed) scheduleFn?.();
      }, 250);
    }
    if (candidate.id !== undefined) {
      sendRequestState("request", { id: candidate.id, method: candidate.method, params });
      return;
    }
    const method = candidate.method;
    if (method === "hub/requestInvalidated") {
      sendRequestState("request-invalidated", { id: params.requestId });
      return;
    }
    const streamInput = codexProjectionStreamInput(method, params);
    if (streamInput?.event === "item") {
      if (isHarnessContextItem(streamInput.data.item)) return;
      send("item", {
        ...streamInput.data,
        item: mapItem(streamInput.data.item, hostId, metaSession?.cwd ?? null),
      });
      return;
    }
    if (streamInput?.event === "turn") {
      const { started, ...turnInput } = streamInput.data;
      recordSpeedEvent({
        userId: user.id,
        hostId,
        hostName: context.host?.config.name ?? hostId,
        provider: "codex",
        sessionId: threadId,
        model: metaSession?.model,
        active: started,
        ...(started ? { lifecycle: true, activeReason: "thinking" as const } : {}),
      });
      send("turn", turnInput);
      return;
    }
    send("notification", { method, params });
  };
  const unsubscribeConnection = connection.subscribe(handleHostEvent);
  const unsubscribeEphemeral =
    context.host.config.kind === "local"
      ? subscribeEphemeralCodexEvents(user.id, hostId, threadId, handleHostEvent)
      : () => undefined;
  const initialRequests = [
    ...connection.listPendingRequests().filter((entry) => entry.params.threadId === threadId),
    ...(context.host.config.kind === "local"
      ? listEphemeralPendingRequests(user.id, hostId, threadId)
      : []),
  ];
  sendRequestState("request-state", {
    requests: initialRequests.map(({ id, method, params }) => ({ id, method, params })),
  });

  // Install cleanup before the initial async reads: the browser can leave
  // while the Provider is still producing its first snapshot.
  const streamAbort = new AbortController();
  const releaseSse = trackSseStream();
  let cleanedUp = false;
  const cleanup = (): void => {
    if (cleanedUp) return;
    cleanedUp = true;
    closed = true;
    if (timer) clearTimeout(timer);
    streamAbort.abort();
    unsubscribeConnection();
    unsubscribeEphemeral();
    releaseSse();
  };
  res.on("close", cleanup);
  req.on("close", cleanup);

  let lastSignature = "";
  let lastVersion = "";
  let lastTurnId = "";
  let lastStatus = "";
  let lastExternalBusy = false;
  let unchangedTicks = 0;
  let lastMetaKey = "";
  let lastFullAt = 0;
  let lastTurnIds = "";
  let lastTurns = new Map<string, string>();
  let lastUsageSignature = "";
  let lastSnapshotElapsedMs = 0;
  let initialSnapshotSent = false;
  let failures = 0;
  let forceFreshNext = false;
  let lastNonRolloutReconcileAt = 0;
  let scheduleFn: (() => void) | null = null;
  const isNonRolloutVersion = (v: string) => /^(?:timeline|turns|empty):/.test(v);

  const fullSnapshot = async (
    turns = 80,
    timelineLimit?: number,
    live = true,
    fresh = true,
  ): Promise<void> => {
    if (closed || streamAbort.signal.aborted) return;
    const startedAt = Date.now();
    const result = await readSession(connection, hostId, threadId, {
      turns,
      live,
      fresh,
      quiet: initialSnapshotSent,
      timelineLimit,
      session: metaSession,
      signal: streamAbort.signal,
    });
    if (closed || streamAbort.signal.aborted) return;
    lastSnapshotElapsedMs = Date.now() - startedAt;
    const enrichedSession = enrichCodexStreamSummary(user.id, context.host!, result.session);
    result.session = enrichedSession;
    metaSession = enrichedSession;
    lastFullAt = Date.now();
    if (fresh && result.version && isNonRolloutVersion(result.version)) {
      lastNonRolloutReconcileAt = lastFullAt;
    }
    lastTurnId = result.turns.at(-1)?.id ?? "";
    const statusChanged = enrichedSession.status !== lastStatus;
    lastStatus = enrichedSession.status;
    lastExternalBusy = enrichedSession.externalBusy === true;
    if (statusChanged) {
      unchangedTicks = 0;
      send("status", {
        threadId,
        status: enrichedSession.status,
        externalBusy: enrichedSession.externalBusy === true,
        liveOwner: enrichedSession.liveOwner ?? null,
        externalActivity: enrichedSession.externalActivity ?? null,
      });
    }
    const metaKey = [
      enrichedSession.status,
      enrichedSession.externalBusy ? "1" : "0",
      enrichedSession.liveOwner ?? "",
      enrichedSession.externalActivity?.source ?? "",
      enrichedSession.title,
      enrichedSession.originSource ?? "",
      enrichedSession.paseoAgentId ?? "",
    ].join(":");
    if (lastMetaKey && metaKey !== lastMetaKey) {
      send("meta", { session: enrichedSession });
    }
    lastMetaKey = metaKey;

    // usage is a side channel: it must not make an unchanged transcript look
    // changed, but a new token_count sample should still reach the UI.
    const providerId = threadId.startsWith("claude:") ? "claude-code" : "codex";
    recordSpeedEvent({ userId: user.id, hostId, hostName: context.host?.config.name ?? hostId, provider: providerId, sessionId: threadId, model: result.usage?.model ?? result.session.model, cumulativeOutputTokens: result.usage?.outputTokens ?? null, cumulativeTotalTokens: result.usage?.totalTokens ?? null, active: result.session.status === "running" });
    if (result.usage) {
      const liveSpeed =
        result.session.status === "running"
          ? getSessionSpeed(user.id, hostId, providerId, threadId)
          : null;
      const enrichedUsage =
        liveSpeed && liveSpeed.currentTps > 0
          ? { ...result.usage, tokensPerSecond: liveSpeed.currentTps }
          : result.usage;
      const usageSignature = JSON.stringify(enrichedUsage);
      if (usageSignature !== lastUsageSignature) {
        lastUsageSignature = usageSignature;
        send("usage", enrichedUsage);
      }
      result.usage = enrichedUsage;
    }

    // One stat is enough to know nothing changed: skip the snapshot signature
    // and the event entirely instead of rebuilding it every timer tick.
    if (result.version) {
      if (initialSnapshotSent && result.version === lastVersion) {
        unchangedTicks = Math.min(10, unchangedTicks + 1);
        return;
      }
      lastVersion = result.version;
    } else {
      lastVersion = "";
    }

    const signature = JSON.stringify(
      result.turns.map((turn) => [turn.id, turn.status, turn.items.length]),
    );
    if (initialSnapshotSent && signature === lastSignature) {
      unchangedTicks = Math.min(10, unchangedTicks + 1);
      return;
    }
    lastSignature = signature;

    const ids = result.turns.map((turn) => turn.id).join("|");
    const serializedTurns = new Map<string, string>();
    const changed: typeof result.turns = [];
    for (const turn of result.turns) {
      const json = JSON.stringify(turn);
      serializedTurns.set(turn.id, json);
      if (initialSnapshotSent && ids === lastTurnIds && json !== lastTurns.get(turn.id)) {
        changed.push(turn);
      }
    }
    if (initialSnapshotSent && ids === lastTurnIds) {
      // Same turns, new items: ship only the turns that changed. Full
      // snapshots every tick were the main payload cost on long sessions.
      if (changed.length > 0) {
        unchangedTicks = 0;
        send("patch", { session: result.session, turns: changed });
      } else {
        unchangedTicks = Math.min(10, unchangedTicks + 1);
      }
      lastTurns = serializedTurns;
      return;
    }
    unchangedTicks = 0;
    lastTurnIds = ids;
    lastTurns = serializedTurns;
    initialSnapshotSent = true;
    send("snapshot", result);
  };

  const tick = async (): Promise<void> => {
    if (closed) return;
    try {
      const useFresh =
        forceFreshNext ||
        lastStatus === "running" ||
        lastExternalBusy ||
        !isNonRolloutVersion(lastVersion) ||
        Date.now() - lastNonRolloutReconcileAt >= 60_000;
      forceFreshNext = false;
      await fullSnapshot(80, undefined, true, useFresh);
      failures = 0;
    } catch (error) {
      failures += 1;
      // A transient agent timeout is not worth a red banner in the UI; the
      // next tick usually recovers. Only a persistent failure is reported.
      if (failures >= 3) {
        send("warning", { message: (error as Error).message });
        failures = 0;
      }
    }
  };

  if (metaSession) {
    lastMetaKey = [
      metaSession.status,
      metaSession.externalBusy ? "1" : "0",
      metaSession.liveOwner ?? "",
      metaSession.externalActivity?.source ?? "",
      metaSession.title,
      metaSession.originSource ?? "",
      metaSession.paseoAgentId ?? "",
    ].join(":");
    send("meta", { session: metaSession });
  } else {
    try {
      const meta = await connection.request<{ thread?: unknown }>(
        "thread/read",
        { threadId },
        20_000,
        streamAbort.signal,
      );
      if (closed || streamAbort.signal.aborted) return;
      metaSession = enrichCodexStreamSummary(user.id, context.host, mapThread(meta?.thread));
      lastMetaKey = [
        metaSession.status,
        metaSession.externalBusy ? "1" : "0",
        metaSession.liveOwner ?? "",
        metaSession.externalActivity?.source ?? "",
        metaSession.externalActivity?.expiresAt ?? "",
        metaSession.title,
        metaSession.originSource ?? "",
        metaSession.paseoAgentId ?? "",
      ].join(":");
      send("meta", { session: metaSession });
    } catch {
      if (closed || streamAbort.signal.aborted) return;
      /* the full snapshot below will surface the error */
    }
  }
  try {
    await fullSnapshot(80, undefined, true, true);
  } catch (error) {
    if (closed || streamAbort.signal.aborted) return;
    send(initialSnapshotSent ? "warning" : "error", {
      message: (error as Error).message,
    });
  }
  const schedule = (): void => {
    if (timer) { clearTimeout(timer); timer = null; }
    const delay = computeStreamPollDelayMs({
      status:
        projector.currentPhase === "executing"
        || projector.currentPhase === "finalizing"
          ? "running"
          : lastStatus,
      externalBusy: lastExternalBusy,
      unchangedTicks,
      lastSnapshotElapsedMs,
    });
    timer = setTimeout(async () => {
      timer = null;
      if (closed) return;
      await tick();
      if (!closed) schedule();
    }, delay);
  };
  scheduleFn = schedule;
  if (!closed) schedule();
});
