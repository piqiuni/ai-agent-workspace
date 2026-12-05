import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { getHost } from "../db.js";
import { disabledHostPayload, HostDisabledError } from "../hostDisabled.js";
import { HostPathError } from "../hostPath.js";
import { HostPathReportError } from "../hostPathReport.js";
import { WorkspaceScopeError } from "../hostPathScope.js";
import {
  closeShellTerminal,
  createOrAttachShellTerminal,
  getShellTerminalContext,
  registerAndVerifyTerminalWorkspace,
  ShellTerminalScopeError,
} from "../terminalShell.js";

export const shellTerminalRouter = express.Router();

function sendTerminalError(res: Response, error: unknown): void {
  if (error instanceof HostDisabledError) {
    res.status(409).json(disabledHostPayload());
    return;
  }
  if (error instanceof ShellTerminalScopeError) {
    res.status(error.status).json({
      error: error.message,
      code: error.code,
      canRegisterWorkspace: error.recovery.canRegisterWorkspace,
      candidateCwd: error.recovery.candidateCwd,
      fallbackCwd: error.recovery.fallbackCwd,
    });
    return;
  }
  if (error instanceof WorkspaceScopeError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  if (error instanceof HostPathReportError || error instanceof HostPathError) {
    res.status(409).json({ error: error.message, code: error.code });
    return;
  }
  res.status(502).json({
    error: error instanceof Error ? error.message : "terminal operation failed",
    code: "upstream_failed",
  });
}

shellTerminalRouter.get("/:id/terminal/context", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const host = getHost(user.id, String(req.params.id));
  if (!host) {
    res.status(404).json({ error: "host not found", code: "not_found" });
    return;
  }
  res.json(getShellTerminalContext(user.id, host));
});

shellTerminalRouter.post("/:id/terminal/shell", requireUser, async (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const host = getHost(user.id, String(req.params.id));
  if (!host) {
    res.status(404).json({ error: "host not found", code: "not_found" });
    return;
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const session = await createOrAttachShellTerminal(user.id, host, {
      sessionId: typeof body.sessionId === "string" ? body.sessionId : null,
      cwd: typeof body.cwd === "string" ? body.cwd : null,
      workspaceId: typeof body.workspaceId === "string" ? body.workspaceId : null,
      cols: typeof body.cols === "number" ? body.cols : undefined,
      rows: typeof body.rows === "number" ? body.rows : undefined,
      fresh: body.fresh === true,
    });
    res.json({
      terminalId: session.id,
      cwd: session.cwd,
      shell: session.shell,
      running: Boolean(session.process),
    });
  } catch (error) {
    sendTerminalError(res, error);
  }
});

shellTerminalRouter.delete(
  "/:id/terminal/shell/:terminalId",
  requireUser,
  (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    const host = getHost(user.id, String(req.params.id));
    if (!host) {
      res.status(404).json({ error: "host not found", code: "not_found" });
      return;
    }
    const closed = closeShellTerminal(user.id, host.id, String(req.params.terminalId));
    if (!closed) {
      res.status(404).json({ error: "terminal session not found", code: "not_found" });
      return;
    }
    res.json({ ok: true });
  },
);

shellTerminalRouter.post(
  "/:id/terminal/register-workspace",
  requireUser,
  async (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    const host = getHost(user.id, String(req.params.id));
    if (!host) {
      res.status(404).json({ error: "host not found", code: "not_found" });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const cwd = typeof body.cwd === "string" ? body.cwd : "";
    try {
      const result = await registerAndVerifyTerminalWorkspace(user.id, host, cwd);
      res.status(201).json({
        workspace: {
          id: result.workspace.id,
          hostId: result.workspace.hostId,
          cwd: result.workspace.cwd,
        },
        verification: {
          id: result.verification.id,
          state: result.verification.state,
          hostRoot: result.verification.hostRoot,
          verifiedAt: result.verification.verifiedAt,
        },
        cwd: result.cwd,
      });
    } catch (error) {
      sendTerminalError(res, error);
    }
  },
);
