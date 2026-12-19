import http from "node:http";
import https from "node:https";
import { pathToFileURL } from "node:url";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const MAX_RESPONSE_BYTES = 4096;

export interface RelayHealthcheckOptions {
  readonly url: string;
  readonly timeoutMs?: number;
  readonly allowSelfSignedLoopback?: boolean;
}

export interface RelayHealthcheckResult {
  readonly ok: boolean;
  readonly statusCode: number | null;
  readonly reason:
    | "ready"
    | "not_ready"
    | "invalid_url"
    | "insecure_non_loopback"
    | "request_failed"
    | "response_too_large"
    | "invalid_response";
}

function normalizeHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, "");
}

export async function checkRelayHealth(
  options: RelayHealthcheckOptions,
): Promise<RelayHealthcheckResult> {
  let url: URL;
  try {
    url = new URL(options.url);
  } catch {
    return { ok: false, statusCode: null, reason: "invalid_url" };
  }
  const loopback = LOOPBACK_HOSTS.has(normalizeHost(url.hostname));
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    return { ok: false, statusCode: null, reason: "insecure_non_loopback" };
  }
  const timeoutMs =
    Number.isSafeInteger(options.timeoutMs) && (options.timeoutMs ?? 0) > 0
      ? options.timeoutMs!
      : 3000;

  return new Promise((resolve) => {
    const client = url.protocol === "https:" ? https : http;
    const request = client.get(
      url,
      url.protocol === "https:"
        ? {
            timeout: timeoutMs,
            // The default check runs in the same container against loopback.
            // Callers that verify a public endpoint can disable this explicitly.
            rejectUnauthorized: !(loopback && (options.allowSelfSignedLoopback ?? true)),
          }
        : { timeout: timeoutMs },
      (response) => {
        const chunks: Buffer[] = [];
        let total = 0;
        response.on("data", (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > MAX_RESPONSE_BYTES) {
            request.destroy();
            resolve({ ok: false, statusCode: response.statusCode ?? null, reason: "response_too_large" });
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          if (total > MAX_RESPONSE_BYTES) return;
          let payload: unknown;
          try {
            payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            resolve({
              ok: false,
              statusCode: response.statusCode ?? null,
              reason: "invalid_response",
            });
            return;
          }
          const ready =
            typeof payload === "object" &&
            payload !== null &&
            !Array.isArray(payload) &&
            (payload as { ready?: unknown }).ready === true;
          resolve({
            ok: response.statusCode === 200 && ready,
            statusCode: response.statusCode ?? null,
            reason: response.statusCode === 200 && ready ? "ready" : "not_ready",
          });
        });
      },
    );
    request.on("timeout", () => {
      request.destroy(new Error("timeout"));
    });
    request.on("error", () => {
      resolve({ ok: false, statusCode: null, reason: "request_failed" });
    });
  });
}

async function main(): Promise<void> {
  const port = process.env.RELAY_PORT?.trim() || "8787";
  const url = process.env.RELAY_HEALTH_URL?.trim() || `https://127.0.0.1:${port}/readyz`;
  const timeoutMs = Number(process.env.RELAY_HEALTH_TIMEOUT_MS ?? 3000);
  const allowSelfSignedLoopback = process.env.RELAY_HEALTH_ALLOW_SELF_SIGNED !== "0";
  const result = await checkRelayHealth({ url, timeoutMs, allowSelfSignedLoopback });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
