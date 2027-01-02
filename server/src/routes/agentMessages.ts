import express, { type Request, type Response } from "express";

import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  AGENT_MESSAGE_CHANNEL,
  AgentMessageError,
  parseAgentMessageCursor,
  type AgentMessageEvent,
} from "../agentMessages/contracts.js";
import { subscribeAgentMessageEvents } from "../agentMessages/eventBus.js";
import {
  getAgentMessageEvents,
  getAgentMessageRecord,
  listAgentMessages,
  submitAgentMessage,
  type AgentMessageRuntime,
} from "../agentMessages/service.js";
import {
  listAgentMessageTargets,
} from "../agentMessages/targets.js";
import type { ProviderId } from "../contracts.js";
import { requestAbortSignal } from "../requestAbortSignal.js";

function userOf(req: Request): string {
  return (req as AuthenticatedRequest).user!.id;
}

function queryString(req: Request, name: string): string | null {
  const value = req.query[name];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function sendError(res: Response, error: unknown): void {
  if (error instanceof AgentMessageError) {
    res.status(error.status).json(error.toHttpBody());
    return;
  }
  res.status(502).json({
    error: "cross-host agent message failed",
    code: "upstream_failed",
    channel: AGENT_MESSAGE_CHANNEL,
  });
}

function sequenceFromEventId(value: string | undefined): number | null {
  if (!value) return null;
  const match = /^agent-message:v1:[^:]+:(\d+)$/.exec(value.trim());
  return match ? parseAgentMessageCursor(match[1]) : null;
}

function writeSseEvent(res: Response, event: AgentMessageEvent): void {
  res.write(`id: ${event.eventId}\n`);
  res.write("event: message\n");
  res.write(`data: ${JSON.stringify(event)}\n\n`);
}

function terminalEvent(event: AgentMessageEvent): boolean {
  if (event.type === "activity.final" || event.type === "message.outcome_unknown") {
    return true;
  }
  return event.type.startsWith("settlement.")
    && event.finalActivity?.state !== "pending";
}

export function createAgentMessagesRouter(
  runtime: AgentMessageRuntime = {},
): express.Router {
  const router = express.Router();

  router.get("/targets", requireUser, async (req: Request, res: Response) => {
    try {
      const provider = queryString(req, "providerId") as ProviderId | null;
      const result = await (runtime.listTargets ?? listAgentMessageTargets)(userOf(req), {
        hostId: queryString(req, "hostId"),
        providerId: provider,
        fresh: queryString(req, "fresh") === "1",
        signal: requestAbortSignal(res),
      });
      res.set("Cache-Control", "no-store").json(result);
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/", requireUser, (req: Request, res: Response) => {
    try {
      res.set("Cache-Control", "no-store").json({
        channel: AGENT_MESSAGE_CHANNEL,
        messages: listAgentMessages(userOf(req), {
          hostId: queryString(req, "hostId"),
          limit: Number(queryString(req, "limit") ?? 100),
        }),
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/", requireUser, async (req: Request, res: Response) => {
    try {
      const result = await submitAgentMessage(
        userOf(req),
        (req.body ?? {}) as Record<string, unknown>,
        runtime,
        requestAbortSignal(res),
      );
      res
        .status(result.replayed ? 200 : 202)
        .set("Cache-Control", "no-store")
        .json({
          ok: true,
          channel: AGENT_MESSAGE_CHANNEL,
          replayed: result.replayed,
          message: result.record,
        });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/:messageId", requireUser, (req: Request, res: Response) => {
    try {
      res.set("Cache-Control", "no-store").json({
        channel: AGENT_MESSAGE_CHANNEL,
        message: getAgentMessageRecord(userOf(req), String(req.params.messageId)),
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/:messageId/events", requireUser, async (req: Request, res: Response) => {
    const userId = userOf(req);
    const messageId = String(req.params.messageId);
    const cursor =
      queryString(req, "cursor")
      ?? sequenceFromEventId(req.get("last-event-id"))?.toString()
      ?? "0";
    const connectionEpoch = queryString(req, "connectionEpoch");
    try {
      const initial = await getAgentMessageEvents(userId, messageId, {
        cursor,
        connectionEpoch,
        runtime,
      });
      if (queryString(req, "follow") !== "1") {
        res.set("Cache-Control", "no-store").json(initial);
        return;
      }

      res.status(200).set({
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-store, transform=no",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      let closed = false;
      let unsubscribe = (): void => {};
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      const cleanup = (): void => {
        closed = true;
        if (heartbeat) clearInterval(heartbeat);
        heartbeat = null;
        unsubscribe();
      };
      const isClosed = (): boolean => closed || res.destroyed || res.writableEnded;
      res.once("close", cleanup);
      res.once("finish", cleanup);
      res.flushHeaders();
      let lastSequence = Number(cursor);
      for (const event of initial.events) {
        if (isClosed()) {
          cleanup();
          return;
        }
        writeSseEvent(res, event);
        lastSequence = Math.max(lastSequence, event.sequence);
      }
      if (initial.terminal) {
        cleanup();
        res.end();
        return;
      }

      unsubscribe = subscribeAgentMessageEvents(userId, messageId, (event) => {
        if (closed) return;
        if (event.sequence <= lastSequence) return;
        if (isClosed()) {
          cleanup();
          return;
        }
        lastSequence = event.sequence;
        writeSseEvent(res, event);
        if (terminalEvent(event)) {
          cleanup();
          res.end();
        }
      });
      if (closed) {
        unsubscribe();
        return;
      }
      try {
        // Close the snapshot-to-subscription race: an event can commit after the
        // initial query but before this listener was installed.
        const catchup = await getAgentMessageEvents(userId, messageId, {
          cursor: lastSequence,
          connectionEpoch: initial.connectionEpoch,
          runtime,
        });
        for (const event of catchup.events) {
          if (isClosed()) {
            cleanup();
            return;
          }
          if (event.sequence <= lastSequence) continue;
          lastSequence = event.sequence;
          writeSseEvent(res, event);
        }
        if (catchup.terminal) {
          cleanup();
          res.end();
          return;
        }
      } catch {
        cleanup();
        res.end();
        return;
      }
      if (isClosed()) {
        cleanup();
        return;
      }
      heartbeat = setInterval(() => {
        if (isClosed()) {
          cleanup();
          return;
        }
        res.write(": keepalive\n\n");
      }, 15_000);
      heartbeat.unref();
    } catch (error) {
      sendError(res, error);
    }
  });

  return router;
}

export const agentMessagesRouter = createAgentMessagesRouter();
