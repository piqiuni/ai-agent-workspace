import express, { type Request, type Response } from "express";

import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { InputWriteError } from "../codexInput.js";
import type { ProviderId } from "../contracts.js";
import { getHost } from "../db.js";
import { isHandoffProvider, listTurnLinkGroup } from "../db/turnLinks.js";
import { disabledHostPayload, isHostDisabled } from "../hostDisabled.js";
import { AcpProviderError } from "../providers/acp.js";
import { LocalAgyResumeError } from "../providers/agy/localResume.js";
import { LocalClaudeResumeError } from "../providers/claude/localResume.js";
import { CodexCommandRunnerUnavailableError } from "../providers/codex/commandRunnerCapability.js";
import { MentionRequestError } from "../mentions.js";
import { executeCrossAgentHandoff, HandoffError } from "../sessions/handoff.js";
import { TurnLeaseBusyError } from "../sessions/turnLease.js";
import { loadUnifiedTurnLinkTimeline } from "../sessions/unifiedTimeline.js";

export const handoffRouter = express.Router();

function resolveHost(req: Request, res: Response) {
  const user = (req as AuthenticatedRequest).user!;
  const host = getHost(user.id, String(req.params.id));
  if (!host) {
    res.status(404).json({ error: "host not found", code: "not_found" });
    return null;
  }
  if (isHostDisabled(host.config)) {
    res.status(409).json(disabledHostPayload());
    return null;
  }
  return { userId: user.id, host };
}

function respondHandoffError(error: unknown, res: Response): void {
  if (error instanceof TurnLeaseBusyError) {
    res.status(error.status).json(error.toHttpBody());
    return;
  }
  if (error instanceof CodexCommandRunnerUnavailableError) {
    res.status(error.status).json(error.toHttpBody());
    return;
  }
  if (error instanceof HandoffError || error instanceof MentionRequestError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  if (error instanceof LocalAgyResumeError || error instanceof LocalClaudeResumeError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  if (error instanceof AcpProviderError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  if (error instanceof InputWriteError) {
    res.status(409).json({
      error: error.message,
      code: error.code,
      operationId: error.operationId,
    });
    return;
  }
  res.status(502).json({
    error: error instanceof Error ? error.message : "cross-agent handoff failed",
    code: "upstream_failed",
  });
}

handoffRouter.get(
  "/:id/sessions/:sid/turn-links",
  requireUser,
  async (req: Request, res: Response) => {
    const context = resolveHost(req, res);
    if (!context) return;
    const sessionId = String(req.params.sid);
    const includeTurns = req.query.includeTurns === "1" || req.query.includeTurns === "true";
    if (includeTurns) {
      try {
        const unified = await loadUnifiedTurnLinkTimeline({
          userId: context.userId,
          host: context.host,
          sessionId,
        });
        res.set("Cache-Control", "no-store").json(unified);
      } catch (error) {
        respondHandoffError(error, res);
      }
      return;
    }
    const result = listTurnLinkGroup(context.userId, context.host.id, sessionId);
    res.set("Cache-Control", "no-store").json(result);
  },
);

handoffRouter.post(
  "/:id/sessions/:sid/handoff",
  requireUser,
  async (req: Request, res: Response) => {
    const context = resolveHost(req, res);
    if (!context) return;
    const sessionId = String(req.params.sid);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const targetProvider = body.targetProvider;
    if (!isHandoffProvider(targetProvider)) {
      res.status(400).json({
        error: "targetProvider must be 'codex', 'agy', or 'claude-code'",
        code: "validation_failed",
      });
      return;
    }
    const text = typeof body.text === "string" ? body.text : "";
    if (!text.trim()) {
      res.status(400).json({
        error: "text is required",
        code: "validation_failed",
      });
      return;
    }
    try {
      const contextObj =
        body.context && typeof body.context === "object" && !Array.isArray(body.context)
          ? (body.context as Record<string, unknown>)
          : undefined;
      const result = await executeCrossAgentHandoff({
        userId: context.userId,
        host: context.host,
        sourceSessionId: sessionId,
        targetProvider: targetProvider as ProviderId,
        text,
        model: typeof body.model === "string" ? body.model : null,
        effort: typeof body.effort === "string" ? body.effort : null,
        mode: typeof body.mode === "string" ? body.mode : null,
        permission: typeof body.permission === "string" ? body.permission : null,
        cwd: typeof body.cwd === "string" ? body.cwd : null,
        context: contextObj,
      });
      res.json(result);
    } catch (error) {
      respondHandoffError(error, res);
    }
  },
);
