import express, { type NextFunction, type Request, type RequestHandler, type Response } from "express";
import type { DatabaseSync } from "node:sqlite";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { ModelChatError } from "../modelGateway/chat/errors.js";
import { ModelChatService } from "../modelGateway/chat/service.js";
import { createDirectModelChatService } from "../modelGateway/chat/factory.js";
import type { ModelAttemptEvent } from "../modelGateway/chat/events.js";
import { normalizeCursor } from "../modelGateway/chat/validation.js";
import { ModelGatewayError } from "../modelGateway/errors.js";
import { OpenAICompatibleAdapterError } from "../modelGateway/providers/openaiCompatibleTypes.js";

export interface ModelGatewayRouterDeps {
  chatService?: ModelChatService;
  authenticate?: RequestHandler;
  database?: DatabaseSync;
}

function normalizedAddress(address: string): string {
  const value = address.trim().toLowerCase();
  return value.startsWith("::ffff:") ? value.slice("::ffff:".length) : value;
}

function isLoopbackAddress(address: string): boolean {
  const value = normalizedAddress(address).replace(/^\[|\]$/g, "");
  return value === "::1" || value === "localhost" || /^127(?:\.\d{1,3}){3}$/.test(value);
}

function isLoopbackHostHeader(raw: string): boolean {
  if (!raw.trim()) return false;
  try {
    const hostname = new URL(`http://${raw}`).hostname.replace(/^\[|\]$/g, "");
    return isLoopbackAddress(hostname);
  } catch {
    return false;
  }
}

/** Direct-loopback only: proxies and remote browsers must use the mobile protocol. */
export function isDirectLoopbackRequest(req: Request): boolean {
  if (req.headers["x-forwarded-for"] !== undefined || req.headers.forwarded !== undefined) {
    return false;
  }
  if (!isLoopbackAddress(req.socket.remoteAddress ?? "")) return false;
  return isLoopbackHostHeader(String(req.headers.host ?? ""));
}

function requireDirectLoopback(req: Request, res: Response, next: NextFunction): void {
  if (!isDirectLoopbackRequest(req)) {
    res.status(403).json({
      error: "Model gateway management is available only from direct loopback",
      code: "loopback_required",
    });
    return;
  }
  next();
}

function userIdOf(req: Request): string {
  const user = (req as AuthenticatedRequest).user;
  if (!user) {
    throw new ModelChatError(401, "invalid_request", "Authentication is required");
  }
  return user.id;
}

function sendError(res: Response, error: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  if (error instanceof ModelChatError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  if (error instanceof ModelGatewayError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  if (error instanceof OpenAICompatibleAdapterError) {
    res.status(502).json({
      error: "The upstream model request failed",
      code: error.code,
      phase: error.phase,
    });
    return;
  }
  res.status(500).json({ error: "Model gateway request failed", code: "internal_error" });
}

function writeEvent(res: Response, event: ModelAttemptEvent): void {
  res.write(`id: ${event.seq}\n`);
  res.write(`event: ${event.type}\n`);
  res.write(`data: ${JSON.stringify(event.data)}\n\n`);
}

function isTerminalEvent(event: ModelAttemptEvent): boolean {
  return event.type === "attempt_end";
}

export function createModelGatewayRouter(deps: ModelGatewayRouterDeps = {}): express.Router {
  const router = express.Router();
  const auth = deps.authenticate ?? requireUser;
  if (!deps.chatService && !deps.database) {
    throw new Error("Model gateway router requires chatService or database");
  }
  const service =
    deps.chatService ?? createDirectModelChatService({ database: deps.database! });
  router.use(auth, requireDirectLoopback);
  router.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  router.get("/endpoints", (req: Request, res: Response) => {
    try {
      res.json({ endpoints: service.listEndpoints(userIdOf(req)) });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/endpoints", (req: Request, res: Response) => {
    try {
      res.status(201).json({ endpoint: service.createEndpoint(userIdOf(req), req.body) });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.put("/endpoints/:id", (req: Request, res: Response) => {
    try {
      res.json({
        endpoint: service.updateEndpoint(userIdOf(req), String(req.params.id), req.body),
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.put("/endpoints/:id/credential", (req: Request, res: Response) => {
    try {
      res.json({
        endpoint: service.setEndpointCredential(
          userIdOf(req),
          String(req.params.id),
          req.body,
        ),
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.delete("/endpoints/:id/credential", (req: Request, res: Response) => {
    try {
      res.json({
        endpoint: service.clearEndpointCredential(
          userIdOf(req),
          String(req.params.id),
          req.body,
        ),
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.delete("/endpoints/:id", (req: Request, res: Response) => {
    try {
      service.deleteEndpoint(userIdOf(req), String(req.params.id), req.body);
      res.json({ ok: true });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/endpoints/:id/models/discover", async (req: Request, res: Response) => {
    try {
      res.json(await service.discoverModels(userIdOf(req), String(req.params.id)));
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/assistants", (req: Request, res: Response) => {
    try {
      res.json({ assistants: service.listAssistants(userIdOf(req)) });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/assistants", (req: Request, res: Response) => {
    try {
      res.status(201).json({ assistant: service.createAssistant(userIdOf(req), req.body) });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.put("/assistants/:id", (req: Request, res: Response) => {
    try {
      res.json({
        assistant: service.updateAssistant(userIdOf(req), String(req.params.id), req.body),
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.delete("/assistants/:id", (req: Request, res: Response) => {
    try {
      service.deleteAssistant(userIdOf(req), String(req.params.id), req.body?.expectedRevision);
      res.json({ ok: true });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/chats", (req: Request, res: Response) => {
    try {
      res.json({ chats: service.listChats(userIdOf(req), req.query.limit) });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/chats", (req: Request, res: Response) => {
    try {
      res.status(201).json({ chat: service.createChat(userIdOf(req), req.body) });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/chats/:id", (req: Request, res: Response) => {
    try {
      res.json(service.getChat(userIdOf(req), String(req.params.id)));
    } catch (error) {
      sendError(res, error);
    }
  });

  router.delete("/chats/:id", (req: Request, res: Response) => {
    try {
      service.deleteChat(userIdOf(req), String(req.params.id), req.body?.confirm);
      res.json({ ok: true });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/chats/:id/messages", (req: Request, res: Response) => {
    try {
      res.status(202).json(service.sendMessage(userIdOf(req), String(req.params.id), req.body));
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/chats/:id/attempts/:attemptId/cancel", (req: Request, res: Response) => {
    try {
      res.json({
        attempt: service.cancelAttempt(
          userIdOf(req),
          String(req.params.id),
          String(req.params.attemptId),
        ),
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/chats/:id/stream", (req: Request, res: Response) => {
    let unsubscribe: (() => void) | null = null;
    let keepAlive: NodeJS.Timeout | null = null;
    try {
      const userId = userIdOf(req);
      const chatId = String(req.params.id);
      const requestedAttempt = String(req.query.attemptId ?? "").trim();
      const attemptId = requestedAttempt || service.latestAttemptIdForChat(userId, chatId);
      if (!attemptId) {
        throw new ModelChatError(404, "attempt_not_found", "Model attempt was not found");
      }
      let cursor = normalizeCursor(req.query.after);
      const lastEventId = String(req.headers["last-event-id"] ?? "").trim();
      if (lastEventId) cursor = Math.max(cursor, normalizeCursor(lastEventId));

      const cleanup = () => {
        if (unsubscribe) unsubscribe();
        if (keepAlive) clearInterval(keepAlive);
        unsubscribe = null;
        keepAlive = null;
      };
      const write = (event: ModelAttemptEvent) => {
        if (event.seq <= cursor) return;
        writeEvent(res, event);
        cursor = event.seq;
        if (isTerminalEvent(event)) {
          cleanup();
          res.end();
        }
      };

      res.status(200);
      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders?.();
      unsubscribe = service.subscribeAttemptEvents(userId, chatId, attemptId, write);
      const replay = service.listEventsAfter(userId, chatId, attemptId, cursor);
      for (const event of replay) {
        write(event);
        if (res.writableEnded) break;
      }
      if (!res.writableEnded) {
        const attempt = service.getAttempt(userId, chatId, attemptId);
        if (attempt.state !== "queued" && attempt.state !== "in_flight") {
          cleanup();
          res.end();
          return;
        }
        keepAlive = setInterval(() => {
          if (!res.writableEnded) res.write(": keepalive\n\n");
        }, 15_000);
      }
      res.on("close", cleanup);
    } catch (error) {
      if (unsubscribe) unsubscribe();
      if (keepAlive) clearInterval(keepAlive);
      sendError(res, error);
    }
  });

  router.get("/projection", (req: Request, res: Response) => {
    try {
      res.json(service.listPublicProjection(userIdOf(req)));
    } catch (error) {
      sendError(res, error);
    }
  });

  return router;
}
