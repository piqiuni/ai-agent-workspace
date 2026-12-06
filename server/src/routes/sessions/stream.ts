import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../../auth.js";
import { cachedSummary, mapItem, mapThread, readSession } from "../../sessions.js";
import { connectionFor } from "../../hub.js";
import { isHarnessContextItem } from "../../chatProjection.js";
import { BoundedCache } from "../../boundedCache.js";
import { getSessionSpeed, recordSpeedEvent } from "../../usage/speedTracker.js";
import { getConversationState } from "../../db.js";
import { conversationIdentityKey } from "../../contracts.js";
import { acpSessionFor, subscribeAcpState } from "../../providers/acp.js";
import { LocalAgySessionError } from "../../sessions/localAgySessions.js";
import { findLocalPaseoAgentForUnderlying } from "../../sessions/localPaseoSessions.js";
import { enrichNativeSessionWithPaseo } from "../../sessions/paseoMerge.js";
import { startLocalAgyLiveTail } from "../../sessions/localAgyTail.js";
import { hostOr404 } from "./shared.js";

export const sessionStreamRouter = express.Router();

interface StreamBuffer {
  nextId: number;
  events: Array<{ id: number; raw: string }>;
  bytes: number;
}

const STREAM_BUFFER_LIMITS = {
  entries: 64,
  bytes: 4 * 1024 * 1024,
  events: 200,
};

const streamBuffers = new BoundedCache<string, StreamBuffer>({
  maxEntries: STREAM_BUFFER_LIMITS.entries,
  maxBytes: STREAM_BUFFER_LIMITS.bytes,
  sizeOf: (buffer) => buffer.bytes + 256,
});

function streamBuffer(key: string): StreamBuffer {
  const existing = streamBuffers.get(key);
  if (existing) return existing;
  const created: StreamBuffer = { nextId: 0, events: [], bytes: 0 };
  streamBuffers.set(key, created);
  return created;
}

sessionStreamRouter.get("/:id/sessions/:sid/stream", requireUser, async (req: Request, res: Response) => {
  const context = hostOr404(req, res);
  if (!context?.host) return;
  const user = (req as AuthenticatedRequest).user!;
  const hostId = context.host.id;
  const threadId = String(req.params.sid);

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

  const connection = connectionFor(user.id, context.host);

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
  });

  const bufferKey = `${user.id}:${hostId}:${threadId}`;
  const buffer = streamBuffer(bufferKey);
  const lastEventId = Number(req.headers["last-event-id"] ?? 0);
  if (Number.isFinite(lastEventId) && lastEventId > 0) {
    for (const entry of buffer.events) {
      if (entry.id > lastEventId) res.write(entry.raw);
    }
  }
  let closed = false;
  let timer: NodeJS.Timeout | null = null;
  const send = (event: string, data: unknown): void => {
    if (closed) return;
    buffer.nextId += 1;
    const raw = `id: ${buffer.nextId}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    buffer.events.push({ id: buffer.nextId, raw });
    buffer.bytes += raw.length;
    while (buffer.events.length > STREAM_BUFFER_LIMITS.events) {
      const removed = buffer.events.shift();
      if (removed) buffer.bytes = Math.max(0, buffer.bytes - removed.raw.length);
    }
    streamBuffers.touch(bufferKey);
    res.write(raw);
  };

  let metaSession: ReturnType<typeof mapThread> | null = cachedSummary(hostId, threadId);

  // Approvals are live handles, not transcript history. Rebuild them from
  // current state on each SSE attachment instead of replaying old handles.
  const sendRequestState = (event: string, data: unknown): void => {
    if (!closed) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const unsubscribe = connection.subscribe((event) => {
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
    if (candidate.id !== undefined) {
      sendRequestState("request", { id: candidate.id, method: candidate.method, params });
      return;
    }
    const method = candidate.method;
    if (method === "hub/requestInvalidated") {
      sendRequestState("request-invalidated", { id: params.requestId });
      return;
    }
    if (method.startsWith("item/")) {
      const item = params.item as Record<string, unknown> | undefined;
      if (item && typeof item === "object") {
        if (isHarnessContextItem(item)) return;
        send("item", {
          turnId: String(params.turnId ?? ""),
          item: mapItem(item, hostId, metaSession?.cwd ?? null),
        });
        return;
      }
    }
    if (method.startsWith("turn/")) {
      recordSpeedEvent({ userId: user.id, hostId, hostName: context.host?.config.name ?? hostId, provider: threadId.startsWith("claude:") ? "claude-code" : "codex", sessionId: threadId, model: metaSession?.model, active: method === "turn/started" });
      send("turn", { turnId: String(params.turnId ?? ""), status: method.slice(5) });
      return;
    }
    send("notification", { method, params });
  });
  sendRequestState("request-state", {
    requests: connection.listPendingRequests()
      .filter((entry) => entry.params.threadId === threadId)
      .map(({ id, method, params }) => ({ id, method, params })),
  });

  // Install cleanup before the initial async reads: the browser can leave
  // while the Provider is still producing its first snapshot.
  res.on("close", () => {
    closed = true;
    if (timer) clearTimeout(timer);
    unsubscribe();
  });

  let lastSignature = "";
  let lastVersion = "";
  let lastTurnId = "";
  let lastStatus = "";
  let lastFullAt = 0;
  let lastTurnIds = "";
  let lastTurns = new Map<string, string>();
  let lastUsageSignature = "";
  let failures = 0;

  const fullSnapshot = async (
    turns = 80,
    timelineLimit?: number,
    live = true,
  ): Promise<void> => {
    const result = await readSession(connection, hostId, threadId, {
      turns,
      live,
      fresh: true,
      timelineLimit,
      session: metaSession,
    });
    if (!metaSession) metaSession = result.session;
    lastFullAt = Date.now();
    lastTurnId = result.turns.at(-1)?.id ?? "";
    const statusChanged = result.session.status !== lastStatus;
    lastStatus = result.session.status;
    if (statusChanged) send("status", { threadId, status: result.session.status });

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
      if (result.version === lastVersion) return;
      lastVersion = result.version;
    } else {
      lastVersion = "";
    }

    const signature = JSON.stringify(
      result.turns.map((turn) => [turn.id, turn.status, turn.items.length]),
    );
    if (signature === lastSignature) return;
    lastSignature = signature;

    const ids = result.turns.map((turn) => turn.id).join("|");
    if (ids === lastTurnIds) {
      // Same turns, new items: ship only the turns that changed. Full
      // snapshots every tick were the main payload cost on long sessions.
      const changed = result.turns.filter(
        (turn) => JSON.stringify(turn) !== lastTurns.get(turn.id),
      );
      if (changed.length > 0) send("patch", { session: result.session, turns: changed });
      lastTurns = new Map(result.turns.map((turn) => [turn.id, JSON.stringify(turn)]));
      return;
    }
    lastTurnIds = ids;
    lastTurns = new Map(result.turns.map((turn) => [turn.id, JSON.stringify(turn)]));
    send("snapshot", result);
  };

  const tick = async (): Promise<void> => {
    if (closed) return;
    try {
      await fullSnapshot();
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
    send("meta", { session: metaSession });
  } else {
    try {
      const meta = await connection.request<{ thread?: unknown }>("thread/read", { threadId }, 20_000);
      metaSession = mapThread(meta?.thread);
      send("meta", { session: metaSession });
    } catch {
      /* the full snapshot below will surface the error */
    }
  }
  try {
    await fullSnapshot(80);
  } catch (error) {
    send("warning", { message: (error as Error).message });
  }
  const schedule = (): void => {
    timer = setTimeout(async () => {
      if (closed) return;
      await tick();
      if (!closed) schedule();
    }, lastStatus === "running" ? 2500 : 8_000);
  };
  if (!closed) schedule();
});
