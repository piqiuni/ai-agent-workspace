import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  closeConversationSideChat,
  createConversationSideChat,
  interruptSideChat,
  listPublicSideChats,
  publicSideChat,
  reopenConversationSideChat,
  saveConversationSideChat,
  sendSideChatMessage,
  SideChatError,
  subscribeSideChatStream,
} from "../conversationSideChats.js";
import { listSafeDirectModelEndpoints } from "../recap/directModelConfig.js";
import { CodexCommandRunnerUnavailableError } from "../providers/codex/commandRunnerCapability.js";
import type { SideChatDirectModelSelection, SideChatModeRequest } from "../sideChatContract.js";

export const sideChatsRouter = express.Router();

function parentId(req: Request): string {
  return String(req.params.id ?? "").trim();
}

function parseDirectModelBody(raw: unknown): SideChatDirectModelSelection | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  const endpointId = typeof candidate.endpointId === "string" ? candidate.endpointId.trim() : "";
  const modelId = typeof candidate.modelId === "string" ? candidate.modelId.trim() : "";
  if (!endpointId || !modelId) return null;
  return { endpointId, modelId };
}

function handleError(error: unknown, res: Response): void {
  if (error instanceof CodexCommandRunnerUnavailableError) {
    res.status(error.status).json(error.toHttpBody());
    return;
  }
  if (error instanceof SideChatError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  res.status(502).json({
    error: error instanceof Error ? error.message : String(error),
    code: "upstream_failed",
  });
}

// Registered before `/:id/side` so `/api/conversations/side/executors` always matches cleanly.
sideChatsRouter.get("/side/executors", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  try {
    res.set("Cache-Control", "no-store").json({
      endpoints: listSafeDirectModelEndpoints(user.id),
    });
  } catch (error) {
    handleError(error, res);
  }
});

sideChatsRouter.post("/:id/side", requireUser, async (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const mode: SideChatModeRequest = body.mode === "auto" ? "auto" : "native";
    const created = await createConversationSideChat(user.id, {
      parentConversationId: parentId(req),
      workspaceId: typeof body.workspaceId === "string" ? body.workspaceId : null,
      storage:
        body.storage === "ephemeral" || body.storage === "persistent"
          ? body.storage
          : mode === "auto"
            ? "ephemeral"
            : (body.storage as "ephemeral" | "persistent"),
      mode,
      hostId: typeof body.hostId === "string" ? body.hostId : null,
      model: typeof body.model === "string" ? body.model : null,
      reasoningEffort:
        typeof body.reasoningEffort === "string"
          ? body.reasoningEffort
          : typeof body.effort === "string"
            ? body.effort
            : null,
      initialMessage:
        typeof body.initialMessage === "string"
          ? body.initialMessage
          : typeof body.message === "string"
            ? body.message
            : null,
      directModel: parseDirectModelBody(body.directModel),
      permission: body.permission === "workspace-write" ? "workspace-write" : "readonly",
    });
    res.status(201).json({
      sideChat: publicSideChat(created.sideChat),
      session: created.session,
    });
  } catch (error) {
    handleError(error, res);
  }
});

sideChatsRouter.get("/:id/side", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  try {
    res.json({ sideChats: listPublicSideChats(user.id, parentId(req)) });
  } catch (error) {
    handleError(error, res);
  }
});

sideChatsRouter.post(
  "/:id/side/:relationId/messages",
  requireUser,
  async (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const text =
        typeof body.text === "string"
          ? body.text
          : typeof body.message === "string"
            ? body.message
            : "";
      const result = await sendSideChatMessage(
        user.id,
        String(req.params.relationId),
        text,
        parseDirectModelBody(body.directModel),
      );
      res.status(202).json({ ok: true, ...result });
    } catch (error) {
      handleError(error, res);
    }
  },
);

sideChatsRouter.get(
  "/:id/side/:relationId/stream",
  requireUser,
  (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    const relationId = String(req.params.relationId);
    let unsubscribe: (() => void) | null = null;
    try {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      let closed = false;
      const send = (event: string, data: unknown): void => {
        if (closed) return;
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      unsubscribe = subscribeSideChatStream(user.id, relationId, send);
      const cleanup = (): void => {
        if (closed) return;
        closed = true;
        unsubscribe?.();
        unsubscribe = null;
      };
      req.on("close", cleanup);
      res.on("close", cleanup);
    } catch (error) {
      unsubscribe?.();
      if (!res.headersSent) {
        handleError(error, res);
      } else {
        res.end();
      }
    }
  },
);

sideChatsRouter.post(
  "/:id/side/:relationId/interrupt",
  requireUser,
  async (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    try {
      const result = await interruptSideChat(user.id, String(req.params.relationId));
      res.json(result);
    } catch (error) {
      handleError(error, res);
    }
  },
);

sideChatsRouter.post(
  "/:id/side/:relationId/save",
  requireUser,
  (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    try {
      const sideChat = saveConversationSideChat(user.id, String(req.params.relationId));
      res.json({ sideChat });
    } catch (error) {
      handleError(error, res);
    }
  },
);

sideChatsRouter.post(
  "/:id/side/:relationId/reopen",
  requireUser,
  (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    try {
      const sideChat = reopenConversationSideChat(user.id, String(req.params.relationId));
      res.json({ sideChat });
    } catch (error) {
      handleError(error, res);
    }
  },
);

sideChatsRouter.delete(
  "/:id/side/:relationId",
  requireUser,
  async (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    try {
      const sideChat = await closeConversationSideChat(
        user.id,
        String(req.params.relationId),
      );
      res.json({ sideChat });
    } catch (error) {
      handleError(error, res);
    }
  },
);
