import { readFileSync } from "node:fs";
import {
  denyAllJoinAuthorizer,
  StaticJoinTokenAuthorizer,
  type RelayJoinAuthorizer,
  type StaticJoinGrant,
} from "./authorizer.js";
import { createSelfHostRuntimeAuthorizer } from "./selfHostAuthorizer.js";
import type { RelayPeerRole } from "./protocol.js";
import { RelayServer, type RelayTlsOptions } from "./server.js";
import {
  SelfHostConfigError,
  loadSelfHostConfig,
  summarizeSelfHostConfig,
  type SelfHostConfig,
} from "./selfHostConfig.js";

type LogLevel = "info" | "warn" | "error";

function writeLog(level: LogLevel, event: string, fields: Record<string, unknown> = {}): void {
  const record = {
    timestamp: new Date().toISOString(),
    level,
    event,
    ...fields,
  };
  const stream = level === "error" ? process.stderr : process.stdout;
  stream.write(`${JSON.stringify(record)}\n`);
}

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
      ? record.roles.filter(
          (role): role is RelayPeerRole => role === "gateway" || role === "mobile",
        )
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

function installShutdown(server: RelayServer): void {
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

function readTlsOptions(config: SelfHostConfig): RelayTlsOptions | undefined {
  if (!config.listen.tls) return undefined;
  try {
    return {
      cert: readFileSync(config.listen.tls.certFile),
      key: readFileSync(config.listen.tls.keyFile),
    };
  } catch {
    throw new SelfHostConfigError(
      "tls_file_unreadable",
      "listen.tls",
      "configured TLS certificate or key file could not be read",
    );
  }
}

async function startSelfHost(configFile: string): Promise<void> {
  const config = loadSelfHostConfig(configFile);
  const runtimeAuthorizer = createSelfHostRuntimeAuthorizer(config);
  const tls = readTlsOptions(config);
  const server = new RelayServer({
    host: config.listen.host,
    port: config.listen.port,
    ...(tls ? { tls } : {}),
    allowInsecureLoopback: config.listen.allowInsecureLoopback,
    authorizer: runtimeAuthorizer.authorize,
    limits: config.limits,
    ready: () => runtimeAuthorizer.ready(),
  });
  const info = await server.start();
  const summary = summarizeSelfHostConfig(config);
  installShutdown(server);
  writeLog("info", "relay_started", {
    mode: tls ? "self-host-direct-tls" : "self-host-loopback-proxy",
    url: info.url,
    secure: info.secure,
    routes: summary.routes,
    authorization: summary.authorization,
    push: summary.push,
    limits: summary.limits,
  });
}

async function startLegacyDev(): Promise<void> {
  const host = process.env.RELAY_HOST?.trim() || "127.0.0.1";
  const port = parsePort(process.env.RELAY_PORT);
  const certFile = process.env.RELAY_TLS_CERT_FILE?.trim();
  const keyFile = process.env.RELAY_TLS_KEY_FILE?.trim();
  if (Boolean(certFile) !== Boolean(keyFile)) {
    throw new Error("set both RELAY_TLS_CERT_FILE and RELAY_TLS_KEY_FILE");
  }
  const tls =
    certFile && keyFile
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
    ready: () => staticAuthorizer?.hasActiveGrant() === true,
  });
  const info = await server.start();
  installShutdown(server);
  writeLog("info", "relay_started", {
    mode: "legacy-dev",
    url: info.url,
    secure: info.secure,
    routesConfigured: grants.length,
    push: "not-configured",
  });
}

async function main(): Promise<void> {
  const configFile = process.env.RELAY_CONFIG_FILE?.trim();
  if (configFile) {
    await startSelfHost(configFile);
    return;
  }
  await startLegacyDev();
}

function safeStartupMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : "relay startup failed";
  return raw.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 240);
}

main().catch((error: unknown) => {
  writeLog("error", "relay_startup_failed", {
    code: error instanceof SelfHostConfigError ? error.code : "startup_failed",
    message: safeStartupMessage(error),
  });
  process.exitCode = 1;
});
