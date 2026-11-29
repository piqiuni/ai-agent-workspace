import crypto from "node:crypto";
import pty, { type IPty } from "node-pty";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import express, { type Request, type Response } from "express";
import { readSessionToken, requireUser, type AuthenticatedRequest } from "./auth.js";
import { getHost, type HostRow } from "./db.js";
import { connectionFor } from "./hub.js";
import {
  codexInputStatus,
  handoffCodexInput,
  InputWriteError,
  revalidateCodexInputOwner,
  withCodexInput,
} from "./codexInput.js";
import {
  HostDisabledError,
  disabledHostPayload,
  ensureHostEnabled,
  isHostDisabled,
} from "./hostDisabled.js";
import { verifiedWorkspaceScopeForRoot, WorkspaceScopeError } from "./hostPathScope.js";
import { verifyScopedHostRealPath } from "./hostPathRealPath.js";

const MAX_INPUT_BYTES = 16 * 1024;
const MAX_PENDING_INPUT_BYTES = 256 * 1024;
const MAX_OUTPUT_BYTES = 512 * 1024;
const sessions = new Map<string, TerminalSession>();
const starting = new Map<string, Promise<TerminalSession>>();

interface TerminalSession {
  id: string;
  userId: string;
  host: HostRow;
  threadId: string;
  cwd: string;
  target: { url: string; token: string; binary: string; codexHome?: string };
  process: IPty | null;
  output: string;
  socket: WebSocket | null;
  exited: { code: number; signal?: number } | null;
  inputTail: Promise<void>;
  pendingInputBytes: number;
}

interface TerminalTarget {
  url: string;
  token: string;
  binary: string;
  codexHome?: string;
}

/** The subset of HostConnection the terminal preparation needs. */
export interface TerminalRequester {
  managedCodexTerminalTarget(): Promise<TerminalTarget>;
  request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T>;
}

/**
 * A Provider-reported cwd is a lookup key, never a grant. The native terminal
 * may only start inside a Workspace whose PathMapping is still verified on this
 * Host; the canonical real path becomes the PTY working directory.
 */
export async function authorizedTerminalCwd(
  userId: string,
  host: HostRow,
  providerCwd: string,
): Promise<string> {
  try {
    const scope = verifiedWorkspaceScopeForRoot(userId, host, providerCwd);
    return await verifyScopedHostRealPath(host.config, scope, scope.root);
  } catch (error) {
    if (error instanceof WorkspaceScopeError) {
      throw new WorkspaceScopeError(
        error.code,
        `native terminal requires a verified workspace root: ${error.message}`,
      );
    }
    throw error;
  }
}

/**
 * Everything that must succeed before a PTY exists. Kept separate from the
 * spawn path so tests can prove a rejection never reaches `pty.spawn`.
 */
export async function prepareTerminalLaunch(
  host: HostRow,
  userId: string,
  threadId: string,
  connection: TerminalRequester,
): Promise<{ cwd: string; target: TerminalTarget }> {
  const target = await connection.managedCodexTerminalTarget();
  let turns: { data?: unknown };
  try {
    turns = await connection.request<{ data?: unknown }>(
      "thread/turns/list",
      { threadId, limit: 1, sortDirection: "desc", itemsView: "summary" },
      20_000,
    );
  } catch (error) {
    if (
      error instanceof Error &&
      /no rollout found for thread id|not materialized yet; thread\/turns\/list is unavailable before first user message/i
        .test(error.message)
    ) {
      throw new InputWriteError(
        "conflict",
        "Send the first message in chat before opening the native Codex terminal",
      );
    }
    throw error;
  }
  if (!Array.isArray(turns.data) || turns.data.length === 0) {
    throw new InputWriteError(
      "conflict",
      "Send the first message in chat before opening the native Codex terminal",
    );
  }
  const result = await connection.request<{ thread?: { cwd?: unknown } }>(
    "thread/read",
    { threadId },
    20_000,
  );
  const providerCwd = typeof result.thread?.cwd === "string" ? result.thread.cwd : "";
  const cwd = await authorizedTerminalCwd(userId, host, providerCwd);
  return { cwd, target };
}

function sessionKey(userId: string, hostId: string, threadId: string): string {
  return JSON.stringify([userId, hostId, threadId]);
}

function send(socket: WebSocket | null, message: Record<string, unknown>): void {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function appendOutput(session: TerminalSession, data: string): void {
  session.output = (session.output + data).slice(-MAX_OUTPUT_BYTES);
  send(session.socket, { type: "output", data });
}

function launch(session: TerminalSession): void {
  const env: Record<string, string> = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
  env.TERM = "xterm-256color";
  env.CODEX_PTY_REMOTE_TOKEN = session.target.token;
  if (session.target.codexHome) env.CODEX_HOME = session.target.codexHome;
  else delete env.CODEX_HOME;
  const child = pty.spawn(
    session.target.binary,
    [
      "resume",
      "--remote",
      session.target.url,
      "--remote-auth-token-env",
      "CODEX_PTY_REMOTE_TOKEN",
      session.threadId,
    ],
    {
      name: "xterm-256color",
      cols: 100,
      rows: 30,
      cwd: session.cwd,
      env,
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

async function createOrAttach(host: HostRow, userId: string, threadId: string): Promise<TerminalSession> {
  ensureHostEnabled(host.config);
  // Refuse other Host kinds before a connection or PTY attempt; a WS/Agent
  // Host cannot prove Host-side paths.
  if (host.config.kind !== "local") {
    throw new Error("Native Codex terminal is currently available only on the Gateway host");
  }
  const key = sessionKey(userId, host.id, threadId);
  const current = sessions.get(key);
  if (current) {
    if (!current.process) {
      const owner = codexInputStatus(host, threadId);
      if (!owner.managed || owner.channel !== "pty") {
        throw new InputWriteError("conflict", "Native terminal no longer owns this Codex session");
      }
      if (owner.state === "outcome_unknown") {
        throw new InputWriteError(
          "operation_outcome_unknown",
          "Session input outcome is unknown; terminal recovery is blocked",
          owner.operationId,
        );
      }
      const connection = connectionFor(userId, host);
      await revalidateCodexInputOwner(host, threadId, "pty", connection);
      // The Workspace may have been deleted or its mapping revoked while the
      // PTY was down; relaunch only under a currently verified root.
      current.cwd = await authorizedTerminalCwd(userId, host, current.cwd);
      launch(current);
    }
    return current;
  }
  const pending = starting.get(key);
  if (pending) return pending;

  const operation = (async () => {
    const owner = codexInputStatus(host, threadId);
    if (!owner.managed) {
      throw new InputWriteError("conflict", "Native terminal requires a Gateway-managed Codex session");
    }
    if (owner.state === "outcome_unknown") {
      throw new InputWriteError(
        "operation_outcome_unknown",
        "Session input outcome is unknown; terminal input is blocked",
        owner.operationId,
      );
    }
    if (owner.state !== "ready") {
      throw new InputWriteError("conflict", "Session input control is busy");
    }

    const connection = connectionFor(userId, host);
    const { cwd, target } = await prepareTerminalLaunch(host, userId, threadId, connection);

    let handedOff = false;
    if (owner.channel === "structured") {
      await handoffCodexInput(host, threadId, "structured", "pty", connection);
      handedOff = true;
    } else if (owner.channel !== "pty") {
      throw new InputWriteError("conflict", "Session input is owned by another channel");
    }

    const session: TerminalSession = {
      id: crypto.randomUUID(),
      userId,
      host,
      threadId,
      cwd,
      target,
      process: null,
      output: "",
      socket: null,
      exited: null,
      inputTail: Promise.resolve(),
      pendingInputBytes: 0,
    };
    try {
      launch(session);
      sessions.set(key, session);
      return session;
    } catch (error) {
      if (handedOff) {
        try {
          await handoffCodexInput(host, threadId, "pty", "structured", connection);
        } catch {
          /* preserve the PTY owner if safe recovery cannot be proven */
        }
      }
      throw error;
    }
  })();
  starting.set(key, operation);
  try {
    return await operation;
  } finally {
    if (starting.get(key) === operation) starting.delete(key);
  }
}

/** Exported so tests can prove the Host guard runs before any connection. */
export { createOrAttach as openCodexTerminal };

function findSession(
  userId: string,
  hostId: string,
  threadId: string,
  terminalId?: string,
): TerminalSession | null {
  const session = sessions.get(sessionKey(userId, hostId, threadId));
  return session && (!terminalId || session.id === terminalId) ? session : null;
}

export const codexTerminalRouter = express.Router();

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
      res.json({ terminalId: session.id, cwd: session.cwd, running: Boolean(session.process) });
    } catch (error) {
      if (error instanceof HostDisabledError) {
        res.status(409).json(disabledHostPayload());
        return;
      }
      if (error instanceof WorkspaceScopeError) {
        res.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
      const status = error instanceof InputWriteError ? 409 : 502;
      res.status(status).json({
        error: (error as Error).message,
        ...(error instanceof InputWriteError
          ? { code: error.code, operationId: error.operationId }
          : {}),
      });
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
      send(session.socket, { type: "closing", reason: "input control returned to chat" });
      session.socket?.close(1000, "input control returned to chat");
      session.process?.kill();
      sessions.delete(sessionKey(user.id, host.id, session.threadId));
      res.json({ ok: true });
    } catch (error) {
      const status = error instanceof InputWriteError ? 409 : 502;
      res.status(status).json({
        error: (error as Error).message,
        ...(error instanceof InputWriteError
          ? { code: error.code, operationId: error.operationId }
          : {}),
      });
    }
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

const terminalSocketServer = new WebSocketServer({ noServer: true, maxPayload: MAX_INPUT_BYTES + 2048 });

export function handleCodexTerminalUpgrade(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): boolean {
  const url = new URL(request.url ?? "/", "http://localhost");
  const match = url.pathname.match(/^\/api\/hosts\/([^/]+)\/sessions\/([^/]+)\/terminal\/socket$/);
  if (!match) return false;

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
  const user = payload ? getHost(payload.uid, decodeURIComponent(match[1]!)) : null;
  const threadId = decodeURIComponent(match[2]!);
  const terminalId = url.searchParams.get("terminalId") ?? "";
  if (user && isHostDisabled(user.config)) {
    reject(socket, 409, "host is disabled");
    return true;
  }
  const session = user ? findSession(payload!.uid, user.id, threadId, terminalId) : null;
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
          Number.isInteger(cols) && cols >= 2 && cols <= 300
          && Number.isInteger(rows) && rows >= 2 && rows <= 300
        ) {
          session.process?.resize(cols, rows);
        }
        return;
      }
      if (message.type !== "input") return;
      const id = String(message.id ?? "");
      const data = String(message.data ?? "");
      if (!id || id.length > 100 || Buffer.byteLength(data, "utf8") > MAX_INPUT_BYTES) {
        send(ws, { type: "input-error", id, error: "terminal input frame is invalid or too large" });
        return;
      }
      const bytes = Buffer.byteLength(data, "utf8");
      if (session.pendingInputBytes + bytes > MAX_PENDING_INPUT_BYTES) {
        send(ws, { type: "input-error", id, error: "terminal input backlog is full" });
        return;
      }
      session.pendingInputBytes += bytes;
      const operation = session.inputTail.then(() =>
        withCodexInput(session.host, session.threadId, "pty", (dispatch) =>
          dispatch(async () => {
            if (!session.process) throw new Error("Codex terminal process is not running");
            session.process.write(data);
            return true;
          }),
        ),
      );
      session.inputTail = operation.then(() => undefined, () => undefined);
      void operation.then(
        () => send(ws, { type: "input-ack", id }),
        (error) => send(ws, {
          type: "input-error",
          id,
          error: (error as Error).message,
          ...(error instanceof InputWriteError
            ? { code: error.code, operationId: error.operationId }
            : {}),
        }),
      ).finally(() => {
        session.pendingInputBytes = Math.max(0, session.pendingInputBytes - bytes);
      });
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

export function closeCodexTerminals(): void {
  for (const session of sessions.values()) {
    session.socket?.close(1001, "Gateway shutting down");
    session.process?.kill();
  }
  sessions.clear();
}
