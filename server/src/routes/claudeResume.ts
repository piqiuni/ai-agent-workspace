import express, { type NextFunction, type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { ClaudeTranscriptError, readClaudeTranscript } from "../claude.js";
import {
  DEFAULT_CLAUDE_RESUME_MODE,
  getHost,
  getUserClaudeResumeMode,
  isClaudeResumeMode,
  setUserClaudeResumeMode,
} from "../db.js";
import { disabledHostPayload, isHostDisabled } from "../hostDisabled.js";
import { captureTurnCheckpointSafe, checkpointLabelFromText } from "../git/checkpoints.js";
import { resolveSessionAttachments } from "../sessions/inputAttachments.js";
import {
  activeLocalClaudeTurns,
  buildPendingClaudeSummary,
  getPendingLocalClaudeSession,
  interruptLocalClaudeResume,
  LocalClaudeResumeError,
  mapGenericPermissionToClaudeMode,
  normalizeClaudeSessionId,
  sendLocalClaudeResumeMessage,
  subscribeLocalClaudeStream,
} from "../providers/claude/localResume.js";

export const claudeSettingsRouter = express.Router();
export const claudeResumeRouter = express.Router();

claudeSettingsRouter.get("/claude-mode", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  res.json({
    mode: getUserClaudeResumeMode(user.id),
    defaultMode: DEFAULT_CLAUDE_RESUME_MODE,
  });
});

claudeSettingsRouter.put("/claude-mode", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const rawMode = body.mode ?? body.claude_resume_mode;
  if (!isClaudeResumeMode(rawMode)) {
    res.status(400).json({
      error: "mode must be 'turn-resume' or 'pty-only'",
      code: "validation_failed",
    });
    return;
  }
  const mode = setUserClaudeResumeMode(user.id, rawMode);
  res.json({ ok: true, mode });
});

function resolveLocalClaudeHost(req: Request, res: Response) {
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

function ensureTurnResumeEnabled(userId: string, res: Response): boolean {
  if (getUserClaudeResumeMode(userId) === "pty-only") {
    res.status(409).json({
      error:
        "Claude Code is configured in pty-only mode; use the native terminal or switch claude_resume_mode to turn-resume",
      code: "conflict",
    });
    return false;
  }
  return true;
}

claudeResumeRouter.get(
  "/:id/sessions/:sid",
  requireUser,
  (req: Request, res: Response, next: NextFunction) => {
    const sid = String(req.params.sid);
    if (!sid.startsWith("claude:")) {
      next();
      return;
    }
    const pending = getPendingLocalClaudeSession(sid);
    if (!pending) {
      next();
      return;
    }
    const ctx = resolveLocalClaudeHost(req, res);
    if (!ctx) return;
    if (pending.userId !== ctx.userId || pending.hostId !== ctx.host.id) {
      next();
      return;
    }
    const active = activeLocalClaudeTurns.get(pending.nativeId);
    res.json({
      session: buildPendingClaudeSummary(pending),
      turns: active ? [active.turn] : [],
      nextCursor: null,
      warning: null,
      usage: active?.usage ?? null,
    });
  },
);

claudeResumeRouter.post(
  "/:id/sessions/:sid/messages",
  requireUser,
  async (req: Request, res: Response, next: NextFunction) => {
    const sid = String(req.params.sid);
    if (!sid.startsWith("claude:")) {
      next();
      return;
    }
    const ctx = resolveLocalClaudeHost(req, res);
    if (!ctx) return;
    if (!ensureTurnResumeEnabled(ctx.userId, res)) return;

    const body = (req.body ?? {}) as Record<string, unknown>;
    const resolvedAttachments = await resolveSessionAttachments(body, ctx.userId, ctx.host, {
      allowRemoteImageUrl: false,
    });
    if (resolvedAttachments.error) {
      res.status(resolvedAttachments.error.status).json({
        error: resolvedAttachments.error.error,
        code: resolvedAttachments.error.code,
      });
      return;
    }
    if (resolvedAttachments.images.length > 0 && ctx.host.config.kind !== "local") {
      res.status(409).json({
        error: "Claude Code image input is only available for local turn-resume sessions",
        code: "image_input_unsupported",
      });
      return;
    }
    const text = String(body.text ?? body.prompt ?? "");
    const rawPermissionMode =
      typeof body.permissionMode === "string"
        ? body.permissionMode
        : typeof body.mode === "string"
          ? body.mode
          : typeof body.permission === "string"
            ? mapGenericPermissionToClaudeMode(body.permission)
            : null;
    try {
      if (ctx.host.config.kind === "local") {
        const claudeCwd = typeof body.cwd === "string" ? body.cwd : getPendingLocalClaudeSession(sid)?.cwd ?? null;
        captureTurnCheckpointSafe({ cwd: claudeCwd, sessionId: sid, label: checkpointLabelFromText(text) });
      }
      const result = await sendLocalClaudeResumeMessage({
        userId: ctx.userId,
        host: ctx.host,
        sessionId: sid,
        text,
        images: resolvedAttachments.images,
        cwd: typeof body.cwd === "string" ? body.cwd : null,
        model: typeof body.model === "string" ? body.model : null,
        effort:
          typeof body.effort === "string"
            ? body.effort
            : typeof body.reasoningEffort === "string"
              ? body.reasoningEffort
              : null,
        permissionMode: rawPermissionMode,
      });
      res.json(result);
    } catch (error) {
      if (error instanceof LocalClaudeResumeError) {
        res.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
      res.status(502).json({ error: (error as Error).message, code: "upstream_failed" });
    }
  },
);

claudeResumeRouter.post(
  "/:id/sessions/:sid/interrupt",
  requireUser,
  (req: Request, res: Response, next: NextFunction) => {
    const sid = String(req.params.sid);
    if (!sid.startsWith("claude:")) {
      next();
      return;
    }
    const ctx = resolveLocalClaudeHost(req, res);
    if (!ctx) return;
    if (!ensureTurnResumeEnabled(ctx.userId, res)) return;
    if (ctx.host.config.kind !== "local") {
      res.status(409).json({
        error: "Direct Claude Code turn-resume interrupt is only available on local hosts",
        code: "conflict",
      });
      return;
    }
    res.json(interruptLocalClaudeResume(sid));
  },
);

claudeResumeRouter.get(
  "/:id/sessions/:sid/stream",
  requireUser,
  async (req: Request, res: Response, next: NextFunction) => {
    const sid = String(req.params.sid);
    if (!sid.startsWith("claude:")) {
      next();
      return;
    }
    const ctx = resolveLocalClaudeHost(req, res);
    if (!ctx) return;
    if (!ensureTurnResumeEnabled(ctx.userId, res)) return;
    if (ctx.host.config.kind !== "local") {
      res.status(409).json({
        error: "Claude Code turn-resume streaming is only available on local hosts",
        code: "conflict",
      });
      return;
    }
    const nativeId = normalizeClaudeSessionId(sid);
    if (!nativeId) {
      res.status(400).json({ error: "Claude Code session ID is invalid", code: "validation_failed" });
      return;
    }

    let initialPayload: Record<string, unknown>;
    const pending = getPendingLocalClaudeSession(nativeId);
    const active = activeLocalClaudeTurns.get(nativeId);
    if (pending) {
      initialPayload = {
        session: buildPendingClaudeSummary(pending),
        turns: active ? [active.turn] : [],
        nextCursor: null,
        warning: null,
        usage: active?.usage ?? null,
      };
    } else {
      try {
        const read = await readClaudeTranscript(ctx.host.config, nativeId, { turns: 80 });
        const turns = active ? [...read.turns, active.turn] : read.turns;
        initialPayload = {
          ...read,
          session: {
            ...read.session,
            status: active ? "running" : "idle",
            liveOwner: active ? "hub" : null,
            ownership: active ? "hub-owned" : "native-external",
          },
          turns,
          usage: active?.usage ?? read.usage ?? null,
        };
      } catch (error) {
        if (error instanceof ClaudeTranscriptError) {
          res.status(error.status).json({ error: error.message, code: error.code });
          return;
        }
        res.status(502).json({ error: (error as Error).message, code: "upstream_failed" });
        return;
      }
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    });
    let nextId = 0;
    let closed = false;
    const send = (event: string, data: unknown): void => {
      if (closed || res.writableEnded || res.destroyed) return;
      nextId += 1;
      res.write(`id: ${nextId}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    send("meta", { session: initialPayload.session });
    send("snapshot", initialPayload);
    if (initialPayload.usage) send("usage", initialPayload.usage);

    const unsubscribe = subscribeLocalClaudeStream(nativeId, send);
    req.on("close", () => {
      closed = true;
      unsubscribe();
    });
  },
);
