import crypto from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import type { Duplex } from "node:stream";
import pty, { type IPty } from "node-pty";
import { WebSocket, WebSocketServer } from "ws";
import { buildBoundedWsServerOptions } from "./wsCompression.js";
import { readSessionToken } from "./auth.js";
import { getHost, type HostRow } from "./db.js";
import { ensureHostEnabled, isHostDisabled } from "./hostDisabled.js";
import { WorkspaceScopeError } from "./hostPathScope.js";
import {
  comparableShellPath,
  getShellTerminalContext,
  isSensitiveOrBroadPath,
  localHostSemantics,
  registerAndVerifyTerminalWorkspace,
  resolveShellTerminalCwd,
  ShellTerminalScopeError,
  type ShellScopeRecoveryInfo,
  type ShellTerminalContext,
} from "./terminalShellScope.js";

export {
  getShellTerminalContext,
  isSensitiveOrBroadPath,
  localHostSemantics,
  registerAndVerifyTerminalWorkspace,
  resolveShellTerminalCwd,
  ShellTerminalScopeError,
  type ShellScopeRecoveryInfo,
  type ShellTerminalContext,
};

const MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_INPUT_BYTES = 32 * 1024;

export interface ShellTerminalSession {
  id: string;
  key: string;
  userId: string;
  hostId: string;
  cwd: string;
  shell: string;
  process: IPty | null;
  output: string;
  socket: WebSocket | null;
  exited: { code: number; signal?: number } | null;
}

const sessionsByKey = new Map<string, ShellTerminalSession>();
const sessionsById = new Map<string, ShellTerminalSession>();

const terminalSocketServer = new WebSocketServer(
  buildBoundedWsServerOptions({
    noServer: true,
    maxPayload: MAX_INPUT_BYTES + 2048,
  }),
);

function sendFrame(socket: WebSocket | null, payload: Record<string, unknown>): void {
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  try {
    socket.send(JSON.stringify(payload));
  } catch {
    /* ignore closed socket races */
  }
}

function resolveLocalShellCommand(): { command: string; args: string[]; label: string } {
  if (process.platform === "win32") {
    const pathDirs = (process.env.PATH ?? process.env.Path ?? "").split(";").filter(Boolean);
    for (const dir of pathDirs) {
      const candidate = path.join(dir.trim(), "pwsh.exe");
      try {
        if (fs.statSync(candidate).isFile()) {
          return { command: candidate, args: ["-NoLogo"], label: "pwsh" };
        }
      } catch {
        /* continue searching */
      }
    }
    const systemRoot = process.env.SystemRoot || "C:\\Windows";
    const winPs = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    try {
      if (fs.statSync(winPs).isFile()) {
        return { command: winPs, args: ["-NoLogo"], label: "powershell" };
      }
    } catch {
      /* fallback to COMSPEC */
    }
    const comspec = process.env.COMSPEC || "cmd.exe";
    return { command: comspec, args: [], label: path.basename(comspec) };
  }

  const envShell = (process.env.SHELL || "").trim();
  if (envShell) {
    return { command: envShell, args: [], label: path.basename(envShell) };
  }
  return { command: "/bin/sh", args: [], label: "sh" };
}

function clampDimension(value: unknown, fallback: number): number {
  const num = Number(value);
  if (!Number.isInteger(num) || num < 2 || num > 300) return fallback;
  return num;
}

function destroySession(session: ShellTerminalSession, reason: string): void {
  sendFrame(session.socket, { type: "closing", reason });
  try {
    session.socket?.close(1000, reason);
  } catch {
    /* ignore */
  }
  session.socket = null;
  try {
    session.process?.kill();
  } catch {
    /* already exited */
  }
  session.process = null;
  if (sessionsByKey.get(session.key) === session) sessionsByKey.delete(session.key);
  sessionsById.delete(session.id);
}

function spawnShellPty(
  session: ShellTerminalSession,
  command: string,
  args: string[],
  cols: number,
  rows: number,
): void {
  const env: Record<string, string> = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";

  const child = pty.spawn(command, args, {
    name: "xterm-256color",
    cols,
    rows,
    cwd: session.cwd,
    env,
    ...(process.platform === "win32" ? { useConpty: true } : {}),
  });
  session.process = child;
  session.exited = null;
  child.onData((data) => {
    session.output = (session.output + data).slice(-MAX_OUTPUT_BYTES);
    sendFrame(session.socket, { type: "output", data });
  });
  child.onExit(({ exitCode, signal }) => {
    if (session.process === child) session.process = null;
    session.exited = { code: exitCode, ...(signal ? { signal } : {}) };
    sendFrame(session.socket, { type: "exit", ...session.exited });
  });
}

export async function createOrAttachShellTerminal(
  userId: string,
  host: HostRow,
  options: {
    sessionId?: string | null;
    cwd?: string | null;
    workspaceId?: string | null;
    cols?: number;
    rows?: number;
    fresh?: boolean;
  } = {},
): Promise<ShellTerminalSession> {
  ensureHostEnabled(host.config);
  if (host.config.kind !== "local") {
    throw new WorkspaceScopeError(
      "platform_unsupported",
      "interactive PTY shell is currently supported on local Hosts",
    );
  }
  const cwd = await resolveShellTerminalCwd(userId, host, {
    cwd: options.cwd,
    workspaceId: options.workspaceId,
  });
  const scopeTag = String(options.sessionId ?? "").trim() || "default";
  const key = `${userId}:${host.id}:${scopeTag}`;
  const existing = sessionsByKey.get(key);
  const semantics = localHostSemantics(host);
  if (
    existing
    && !options.fresh
    && existing.process
    && comparableShellPath(existing.cwd, semantics) === comparableShellPath(cwd, semantics)
  ) {
    return existing;
  }
  if (existing) {
    destroySession(existing, "starting new terminal session");
  }

  const shellInfo = resolveLocalShellCommand();
  const cols = clampDimension(options.cols, 100);
  const rows = clampDimension(options.rows, 28);
  const session: ShellTerminalSession = {
    id: crypto.randomUUID(),
    key,
    userId,
    hostId: host.id,
    cwd,
    shell: shellInfo.label,
    process: null,
    output: "",
    socket: null,
    exited: null,
  };
  spawnShellPty(session, shellInfo.command, shellInfo.args, cols, rows);
  sessionsByKey.set(key, session);
  sessionsById.set(session.id, session);
  return session;
}

export function closeShellTerminal(
  userId: string,
  hostId: string,
  terminalId: string,
): boolean {
  const session = sessionsById.get(terminalId);
  if (!session || session.userId !== userId || session.hostId !== hostId) return false;
  destroySession(session, "terminal closed");
  return true;
}

export function closeShellTerminals(): void {
  for (const session of [...sessionsById.values()]) {
    destroySession(session, "Gateway shutting down");
  }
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

function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  socket.write(
    `HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n` +
      `Content-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`,
  );
  socket.destroy();
}

export function handleShellTerminalUpgrade(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): boolean {
  const url = new URL(request.url ?? "/", "http://localhost");
  const match = url.pathname.match(/^\/api\/hosts\/([^/]+)\/terminal\/shell\/socket$/);
  if (!match) return false;

  const origin = String(request.headers.origin ?? "");
  if (origin) {
    let allowed = false;
    try {
      const parsed = new URL(origin);
      allowed =
        parsed.host.toLowerCase() === String(request.headers.host ?? "").toLowerCase()
        || (parsed.protocol === "tauri:" && parsed.host === "localhost");
    } catch {
      allowed = false;
    }
    if (!allowed) {
      rejectUpgrade(socket, 403, "forbidden origin");
      return true;
    }
  }

  let hostId: string;
  try {
    hostId = decodeURIComponent(match[1]!);
  } catch {
    rejectUpgrade(socket, 400, "invalid terminal path");
    return true;
  }

  const payload = readSessionToken(cookieValue(request.headers.cookie, "ch_session"));
  const host = payload ? getHost(payload.uid, hostId) : null;
  if (host && isHostDisabled(host.config)) {
    rejectUpgrade(socket, 409, "host is disabled");
    return true;
  }
  const terminalId = url.searchParams.get("terminalId") ?? "";
  const session = payload && host ? sessionsById.get(terminalId) ?? null : null;
  if (!session || session.userId !== payload?.uid || session.hostId !== host?.id) {
    rejectUpgrade(socket, payload ? 404 : 401, payload ? "terminal not found" : "unauthenticated");
    return true;
  }

  terminalSocketServer.handleUpgrade(request, socket, head, (ws) => {
    session.socket?.close(4001, "terminal attached from another client");
    session.socket = ws;
    sendFrame(ws, {
      type: "ready",
      terminalId: session.id,
      cwd: session.cwd,
      shell: session.shell,
      running: Boolean(session.process),
      ...(session.exited ?? {}),
    });
    if (session.output) {
      sendFrame(ws, { type: "output", data: session.output });
    }

    ws.on("message", (raw) => {
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(String(raw)) as Record<string, unknown>;
      } catch {
        ws.close(1003, "invalid terminal frame");
        return;
      }
      if (message.type === "resize") {
        const cols = clampDimension(message.cols, 0);
        const rows = clampDimension(message.rows, 0);
        if (cols > 0 && rows > 0) {
          try {
            session.process?.resize(cols, rows);
          } catch {
            /* ignore resize on exiting PTY */
          }
        }
        return;
      }
      if (message.type === "clear") {
        session.output = "";
        return;
      }
      if (message.type !== "input") return;
      const data = typeof message.data === "string" ? message.data : "";
      if (!data || Buffer.byteLength(data, "utf8") > MAX_INPUT_BYTES) return;
      try {
        session.process?.write(data);
      } catch {
        /* ignore write on exiting PTY */
      }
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
