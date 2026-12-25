#!/usr/bin/env node
// Optional stdio-to-HTTP bridge for local MCP clients connecting to Sovrel.
// Reads newline-delimited JSON-RPC 2.0 frames from stdin and forwards them to
// /api/mcp/external with Authorization: Bearer <SOVREL_MCP_TOKEN>.
//
// Environment variables:
//   SOVREL_MCP_URL                 Target endpoint (default http://127.0.0.1:8060/api/mcp/external)
//   SOVREL_MCP_TOKEN               Required scoped external MCP token (svm_...)
//   SOVREL_MCP_ALLOW_INSECURE_HTTP Set to 1 only to permit plain http:// to a non-loopback host
//   SOVREL_MCP_TIMEOUT_MS          Per-request timeout in ms (default 30000, range 1000..120000)

import http from "node:http";
import https from "node:https";
import readline from "node:readline";

const DEFAULT_URL = "http://127.0.0.1:8060/api/mcp/external";
const MAX_LINE_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = 512 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

function writeStderr(message) {
  process.stderr.write(`[sovrel-mcp-stdio] ${message}\n`);
}

function isLoopbackHost(hostname) {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]";
}

function parseEndpoint(rawUrl, allowInsecureHttp) {
  let parsed;
  try {
    parsed = new URL(rawUrl || DEFAULT_URL);
  } catch {
    throw new Error("SOVREL_MCP_URL must be a valid HTTP(S) URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("SOVREL_MCP_URL must use https:// or http://");
  }
  if (parsed.username || parsed.password) {
    throw new Error("SOVREL_MCP_URL must not embed credentials");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("SOVREL_MCP_URL must not contain query parameters or fragments");
  }
  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname) && !allowInsecureHttp) {
    throw new Error(
      "Refusing plaintext HTTP to a non-loopback host; use HTTPS or set SOVREL_MCP_ALLOW_INSECURE_HTTP=1",
    );
  }
  return parsed;
}

function parseTimeoutMs(raw) {
  if (!raw) return DEFAULT_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 1_000 || value > 120_000) {
    return DEFAULT_TIMEOUT_MS;
  }
  return Math.trunc(value);
}

function writeJsonRpc(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function emitBridgeError(id, code, message) {
  writeJsonRpc({
    jsonrpc: "2.0",
    id: id === undefined ? null : id,
    error: { code, message },
  });
}

function postJsonRpc(endpoint, token, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(body, "utf8");
    const transport = endpoint.protocol === "https:" ? https : http;
    const req = transport.request(
      endpoint,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": payload.byteLength,
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
          Connection: "close",
        },
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status === 202 || status === 204) {
          res.resume();
          res.on("end", () => resolve({ status, body: "" }));
          return;
        }
        const chunks = [];
        let total = 0;
        res.on("data", (chunk) => {
          total += chunk.byteLength;
          if (total > MAX_RESPONSE_BYTES) {
            res.destroy(new Error("response_too_large"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", reject);
        res.on("end", () => resolve({ status, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("request_timeout"));
    });
    req.on("error", reject);
    req.end(payload);
  });
}

function main() {
  const token = (process.env.SOVREL_MCP_TOKEN || "").trim();
  if (!token) {
    writeStderr("SOVREL_MCP_TOKEN is required");
    process.exitCode = 2;
    return;
  }
  const allowInsecure = /^(1|true|yes)$/i.test(process.env.SOVREL_MCP_ALLOW_INSECURE_HTTP || "");
  let endpoint;
  try {
    endpoint = parseEndpoint(process.env.SOVREL_MCP_URL, allowInsecure);
  } catch (error) {
    writeStderr(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
    return;
  }
  const timeoutMs = parseTimeoutMs(process.env.SOVREL_MCP_TIMEOUT_MS);

  let queue = Promise.resolve();
  let shuttingDown = false;

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
    terminal: false,
  });

  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    rl.close();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  const forwardLine = async (line) => {
    if (!line.trim()) return;
    if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) {
      emitBridgeError(null, -32600, "JSON-RPC frame exceeds 256 KiB limit");
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      emitBridgeError(null, -32700, "Invalid JSON frame");
      return;
    }
    const hasId =
      parsed && typeof parsed === "object" && Object.prototype.hasOwnProperty.call(parsed, "id");
    const requestId = hasId ? parsed.id : undefined;

    try {
      const { status, body } = await postJsonRpc(endpoint, token, JSON.stringify(parsed), timeoutMs);
      if (status === 202 || status === 204) return;
      if (status < 200 || status >= 300) {
        if (hasId) {
          emitBridgeError(
            requestId,
            status === 401 ? -32001 : -32000,
            `Gateway returned HTTP ${status}`,
          );
        } else {
          writeStderr(`Gateway returned HTTP ${status}`);
        }
        return;
      }
      if (!body.trim()) return;
      writeJsonRpc(JSON.parse(body));
    } catch (error) {
      const code =
        error instanceof Error && error.message === "response_too_large"
          ? "response_too_large"
          : error instanceof Error && error.message === "request_timeout"
            ? "request_timeout"
            : "transport_error";
      if (hasId) {
        emitBridgeError(requestId, -32000, `MCP bridge error: ${code}`);
      } else {
        writeStderr(`MCP bridge error: ${code}`);
      }
    }
  };

  rl.on("line", (line) => {
    queue = queue.then(() => forwardLine(line)).catch((error) => {
      writeStderr(error instanceof Error ? error.message : "unexpected bridge error");
    });
  });

  rl.on("close", () => {
    void queue;
  });
}

main();
