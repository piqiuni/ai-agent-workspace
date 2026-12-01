import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import type { Duplex } from "node:stream";
import express, { type Request, type Response } from "express";
import pty, { type IPty } from "node-pty";
import { WebSocket, WebSocketServer } from "ws";
import { readSessionToken, requireUser, type AuthenticatedRequest } from "./auth.js";
import {
  ClaudeTranscriptError,
  isClaudeNativeId,
  readClaudeTranscript,
} from "./claude.js";
import { authorizedTerminalCwd } from "./codexTerminal.js";
import { getHost, type HostRow } from "./db.js";
import { env } from "./env.js";
import {
  HostDisabledError,
  disabledHostPayload,
  ensureHostEnabled,
  isHostDisabled,
} from "./hostDisabled.js";
import { WorkspaceScopeError } from "./hostPathScope.js";

const MAX_INPUT_BYTES = 16 * 1024;
const MAX_PENDING_INPUT_BYTES = 256 * 1024;
const MAX_OUTPUT_BYTES = 512 * 1024;
const CLAUDE_SESSION_PREFIX = "claude:";
const sessions = new Map<string, ClaudeTerminalSession>();
const starting = new Map<string, Promise<ClaudeTerminalSession>>();

export class ClaudeTerminalError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "ClaudeTerminalError";
    this.status = status;
    this.code = code;
  }
}

interface ClaudeTerminalSession {
  id: string;
  userId: string;
  host: HostRow;
  sessionId: string;
  nativeId: string;
  cwd: string;
  binary: string;
  configDir: string;
  process: IPty | null;
  output: string;
  socket: WebSocket | null;
  exited: { code: number; signal?: number } | null;
  pendingInputBytes: number;
}

export interface ClaudeTerminalInputReceipt {
  type: "input-ack" | "input-error";
  id: string;
  error?: string;
}

/**
 * Apply one WebSocket frame to the Claude PTY. Returns `null` for frames that
 * are not terminal input so the caller keeps ownership of resize/unknown
 * frames. A successful receipt means the bytes were handed to `IPty.write`,
 * never that Claude parsed them or completed a turn.
 */
export function writeClaudeTerminalInput(
  target: { process: Pick<IPty, "write"> | null; pendingInputBytes: number },
  message: Record<string, unknown>,
): ClaudeTerminalInputReceipt | null {
  if (message.type !== "input") return null;
  const id = String(message.id ?? "");
  const data = String(message.data ?? "");
  if (!id || id.length > 100 || Buffer.byteLength(data, "utf8") > MAX_INPUT_BYTES) {
    return { type: "input-error", id, error: "terminal input frame is invalid or too large" };
  }
  const bytes = Buffer.byteLength(data, "utf8");
  if (target.pendingInputBytes + bytes > MAX_PENDING_INPUT_BYTES) {
    return { type: "input-error", id, error: "terminal input backlog is full" };
  }
  target.pendingInputBytes += bytes;
  try {
    if (!target.process) throw new Error("Claude terminal process is not running");
    target.process.write(data);
    return { type: "input-ack", id };
  } catch (error) {
    return {
      type: "input-error",
      id,
      error: error instanceof Error ? error.message : "Claude terminal input failed",
    };
  } finally {
    target.pendingInputBytes = Math.max(0, target.pendingInputBytes - bytes);
  }
}

export interface ClaudeTerminalLaunch {
  nativeId: string;
  cwd: string;
  binary: string;
  configDir: string;
}

function sessionKey(userId: string, hostId: string, sessionId: string): string {
  return JSON.stringify([userId, hostId, sessionId]);
}

function claudeConfigDir(home: string): string {
  const expanded = home === "~" || home.startsWith("~/")
    ? path.join(os.homedir(), home === "~" ? "" : home.slice(2))
    : home;
  return path.basename(expanded).toLowerCase() === "projects"
    ? path.dirname(expanded)
    : expanded;
}

/**
 * Every precondition for a Claude PTY, kept separate from the spawn so tests
 * can prove an invalid identity, cwd, or binary never reaches `pty.spawn`.
 */
export async function prepareClaudeTerminalLaunch(
  host: HostRow,
  userId: string,
  sessionId: string,
): Promise<ClaudeTerminalLaunch> {
  ensureHostEnabled(host.config);
  if (host.config.kind !== "local") {
    throw new ClaudeTerminalError(
      "Claude Code terminal is currently available only on the Gateway host",
      409,
      "conflict",
    );
  }
  if (!sessionId.startsWith(CLAUDE_SESSION_PREFIX)) {
    throw new ClaudeTerminalError("session is not a Claude Code session", 400, "validation_failed");
  }
  const nativeId = sessionId.slice(CLAUDE_SESSION_PREFIX.length);
  if (!isClaudeNativeId(nativeId)) {
    throw new ClaudeTerminalError("Claude Code session ID is invalid", 400, "validation_failed");
  }

  let transcript;
  try {
    transcript = await readClaudeTranscript(host.config, nativeId, { turns: 1 });
  } catch (error) {
    if (error instanceof ClaudeTranscriptError) {
      throw new ClaudeTerminalError(error.message, error.status, error.code);
    }
    throw new ClaudeTerminalError(
      "could not read Claude Code session metadata",
      502,
      "upstream_failed",
    );
  }

  const providerCwd = transcript.session.cwd;
  if (!providerCwd) {
    throw new ClaudeTerminalError(
      "Claude Code session has no workspace directory",
      409,
      "path_unverified",
    );
  }
  let cwd: string;
  try {
    cwd = await authorizedTerminalCwd(userId, host, providerCwd);
  } catch (error) {
    if (error instanceof WorkspaceScopeError) {
      throw new ClaudeTerminalError(error.message, error.status, error.code);
    }
    throw error;
  }

  const binary = String(host.config.claudeBin || env.claudeBin || "").trim();
  if (!binary) {
    throw new ClaudeTerminalError(
      "claudeBin is not configured for this Host",
      409,
      "conflict",
    );
  }

  return {
    nativeId,
    cwd,
    binary,
    configDir: claudeConfigDir(host.config.claudeHome || "~/.claude"),
  };
}

function send(socket: WebSocket | null, message: object): void {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function appendOutput(session: ClaudeTerminalSession, data: string): void {
  session.output = (session.output + data).slice(-MAX_OUTPUT_BYTES);
  send(session.socket, { type: "output", data });
}

export function claudeChildEnvironment(
  source: NodeJS.ProcessEnv = process.env,
  configDir = "",
): Record<string, string> {
  const blocked = /(?:PASSWORD|SECRET|TOKEN|API[_-]?KEY|PRIVATE[_-]?KEY|AUTH)/i;
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value !== "string" || blocked.test(key) || key.startsWith("CODEX_HUB_")) continue;
    childEnv[key] = value;
  }
  childEnv.TERM = "xterm-256color";
  if (configDir) childEnv.CLAUDE_CONFIG_DIR = configDir;
  return childEnv;
}

function launch(session: ClaudeTerminalSession): void {
  const childEnv = claudeChildEnvironment(process.env, session.configDir);

  const child = pty.spawn(
    session.binary,
    ["--resume", session.nativeId],
    {
      name: "xterm-256color",
      cols: 100,
      rows: 30,
      cwd: session.cwd,
      env: childEnv,
      ...(process.platform === "win32" ? { useConpty: true } : {}),
    },
  );
  session.process = child;
  session.exited = null;
  child.onData((data) => appendOutput(session, data));
  child.onExit(({ exitCode, signal }) => {
    session.process = null;
    session.exited = { code: exitCode, ...(signal ? { signal } : {}) };
    send(session.socket, { type: "exit", ...session.exited });
  });
}

/**
 * One Gateway-owned Claude PTY per Host/session. Claude has no structured
 * transport or Codex input owner; ownership here is limited to Gateway
 * terminals and never claims that the user's native Claude process is absent.
 */
async function createOrAttach(
  host: HostRow,
  userId: string,
  sessionId: string,
): Promise<ClaudeTerminalSession> {
  ensureHostEnabled(host.config);
  const key = sessionKey(userId, host.id, sessionId);
  const current = sessions.get(key);
  if (current) {
    if (!current.process) {
      const prepared = await prepareClaudeTerminalLaunch(host, userId, sessionId);
      current.cwd = prepared.cwd;
      current.binary = prepared.binary;
      current.configDir = prepared.configDir;
      launch(current);
    }
    return current;
  }
  const pending = starting.get(key);
  if (pending) return pending;

  const operation = (async () => {
    const prepared = await prepareClaudeTerminalLaunch(host, userId, sessionId);
    const session: ClaudeTerminalSession = {
      id: crypto.randomUUID(),
      userId,
      host,
      sessionId,
      nativeId: prepared.nativeId,
      cwd: prepared.cwd,
      binary: prepared.binary,
      configDir: prepared.configDir,
      process: null,
      output: "",
      socket: null,
      exited: null,
      pendingInputBytes: 0,
    };
    launch(session);
    sessions.set(key, session);
    return session;
  })();
  starting.set(key, operation);
  try {
    return await operation;
  } finally {
    if (starting.get(key) === operation) starting.delete(key);
  }
}

export { createOrAttach as openClaudeTerminal };

function findSession(
  userId: string,
  hostId: string,
  sessionId: string,
  terminalId?: string,
): ClaudeTerminalSession | null {
  const session = sessions.get(sessionKey(userId, hostId, sessionId));
  return session && (!terminalId || session.id === terminalId) ? session : null;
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
    sessions.delete(sessionKey(user.id, host.id, sessionId));
    res.json({ ok: true });
  },
);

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

const terminalSocketServer = new WebSocketServer({
  noServer: true,
  maxPayload: MAX_INPUT_BYTES + 2048,
});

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

export function closeClaudeTerminals(): void {
  for (const session of sessions.values()) {
    session.socket?.close(1001, "Gateway shutting down");
    session.process?.kill();
  }
  sessions.clear();
}
