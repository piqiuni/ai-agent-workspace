import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "./auth.js";
import { getHost } from "./db.js";
import { connectionFor } from "./hub.js";
import { handoffCodexInput, InputWriteError } from "./codexInput.js";
import {
  HostDisabledError,
  disabledHostPayload,
  isHostDisabled,
} from "./hostDisabled.js";
import { WorkspaceScopeError } from "./hostPathScope.js";
import { redactAbsolutePaths } from "./probe.js";
import { TurnLeaseBusyError } from "./sessions/turnLease.js";
import { authorizedTerminalCwd } from "./codexTerminal/cwd.js";
import {
  closeCodexTerminals,
  createOrAttach,
  findSession,
  prepareTerminalLaunch,
  releaseTerminalSession,
} from "./codexTerminal/launch.js";
import { handleCodexTerminalUpgrade } from "./codexTerminal/socket.js";
import {
  logTerminalDiagnostic,
  type CodexTerminalErrorResponse,
  type TerminalLaunchOptions,
  type TerminalRequester,
} from "./codexTerminal/types.js";

export type {
  CodexTerminalErrorResponse,
  TerminalLaunchOptions,
  TerminalRequester,
};

export {
  authorizedTerminalCwd,
  prepareTerminalLaunch,
  createOrAttach as openCodexTerminal,
  handleCodexTerminalUpgrade,
  closeCodexTerminals,
};

export const codexTerminalRouter = express.Router();

/** The Gateway spawn directory is local process state, not a remote path. */
export function codexTerminalResponse(
  session: {
    id: string;
    process: unknown | null;
    cwd: string;
    target: { kind: "local" | "ssh" };
  },
): Record<string, unknown> {
  return {
    terminalId: session.id,
    running: Boolean(session.process),
    ...(session.target.kind === "ssh" ? {} : { cwd: session.cwd }),
  };
}

/**
 * Stable error codes and path-redacted messages leave the Gateway. Raw
 * exceptions are written only to the process diagnostic stream.
 */
export function codexTerminalErrorResponse(error: unknown): CodexTerminalErrorResponse {
  if (error instanceof HostDisabledError) {
    return { status: 409, body: disabledHostPayload() };
  }
  if (error instanceof WorkspaceScopeError) {
    return {
      status: error.status,
      body: { error: redactAbsolutePaths(error.message), code: error.code },
    };
  }
  if (error instanceof TurnLeaseBusyError) {
    return { status: error.status, body: { ...error.toHttpBody() } };
  }
  if (error instanceof InputWriteError) {
    return {
      status: 409,
      body: {
        error: redactAbsolutePaths(error.message),
        code: error.code,
        ...(error.operationId ? { operationId: error.operationId } : {}),
      },
    };
  }
  logTerminalDiagnostic("terminal launch failed", error);
  const message =
    error instanceof Error ? redactAbsolutePaths(error.message) : null;
  return {
    status: 502,
    body: {
      error: message || "Codex terminal launch failed",
      code: "terminal_launch_failed",
    },
  };
}

codexTerminalRouter.post(
  "/:id/sessions/:sid/terminal",
  requireUser,
  async (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    const host = getHost(user.id, String(req.params.id));
    if (!host) {
      res.status(404).json({ error: "host not found", code: "not_found" });
      return;
    }
    try {
      const session = await createOrAttach(host, user.id, String(req.params.sid));
      res.json(codexTerminalResponse(session));
    } catch (error) {
      const response = codexTerminalErrorResponse(error);
      res.status(response.status).json(response.body);
    }
  },
);

codexTerminalRouter.delete(
  "/:id/sessions/:sid/terminal",
  requireUser,
  async (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    const host = getHost(user.id, String(req.params.id));
    if (!host) {
      res.status(404).json({ error: "host not found", code: "not_found" });
      return;
    }
    const session = findSession(user.id, host.id, String(req.params.sid));
    if (!session) {
      res.status(404).json({ error: "terminal session not found", code: "not_found" });
      return;
    }
    try {
      // Closing a terminal is cleanup, not new host activity. A disabled Host
      // must still be able to release its PTY without reconnecting.
      if (!isHostDisabled(host.config)) {
        await handoffCodexInput(
          host,
          session.threadId,
          "pty",
          "structured",
          connectionFor(user.id, host),
        );
      }
      releaseTerminalSession(user.id, host.id, session);
      res.json({ ok: true });
    } catch (error) {
      const response = codexTerminalErrorResponse(error);
      res.status(response.status).json(response.body);
    }
  },
);
