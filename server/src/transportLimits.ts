import type { NextFunction, Request, Response } from "express";
import zlib from "node:zlib";
import { WebSocket } from "ws";

/** Raw compressed or multipart request bodies above this are rejected. */
export const MAX_BUFFERED_HTTP_BODY_BYTES = 32 * 1024 * 1024;
/** Decompressed payloads above this are treated as malformed, never buffered. */
export const MAX_GUNZIP_OUTPUT_BYTES = 32 * 1024 * 1024;
export const AGENT_HEARTBEAT_INTERVAL_MS = 15_000;

export type GunzipResult =
  | { ok: true; body: Buffer }
  | { ok: false; code: "too_large" | "invalid" };

/** Structured stderr only; payload bytes are never logged. */
export function logTransportDiagnostic(
  context: string,
  code: string,
  extra: Record<string, unknown> = {},
): void {
  try {
    process.stderr.write(`[transport] ${JSON.stringify({ context, code, ...extra })}\n`);
  } catch {
    /* diagnostics are best-effort */
  }
}

export function gunzipLimited(
  body: Buffer,
  maxOutputBytes = MAX_GUNZIP_OUTPUT_BYTES,
): GunzipResult {
  try {
    return {
      ok: true,
      body: zlib.gunzipSync(body, { maxOutputLength: maxOutputBytes }),
    };
  } catch (error) {
    const code =
      error && typeof error === "object"
        ? (error as { code?: unknown }).code
        : undefined;
    return { ok: false, code: code === "ERR_BUFFER_TOO_LARGE" ? "too_large" : "invalid" };
  }
}

export function decodeAgentGzFrame(data: string): GunzipResult {
  return gunzipLimited(Buffer.from(data, "base64"));
}

/**
 * Buffers gzip and multipart bodies for the route handlers that parse them.
 * Once the hard cap is crossed the request stops being consumed, the client
 * gets a 413, and the stream is destroyed after the response is flushed.
 */
export function createBufferedBodyMiddleware(
  maxBodyBytes = MAX_BUFFERED_HTTP_BODY_BYTES,
  maxGunzipBytes = MAX_GUNZIP_OUTPUT_BYTES,
): (req: Request, res: Response, next: NextFunction) => void {
  return (req: Request, res: Response, next: NextFunction): void => {
    const contentType = String(req.headers["content-type"] ?? "");
    const gzipped = /gzip/i.test(String(req.headers["content-encoding"] ?? ""));
    if (!gzipped && !/^multipart\/form-data/i.test(contentType)) {
      next();
      return;
    }

    const chunks: Buffer[] = [];
    let received = 0;
    let rejected = false;

    const reject = (): void => {
      if (rejected) return;
      rejected = true;
      chunks.length = 0;
      try {
        req.pause();
      } catch {
        /* request may already be closed */
      }
      const destroy = (): void => {
        try {
          req.destroy();
        } catch {
          /* already destroyed */
        }
      };
      res.once("finish", destroy);
      res.once("close", destroy);
      res.status(413).json({ error: "payload too large", code: "payload_too_large" });
    };

    req.on("data", (chunk: Buffer) => {
      if (rejected) return;
      received += chunk.length;
      if (received > maxBodyBytes) {
        reject();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (rejected) return;
      const body = Buffer.concat(chunks);
      if (gzipped) {
        const decoded = gunzipLimited(body, maxGunzipBytes);
        if (!decoded.ok) {
          logTransportDiagnostic("http_gzip", decoded.code, {
            compressedBytes: body.byteLength,
          });
          if (decoded.code === "too_large") {
            reject();
            return;
          }
          (req as Request & { body: unknown }).body = {};
        } else {
          try {
            (req as Request & { body: unknown }).body = JSON.parse(
              decoded.body.toString("utf8"),
            );
          } catch {
            (req as Request & { body: unknown }).body = {};
          }
        }
        // Keep body-parser from trying to read the consumed stream again.
        req.headers["content-type"] = "application/x-agent-gzip";
      } else {
        (req as Request & { body: Buffer }).body = body;
      }
      next();
    });
    req.on("error", () => {
      if (!rejected) next();
    });
  };
}

interface AgentSocketLike {
  readyState: number;
  send(data: string): void;
  on(event: "close" | "error", listener: () => void): void;
}

/**
 * Keeps a heartbeat on an agent WebSocket and stops it exactly once when the
 * socket closes, errors, or the send itself fails.
 */
export function bindAgentSocketLifecycle(
  ws: AgentSocketLike,
  onDrop: () => void,
  intervalMs = AGENT_HEARTBEAT_INTERVAL_MS,
): void {
  let timer: NodeJS.Timeout | null = null;
  let dropped = false;

  const stopHeartbeat = (): void => {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  };

  timer = setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) {
      stopHeartbeat();
      return;
    }
    try {
      ws.send(JSON.stringify({ t: "ping", at: Date.now() }));
    } catch {
      stopHeartbeat();
    }
  }, intervalMs);
  timer.unref();

  const drop = (): void => {
    stopHeartbeat();
    if (dropped) return;
    dropped = true;
    onDrop();
  };
  ws.on("close", drop);
  ws.on("error", drop);
}
