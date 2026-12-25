import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import { buildBoundedWsServerOptions } from "../wsCompression.js";
import { readSessionToken } from "../auth.js";
import { getHost } from "../db.js";
import { InputWriteError, withCodexInput } from "../codexInput.js";
import { isHostDisabled } from "../hostDisabled.js";
import { findSession } from "./launch.js";
import {
  MAX_INPUT_BYTES,
  MAX_PENDING_INPUT_BYTES,
  sendTerminalFrame,
} from "./types.js";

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
    sendTerminalFrame(ws, {
      type: "ready",
      terminalId: session.id,
      running: Boolean(session.process),
      ...(session.exited ?? {}),
    });
    if (session.output) sendTerminalFrame(ws, { type: "output", data: session.output });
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
        sendTerminalFrame(ws, {
          type: "input-error",
          id,
          error: "terminal input frame is invalid or too large",
        });
        return;
      }
      const bytes = Buffer.byteLength(data, "utf8");
      if (session.pendingInputBytes + bytes > MAX_PENDING_INPUT_BYTES) {
        sendTerminalFrame(ws, {
          type: "input-error",
          id,
          error: "terminal input backlog is full",
        });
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
        () => sendTerminalFrame(ws, { type: "input-ack", id }),
        (error) => sendTerminalFrame(ws, {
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
