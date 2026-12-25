import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import express, { type Request, type Response } from "express";
import { WebSocketServer } from "ws";
import { buildBoundedWsServerOptions } from "../../wsCompression.js";
import { readSessionToken, requireUser, type AuthenticatedRequest } from "../../auth.js";
import { getHost } from "../../db.js";
import {
  HostDisabledError,
  disabledHostPayload,
  isHostDisabled,
} from "../../hostDisabled.js";
import { WorkspaceScopeError } from "../../hostPathScope.js";
import { writeClaudeTerminalInput } from "./env.js";
import { send } from "./launch.js";
import { cleanupRemote } from "./remoteCleanup.js";
import { createOrAttach, deleteSession, findSession } from "./sessions.js";
import {
  CLAUDE_SESSION_PREFIX,
  ClaudeTerminalError,
  MAX_INPUT_BYTES,
} from "./types.js";

function responseForError(res: Response, error: unknown): void {
  if (error instanceof HostDisabledError) {
    res.status(409).json(disabledHostPayload());
    return;
  }
  if (error instanceof WorkspaceScopeError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  if (error instanceof ClaudeTerminalError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  res.status(502).json({
    error: error instanceof Error ? error.message : "could not start Claude terminal",
    code: "upstream_failed",
  });
}

export const claudeTerminalRouter = express.Router();

claudeTerminalRouter.post(
  "/:id/sessions/:sid/terminal",
  requireUser,
  async (req: Request, res: Response, next) => {
    const sessionId = String(req.params.sid);
    if (!sessionId.startsWith(CLAUDE_SESSION_PREFIX)) {
      next();
      return;
    }
    const user = (req as AuthenticatedRequest).user!;
    const host = getHost(user.id, String(req.params.id));
    if (!host) {
      res.status(404).json({ error: "host not found", code: "not_found" });
      return;
    }
    try {
      const session = await createOrAttach(host, user.id, sessionId);
      res.json({ terminalId: session.id, cwd: session.cwd, running: Boolean(session.process) });
    } catch (error) {
      responseForError(res, error);
    }
  },
);

claudeTerminalRouter.delete(
  "/:id/sessions/:sid/terminal",
  requireUser,
  async (req: Request, res: Response, next) => {
    const sessionId = String(req.params.sid);
    if (!sessionId.startsWith(CLAUDE_SESSION_PREFIX)) {
      next();
      return;
    }
    const user = (req as AuthenticatedRequest).user!;
    const host = getHost(user.id, String(req.params.id));
    if (!host) {
      res.status(404).json({ error: "host not found", code: "not_found" });
      return;
    }
    const session = findSession(user.id, host.id, sessionId);
    if (!session) {
      res.status(404).json({ error: "terminal session not found", code: "not_found" });
      return;
    }
    send(session.socket, { type: "closing", reason: "Claude terminal closed" });
    session.socket?.close(1000, "Claude terminal closed");
    session.process?.kill();
    const cleanup = await cleanupRemote(session, { waitMs: 3_000 });
    if (
      cleanup.status !== "not_remote" &&
      cleanup.status !== "cleaned" &&
      cleanup.status !== "process_not_found"
    ) {
      // Fail closed: the Gateway killed its ssh client, but that is not proof
      // that the remote Claude process stopped. Keep the session addressable so
      // a retry can confirm cleanup instead of reporting a silent success.
      res.status(409).json({
        error: "remote Claude process was not confirmed stopped",
        code: "cleanup_unverified",
        cleanup,
      });
      return;
    }
    deleteSession(user.id, host.id, sessionId);
    res.json({ ok: true, cleanup: cleanup.status });
  },
);

function cookieValue(header: string | undefined, name: string): string {
  for (const part of String(header ?? "").split(";")) {
    const separator = part.indexOf("=");
    if (separator >= 0 && part.slice(0, separator).trim() === name) {
      return part.slice(separator + 1).trim();
    }
  }
  return "";
}

function reject(socket: Duplex, status: number, message: string): void {
  socket.write(
    `HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n` +
      `Content-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`,
  );
  socket.destroy();
}

const terminalSocketServer = new WebSocketServer(
  buildBoundedWsServerOptions({
    noServer: true,
    maxPayload: MAX_INPUT_BYTES + 2048,
  }),
);

export function handleClaudeTerminalUpgrade(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): boolean {
  const url = new URL(request.url ?? "/", "http://localhost");
  const match = url.pathname.match(/^\/api\/hosts\/([^/]+)\/sessions\/([^/]+)\/terminal\/socket$/);
  if (!match) return false;
  let sessionId: string;
  let hostId: string;
  try {
    sessionId = decodeURIComponent(match[2]!);
    hostId = decodeURIComponent(match[1]!);
  } catch {
    reject(socket, 400, "invalid terminal path");
    return true;
  }
  if (!sessionId.startsWith(CLAUDE_SESSION_PREFIX)) return false;

  const origin = String(request.headers.origin ?? "");
  if (origin) {
    let allowed = false;
    try {
      const parsed = new URL(origin);
      allowed = parsed.host.toLowerCase() === String(request.headers.host ?? "").toLowerCase()
        || (parsed.protocol === "tauri:" && parsed.host === "localhost");
    } catch {
      allowed = false;
    }
    if (!allowed) {
      reject(socket, 403, "forbidden origin");
      return true;
    }
  }

  const payload = readSessionToken(cookieValue(request.headers.cookie, "ch_session"));
  const host = payload ? getHost(payload.uid, hostId) : null;
  const terminalId = url.searchParams.get("terminalId") ?? "";
  if (host && isHostDisabled(host.config)) {
    reject(socket, 409, "host is disabled");
    return true;
  }
  const session = payload && host ? findSession(payload.uid, host.id, sessionId, terminalId) : null;
  if (!session) {
    reject(socket, payload ? 404 : 401, payload ? "terminal not found" : "unauthenticated");
    return true;
  }

  terminalSocketServer.handleUpgrade(request, socket, head, (ws) => {
    session.socket?.close(4001, "terminal attached from another client");
    session.socket = ws;
    send(ws, {
      type: "ready",
      terminalId: session.id,
      running: Boolean(session.process),
      ...(session.exited ?? {}),
    });
    if (session.output) send(ws, { type: "output", data: session.output });
    ws.on("message", (raw) => {
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(String(raw)) as Record<string, unknown>;
      } catch {
        ws.close(1003, "invalid terminal frame");
        return;
      }
      if (message.type === "resize") {
        const cols = Number(message.cols);
        const rows = Number(message.rows);
        if (
          Number.isInteger(cols) && cols >= 2 && cols <= 300 &&
          Number.isInteger(rows) && rows >= 2 && rows <= 300
        ) {
          session.process?.resize(cols, rows);
        }
        return;
      }
      const receipt = writeClaudeTerminalInput(session, message);
      if (receipt) send(ws, receipt);
    });
    ws.on("close", () => {
      if (session.socket === ws) session.socket = null;
    });
    ws.on("error", () => {
      if (session.socket === ws) session.socket = null;
    });
  });
  return true;
}
