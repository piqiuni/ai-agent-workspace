import express, { type Request, type Response } from "express";
import { requireUser } from "../../auth.js";
import {
  codexInputStatus,
  inspectCodexHandoffState,
  InputWriteError,
  reconcileUnknownCodexInput,
} from "../../codexInput.js";
import { connectionFor } from "../../hub.js";
import { listEphemeralPendingRequests } from "../../providers/codex/ephemeralTurn.js";
import { buildHandoffDiagnosis } from "../../requestInventory.js";
import { requestAbortSignal } from "../../requestAbortSignal.js";
import {
  executeSessionInterruptInput,
  executeSessionMessageInput,
  hasClaudeSessionInputHandler,
  projectSessionContext,
  registerClaudeSessionInputHandler,
  type ClaudeSessionInputContext,
  type ClaudeSessionInputHandler,
  type SessionInputTarget,
} from "../../mobile/composer/sessionInputApplication.js";
import { hostOr404 } from "./shared.js";

export const sessionInputRouter = express.Router();

export {
  hasClaudeSessionInputHandler,
  registerClaudeSessionInputHandler,
  type ClaudeSessionInputContext,
  type ClaudeSessionInputHandler,
};

sessionInputRouter.get("/:id/sessions/:sid/project-context", requireUser, (req, res) => {
  const context = hostOr404(req, res);
  if (!context?.host) return;
  res.set("Cache-Control", "no-store").json(
    projectSessionContext(context.userId, context.host, String(req.params.sid)),
  );
});

sessionInputRouter.get("/:id/sessions/:sid/input-control", requireUser, (req: Request, res: Response) => {
  const context = hostOr404(req, res);
  if (!context?.host) return;
  res.set("Cache-Control", "no-store").json(codexInputStatus(context.host, String(req.params.sid)));
});

sessionInputRouter.get(
  "/:id/sessions/:sid/input-control/diagnose",
  requireUser,
  async (req: Request, res: Response) => {
    const context = hostOr404(req, res);
    if (!context?.host) return;
    const threadId = String(req.params.sid);
    const connection = connectionFor(context.userId, context.host);
    try {
      // Observation only: thread/read, thread/queue/list and the Hub's local
      // pending list. This route never fences, switches, transfers or answers.
      const state = await inspectCodexHandoffState(connection, threadId);
      const requests = [
        ...connection
          .listPendingRequests()
          .filter((request) => request.params.threadId === threadId),
        ...listEphemeralPendingRequests(context.userId, context.host.id, threadId),
      ];
      res.set("Cache-Control", "no-store").json(buildHandoffDiagnosis({
        threadId,
        state,
        requests,
        inputControl: codexInputStatus(context.host, threadId),
        connected: connection.connected,
        hostStatus: connection.state.status,
      }));
    } catch (error) {
      res.status(502).json({ error: (error as Error).message });
    }
  },
);

sessionInputRouter.post(
  "/:id/sessions/:sid/input-control/reconcile",
  requireUser,
  async (req: Request, res: Response) => {
    const context = hostOr404(req, res);
    if (!context?.host) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const operationId = typeof body.operationId === "string" ? body.operationId : "";
    if (body.confirmPossibleDelivery !== true) {
      res.status(400).json({ error: "Explicit confirmation is required", code: "invalid_request" });
      return;
    }
    try {
      await reconcileUnknownCodexInput(
        context.host,
        String(req.params.sid),
        operationId,
        true,
        connectionFor(context.userId, context.host),
      );
      res.json({ ok: true, state: "ready" });
    } catch (error) {
      inputErrorResponse(error, res);
    }
  },
);

function inputErrorResponse(error: unknown, res: Response): void {
  if (error instanceof InputWriteError) {
    res.status(409).json({ error: error.message, code: error.code, operationId: error.operationId });
  } else {
    res.status(502).json({ error: (error as Error).message });
  }
}

function legacySessionInputTarget(sessionId: string): SessionInputTarget {
  if (sessionId.startsWith("claude:")) {
    return {
      provider: "claude-code",
      nativeId: sessionId.slice("claude:".length),
      threadId: sessionId,
    };
  }
  if (sessionId.startsWith("agy:")) {
    return {
      provider: "agy",
      nativeId: sessionId.slice("agy:".length),
      threadId: sessionId,
    };
  }
  return { provider: "codex", nativeId: sessionId, threadId: sessionId };
}

sessionInputRouter.post(
  "/:id/sessions/:sid/messages",
  requireUser,
  async (req: Request, res: Response) => {
    const context = hostOr404(req, res);
    if (!context?.host) return;
    const result = await executeSessionMessageInput({
      userId: context.userId,
      host: context.host,
      target: legacySessionInputTarget(String(req.params.sid)),
      body: (req.body ?? {}) as Record<string, unknown>,
      signal: requestAbortSignal(res),
    });
    if (!result.ok) {
      res.status(result.status).json(
        result.responseBody ?? {
          error: result.error,
          code: result.code,
          ...(result.operationId ? { operationId: result.operationId } : {}),
        },
      );
      return;
    }
    res.json(result.payload);
  },
);

sessionInputRouter.post(
  "/:id/sessions/:sid/interrupt",
  requireUser,
  async (req: Request, res: Response) => {
    const context = hostOr404(req, res);
    if (!context?.host) return;
    const result = await executeSessionInterruptInput({
      userId: context.userId,
      host: context.host,
      target: legacySessionInputTarget(String(req.params.sid)),
      body: (req.body ?? {}) as Record<string, unknown>,
    });
    if (!result.ok) {
      res.status(result.status).json(
        result.responseBody ?? {
          error: result.error,
          code: result.code,
          ...(result.operationId ? { operationId: result.operationId } : {}),
        },
      );
      return;
    }
    res.json(result.payload);
  },
);
