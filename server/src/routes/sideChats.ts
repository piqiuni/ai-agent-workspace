import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  closeConversationSideChat,
  createConversationSideChat,
  listPublicSideChats,
  reopenConversationSideChat,
  saveConversationSideChat,
  publicSideChat,
  SideChatError,
} from "../conversationSideChats.js";

export const sideChatsRouter = express.Router();

function parentId(req: Request): string {
  return String(req.params.id ?? "").trim();
}

function handleError(error: unknown, res: Response): void {
  if (error instanceof SideChatError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  res.status(502).json({
    error: error instanceof Error ? error.message : String(error),
    code: "upstream_failed",
  });
}

sideChatsRouter.post("/:id/side", requireUser, async (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const created = await createConversationSideChat(user.id, {
      parentConversationId: parentId(req),
      workspaceId: String(body.workspaceId ?? ""),
      storage: body.storage as "ephemeral" | "persistent",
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
  "/:id/side/:relationId/save",
  requireUser,
  (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    try {
      const sideChat = saveConversationSideChat(
        user.id,
        String(req.params.relationId),
      );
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
      const sideChat = reopenConversationSideChat(
        user.id,
        String(req.params.relationId),
      );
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
