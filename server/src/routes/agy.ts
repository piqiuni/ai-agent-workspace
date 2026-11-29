import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { getHost } from "../db.js";
import {
  bareAgyId,
  hostSupportsAgy,
  interruptAgyConversation,
  listAgyConversations,
  openAgyConversation,
  sendAgyMessage,
  snapshotAgyState,
  subscribeAgyState,
} from "../agy.js";
import { disabledHostPayload, isHostDisabled } from "../hostDisabled.js";

export const agyRouter = express.Router();

function contextOf(
  req: Request,
  res: Response,
): { userId: string; host: ReturnType<typeof getHost> } | null {
  const user = (req as AuthenticatedRequest).user!;
  const host = getHost(user.id, String(req.params.id));
  if (!host) {
    res.status(404).json({ error: "host not found" });
    return null;
  }
  if (isHostDisabled(host.config)) {
    res.status(409).json(disabledHostPayload());
    return null;
  }
  if (!hostSupportsAgy(host)) {
    res.status(404).json({ error: "AGY is not available on this host" });
    return null;
  }
  return { userId: user.id, host };
}

agyRouter.get("/:id/agy/conversations", requireUser, async (req: Request, res: Response) => {
  const context = contextOf(req, res);
  if (!context?.host) return;
  try {
    const result = await listAgyConversations(context.userId, context.host, {
      force: String(req.query.refresh ?? "") === "1",
      search: req.query.search ? String(req.query.search) : undefined,
      includeInternal: String(req.query.internal ?? "") === "1",
      includeEmpty: String(req.query.empty ?? "") === "1",
    });
    res.json(result);
  } catch (error) {
    res.status(502).json({ error: (error as Error).message });
  }
});

agyRouter.get(
  "/:id/agy/conversations/:cid",
  requireUser,
  async (req: Request, res: Response) => {
    const context = contextOf(req, res);
    if (!context?.host) return;
    try {
      bareAgyId(String(req.params.cid));
      const state = await openAgyConversation(
        context.userId,
        context.host,
        String(req.params.cid),
      );
      res.json({ ...snapshotAgyState(state), provider: "agy" });
    } catch (error) {
      res.status(502).json({ error: (error as Error).message });
    }
  },
);

agyRouter.get(
  "/:id/agy/conversations/:cid/stream",
  requireUser,
  async (req: Request, res: Response) => {
    const context = contextOf(req, res);
    if (!context?.host) return;
    let state;
    try {
      bareAgyId(String(req.params.cid));
      state = await openAgyConversation(context.userId, context.host, String(req.params.cid));
    } catch (error) {
      res.status(502).json({ error: (error as Error).message });
      return;
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    });
    let nextId = 0;
    const send = (event: string, data: unknown): void => {
      nextId += 1;
      res.write(`id: ${nextId}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const unsubscribe = subscribeAgyState(state, send);
    send("meta", { session: state.session });
    send("snapshot", snapshotAgyState(state));
    if (state.warning) send("warning", { message: state.warning });
    req.on("close", unsubscribe);
  },
);

agyRouter.post(
  "/:id/agy/conversations/:cid/messages",
  requireUser,
  async (req: Request, res: Response) => {
    const context = contextOf(req, res);
    if (!context?.host) return;
    if ((req.body ?? {}).context !== undefined) {
      res.status(409).json({
        error: "citation context is not supported for AGY",
        code: "conflict",
        capability: "citation_context",
        support: "unsupported",
      });
      return;
    }
    const text = String((req.body ?? {}).text ?? "");
    try {
      bareAgyId(String(req.params.cid));
      const result = await sendAgyMessage(
        context.userId,
        context.host,
        String(req.params.cid),
        text,
      );
      res.json(result);
    } catch (error) {
      const message = (error as Error).message;
      res.status(/still answering/i.test(message) ? 409 : 502).json({ error: message });
    }
  },
);

agyRouter.post(
  "/:id/agy/conversations/:cid/interrupt",
  requireUser,
  async (req: Request, res: Response) => {
    const context = contextOf(req, res);
    if (!context?.host) return;
    try {
      bareAgyId(String(req.params.cid));
      const result = await interruptAgyConversation(
        context.userId,
        context.host,
        String(req.params.cid),
      );
      res.json(result);
    } catch (error) {
      res.status(502).json({ error: (error as Error).message });
    }
  },
);
