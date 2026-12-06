import express, { type Request, type Response } from "express";
import { requireUser } from "../auth.js";
import { InputWriteError } from "../codexInput.js";
import type { HostRow } from "../db.js";
import {
  CheckpointError,
  diffFromCheckpoint,
  listTurnCheckpoints,
  restoreTurnCheckpoint,
} from "../git/checkpoints.js";
import {
  runCodexSessionAction,
  type CodexSessionAction,
  type RunCodexSessionActionOptions,
  type RunCodexSessionActionResult,
} from "../git/codexSessionAction.js";
import { acpSessionFor } from "../providers/acp.js";
import { getPendingLocalClaudeSession } from "../providers/claude/localResume.js";
import { RpcError } from "../rpc/transport.js";
import { cachedSession } from "../sessions.js";
import { TurnLeaseBusyError } from "../sessions/turnLease.js";
import { hostOr404 } from "./sessions/shared.js";

export {
  runCodexSessionAction,
  type CodexSessionAction,
  type RunCodexSessionActionOptions,
  type RunCodexSessionActionResult,
};

export const checkpointsRouter = express.Router();

function resolveSessionCwd(
  userId: string,
  host: HostRow,
  sessionId: string,
  explicitCwd: unknown,
): string | null {
  if (typeof explicitCwd === "string" && explicitCwd.trim()) return explicitCwd.trim();
  const cached = cachedSession(host.id, sessionId)?.session.cwd;
  if (cached && cached.trim()) return cached.trim();
  if (sessionId.startsWith("agy:")) {
    const acp = acpSessionFor(userId, host.id, sessionId.slice("agy:".length));
    if (acp?.cwd) return acp.cwd;
  }
  if (sessionId.startsWith("claude:")) {
    const pending = getPendingLocalClaudeSession(sessionId);
    if (pending?.cwd) return pending.cwd;
  }
  return null;
}

function handleCheckpointError(error: unknown, res: Response): void {
  if (error instanceof CheckpointError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  if (error instanceof TurnLeaseBusyError) {
    res.status(error.status).json(error.toHttpBody());
    return;
  }
  if (error instanceof InputWriteError) {
    res.status(409).json({ error: error.message, code: error.code, operationId: error.operationId });
    return;
  }
  if (error instanceof RpcError) {
    res.status(502).json({ error: error.message, code: "upstream_failed" });
    return;
  }
  res.status(500).json({ error: error instanceof Error ? error.message : String(error), code: "internal_error" });
}

checkpointsRouter.get(
  "/:id/sessions/:sid/checkpoints",
  requireUser,
  async (req: Request, res: Response) => {
    const context = hostOr404(req, res);
    if (!context?.host) return;
    const host = context.host;
    const sid = String(req.params.sid);
    if (host.config.kind !== "local") {
      res.json({ supported: false, isGitRepo: false, repoRoot: null, reason: "remote_host_unsupported", checkpoints: [] });
      return;
    }
    const cwd = resolveSessionCwd(context.userId, host, sid, req.query.cwd);
    if (!cwd) {
      res.json({ supported: true, isGitRepo: false, repoRoot: null, reason: "missing_cwd", checkpoints: [] });
      return;
    }
    try {
      const listing = await listTurnCheckpoints(cwd, sid);
      res.set("Cache-Control", "no-store").json({
        supported: true,
        isGitRepo: listing.isGitRepo,
        repoRoot: listing.repoRoot,
        checkpoints: listing.checkpoints,
      });
    } catch (error) {
      handleCheckpointError(error, res);
    }
  },
);

checkpointsRouter.get(
  "/:id/sessions/:sid/checkpoints/:turnKey/diff",
  requireUser,
  async (req: Request, res: Response) => {
    const context = hostOr404(req, res);
    if (!context?.host) return;
    const host = context.host;
    const sid = String(req.params.sid);
    const turnKey = String(req.params.turnKey);
    if (host.config.kind !== "local") {
      res.status(409).json({ error: "Turn checkpoints are only supported on local hosts", code: "conflict" });
      return;
    }
    const cwd = resolveSessionCwd(context.userId, host, sid, req.query.cwd);
    if (!cwd) {
      res.status(400).json({ error: "cwd is required", code: "validation_failed" });
      return;
    }
    const compareTurnKey =
      typeof req.query.compareTo === "string" && req.query.compareTo.trim()
        ? req.query.compareTo.trim()
        : null;
    try {
      const diff = await diffFromCheckpoint(cwd, sid, turnKey, { compareTurnKey });
      res.set("Cache-Control", "no-store").json(diff);
    } catch (error) {
      handleCheckpointError(error, res);
    }
  },
);

checkpointsRouter.post(
  "/:id/sessions/:sid/checkpoints/:turnKey/restore",
  requireUser,
  async (req: Request, res: Response) => {
    const context = hostOr404(req, res);
    if (!context?.host) return;
    const host = context.host;
    const sid = String(req.params.sid);
    const turnKey = String(req.params.turnKey);
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.confirm !== true) {
      res.status(400).json({
        error: "Explicit confirmation (confirm: true) is required to restore a checkpoint",
        code: "validation_failed",
      });
      return;
    }
    if (host.config.kind !== "local") {
      res.status(409).json({ error: "Turn checkpoints are only supported on local hosts", code: "conflict" });
      return;
    }
    const cwd = resolveSessionCwd(context.userId, host, sid, body.cwd);
    if (!cwd) {
      res.status(400).json({ error: "cwd is required", code: "validation_failed" });
      return;
    }
    try {
      res.json(await restoreTurnCheckpoint(cwd, sid, turnKey, { confirm: true }));
    } catch (error) {
      handleCheckpointError(error, res);
    }
  },
);

checkpointsRouter.post(
  "/:id/sessions/:sid/codex-action",
  requireUser,
  async (req: Request, res: Response) => {
    const context = hostOr404(req, res);
    if (!context?.host) return;
    const host = context.host;
    const sid = String(req.params.sid);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const action = body.action;
    if (action !== "compact" && action !== "revert") {
      res.status(400).json({ error: "action must be 'compact' or 'revert'", code: "validation_failed" });
      return;
    }
    const turnId = typeof body.turnId === "string" ? body.turnId.trim() : null;
    const cwd = resolveSessionCwd(context.userId, host, sid, body.cwd);
    try {
      res.json(await runCodexSessionAction({ userId: context.userId, host, threadId: sid, action, turnId, cwd }));
    } catch (error) {
      handleCheckpointError(error, res);
    }
  },
);
