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
import {
  AcpProviderError,
  acpSessionFor,
  acpSessionSnapshot,
  cancelAcpPrompt,
  hostSupportsAcp,
  listAcpSessionsForHost,
  setAcpConfigOption,
  startAcpPrompt,
  subscribeAcpState,
} from "../providers/acp.js";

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
  if (!hostSupportsAgy(host) && !hostSupportsAcp(host)) {
    res.status(404).json({ error: "AGY is not available on this host" });
    return null;
  }
  return { userId: user.id, host };
}

agyRouter.get("/:id/agy/conversations", requireUser, async (req: Request, res: Response) => {
  const context = contextOf(req, res);
  if (!context?.host) return;
  try {
    if (hostSupportsAgy(context.host)) {
      const result = await listAgyConversations(context.userId, context.host, {
        force: String(req.query.refresh ?? "") === "1",
        search: req.query.search ? String(req.query.search) : undefined,
        includeInternal: String(req.query.internal ?? "") === "1",
        includeEmpty: String(req.query.empty ?? "") === "1",
      });
      if (!hostSupportsAcp(context.host)) {
        res.json(result);
        return;
      }
      const search = String(req.query.search ?? "").trim().toLowerCase();
      const acpConversations = listAcpSessionsForHost(
        context.userId,
        context.host.id,
      )
        .filter(
          (state) =>
            !search ||
            state.title.toLowerCase().includes(search) ||
            state.cwd.toLowerCase().includes(search),
        )
        .map((state) => ({
          id: state.canonicalId,
          conversationId: state.acpSessionId,
          title: state.title,
          preview: state.turns.at(-1)?.items.values().next().value?.text ?? "",
          workspace: state.cwd,
          workspaces: [state.cwd],
          updatedAt: state.updatedAt,
          numSteps: state.toolCallIds.size,
          internal: false,
          archived: false,
          nativeProjectId: null,
          projectId: null,
          dbBytes: 0,
          status: state.status === "running" ? "running" : "idle",
          provider: "agy",
        }));
      res.json({
        ...result,
        conversations: [...result.conversations, ...acpConversations],
      });
      return;
    }
    const search = String(req.query.search ?? "").trim().toLowerCase();
    const conversations = listAcpSessionsForHost(context.userId, context.host.id)
      .filter(
        (state) =>
          !search ||
          state.title.toLowerCase().includes(search) ||
          state.cwd.toLowerCase().includes(search),
      )
      .map((state) => ({
        id: state.canonicalId,
        conversationId: state.acpSessionId,
        title: state.title,
        preview: state.turns.at(-1)?.items.values().next().value?.text ?? "",
        workspace: state.cwd,
        workspaces: [state.cwd],
        updatedAt: state.updatedAt,
        numSteps: state.toolCallIds.size,
        internal: false,
        archived: false,
        nativeProjectId: null,
        projectId: null,
        dbBytes: 0,
        status: state.status === "running" ? "running" : "idle",
        provider: "agy",
      }));
    res.json({ conversations: conversations, warning: null });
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
      const cid = String(req.params.cid);
      const acp = acpSessionFor(context.userId, context.host.id, cid);
      if (acp) {
        res.json({ ...acpSessionSnapshot(acp), provider: "agy" });
        return;
      }
      if (!hostSupportsAgy(context.host)) {
        res.status(404).json({ error: "AGY conversation not found", code: "not_found" });
        return;
      }
      bareAgyId(cid);
      const state = await openAgyConversation(context.userId, context.host, cid);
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
    const cid = String(req.params.cid);
    const acp = acpSessionFor(context.userId, context.host.id, cid);
    if (acp) {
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
      const unsubscribe = subscribeAcpState(acp, send);
      req.on("close", unsubscribe);
      return;
    }
    let state;
    try {
      if (!hostSupportsAgy(context.host)) {
        res.status(404).json({ error: "AGY conversation not found", code: "not_found" });
        return;
      }
      bareAgyId(cid);
      state = await openAgyConversation(context.userId, context.host, cid);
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
      const cid = String(req.params.cid);
      if (acpSessionFor(context.userId, context.host.id, cid)) {
        res.json(await startAcpPrompt(context.userId, context.host.id, cid, text));
        return;
      }
      if (!hostSupportsAgy(context.host)) {
        res.status(404).json({ error: "AGY conversation not found", code: "not_found" });
        return;
      }
      bareAgyId(cid);
      const result = await sendAgyMessage(
        context.userId,
        context.host,
        cid,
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
      const cid = String(req.params.cid);
      if (acpSessionFor(context.userId, context.host.id, cid)) {
        res.json(cancelAcpPrompt(context.userId, context.host.id, cid));
        return;
      }
      if (!hostSupportsAgy(context.host)) {
        res.status(404).json({ error: "AGY conversation not found", code: "not_found" });
        return;
      }
      bareAgyId(cid);
      const result = await interruptAgyConversation(
        context.userId,
        context.host,
        cid,
      );
      res.json(result);
    } catch (error) {
      res.status(502).json({ error: (error as Error).message });
    }
  },
);

agyRouter.post(
  "/:id/agy/conversations/:cid/config",
  requireUser,
  async (req: Request, res: Response) => {
    const context = contextOf(req, res);
    if (!context?.host) return;
    const cid = String(req.params.cid);
    if (!acpSessionFor(context.userId, context.host.id, cid)) {
      res.status(404).json({ error: "AGY ACP conversation not found", code: "not_found" });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const configId = String(body.configId ?? "").trim();
    if (!configId) {
      res.status(400).json({ error: "configId is required", code: "validation_failed" });
      return;
    }
    if (typeof body.value !== "string" && typeof body.value !== "boolean") {
      res.status(400).json({ error: "value is invalid", code: "validation_failed" });
      return;
    }
    try {
      const configOptions = await setAcpConfigOption(
        context.userId,
        context.host.id,
        cid,
        configId,
        body.value,
      );
      res.json({ configOptions });
    } catch (error) {
      if (error instanceof AcpProviderError) {
        res.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
      res.status(502).json({ error: (error as Error).message });
    }
  },
);
