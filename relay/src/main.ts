import { readFileSync } from "node:fs";
import {
  denyAllJoinAuthorizer,
  StaticJoinTokenAuthorizer,
  type RelayJoinAuthorizer,
  type StaticJoinGrant,
} from "./authorizer.js";
import type { RelayPeerRole } from "./protocol.js";
import { RelayServer } from "./server.js";

function parsePort(raw: string | undefined): number {
  const value = raw === undefined ? 8787 : Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > 65_535) {
    throw new Error("RELAY_PORT must be an integer from 1 to 65535");
  }
  return value;
}

function parseDevGrants(raw: string | undefined): StaticJoinGrant[] {
  if (!raw?.trim()) return [];
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) throw new Error("RELAY_DEV_ROUTES_JSON must be a JSON array");
  return parsed.map((entry) => {
    if (!entry || typeof entry !== "object") throw new Error("invalid dev route grant");
    const record = entry as Record<string, unknown>;
    const roles = Array.isArray(record.roles)
      ? record.roles.filter((role): role is RelayPeerRole => role === "gateway" || role === "mobile")
      : [];
    if (
      typeof record.routeId !== "string" ||
      typeof record.token !== "string" ||
      roles.length === 0 ||
      (record.expiresAt !== undefined &&
        record.expiresAt !== null &&
        typeof record.expiresAt !== "number")
    ) {
      throw new Error("invalid dev route grant");
    }
    return {
      routeId: record.routeId,
      credential: record.token,
      roles,
      expiresAt: typeof record.expiresAt === "number" ? record.expiresAt : null,
    };
  });
}

async function main(): Promise<void> {
  const host = process.env.RELAY_HOST?.trim() || "127.0.0.1";
  const port = parsePort(process.env.RELAY_PORT);
  const certFile = process.env.RELAY_TLS_CERT_FILE?.trim();
  const keyFile = process.env.RELAY_TLS_KEY_FILE?.trim();
  if (Boolean(certFile) !== Boolean(keyFile)) {
    throw new Error("set both RELAY_TLS_CERT_FILE and RELAY_TLS_KEY_FILE");
  }
  const tls = certFile && keyFile
    ? { cert: readFileSync(certFile), key: readFileSync(keyFile) }
    : undefined;
  const grants = parseDevGrants(process.env.RELAY_DEV_ROUTES_JSON);
  const staticAuthorizer =
    grants.length > 0
      ? new StaticJoinTokenAuthorizer(grants, {
          singleUse: process.env.RELAY_DEV_ROUTES_SINGLE_USE !== "0",
        })
      : null;
  const authorizer: RelayJoinAuthorizer = staticAuthorizer
    ? (request) => staticAuthorizer.authorize(request)
    : denyAllJoinAuthorizer;
  const server = new RelayServer({
    host,
    port,
    ...(tls ? { tls } : {}),
    allowInsecureLoopback: process.env.RELAY_ALLOW_INSECURE_LOOPBACK === "1",
    authorizer,
    ready: () => staticAuthorizer !== null,
  });
  const info = await server.start();
  process.stdout.write(
    `[relay] listening ${info.url} secure=${info.secure} routesReady=${grants.length > 0}\n`,
  );

  let stopping = false;
  const shutdown = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    await server.close();
    process.exitCode = 0;
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "relay startup failed";
  process.stderr.write(`[relay] startup_failed ${message}\n`);
  process.exitCode = 1;
});
