import { X509Certificate, createPrivateKey } from "node:crypto";
import { isAbsolute } from "node:path";
import { createSecureContext } from "node:tls";
import { pathToFileURL } from "node:url";
import {
  denyAllJoinAuthorizer,
  type RelayJoinAuthorizer,
} from "./authorizer.js";
import { HashedJoinTokenAuthorizer } from "./hashedJoinAuthorizer.js";
import { createSelfHostRuntimeAuthorizer } from "./selfHostAuthorizer.js";
import {
  RegularFileReadError,
  readBoundedRegularFile,
} from "./protectedFile.js";
import { RelayServer, type RelayTlsOptions } from "./server.js";
import {
  SelfHostConfigError,
  loadSelfHostConfig,
  summarizeSelfHostConfig,
  type SelfHostConfig,
} from "./selfHostConfig.js";
import { parseLegacyDevGrants, resolveStartupMode } from "./startupConfig.js";

type LogLevel = "info" | "warn" | "error";
const MAX_TLS_FILE_BYTES = 4 * 1024 * 1024;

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

function readTlsFile(
  filePath: string,
  field: string,
  requireProtected: boolean,
): Buffer {
  try {
    return readBoundedRegularFile(filePath, {
      minBytes: 1,
      maxBytes: MAX_TLS_FILE_BYTES,
      requireProtected,
    });
  } catch (error) {
    const reason = error instanceof RegularFileReadError ? error.reason : "unreadable";
    if (requireProtected && reason === "permissions") {
      throw new SelfHostConfigError(
        "tls_file_invalid",
        field,
        "configured TLS private key must have restrictive ownership and permissions",
      );
    }
    throw new SelfHostConfigError(
      reason === "unreadable" ? "tls_file_unreadable" : "tls_file_invalid",
      field,
      requireProtected
        ? "configured TLS private key must be a protected regular non-symlink file"
        : "configured TLS certificate must be a regular non-symlink file",
    );
  }
}

function validateTlsMaterial(
  cert: Buffer,
  key: Buffer,
  field: string,
): RelayTlsOptions {
  try {
    const certificate = new X509Certificate(cert);
    const privateKey = createPrivateKey(key);
    const validFrom = Date.parse(certificate.validFrom);
    const validTo = Date.parse(certificate.validTo);
    const now = Date.now();
    if (
      !Number.isFinite(validFrom) ||
      !Number.isFinite(validTo) ||
      now < validFrom ||
      now > validTo ||
      !certificate.checkPrivateKey(privateKey)
    ) {
      throw new Error("invalid_tls_material");
    }
    createSecureContext({ cert, key, minVersion: "TLSv1.2" });
  } catch {
    throw new SelfHostConfigError(
      "tls_material_invalid",
      field,
      "configured TLS certificate and key are invalid, expired or do not match",
    );
  }
  return { cert, key };
}

function readTlsOptions(config: SelfHostConfig): RelayTlsOptions | undefined {
  if (!config.listen.tls) return undefined;
  const cert = readTlsFile(config.listen.tls.certFile, "listen.tls.certFile", false);
  const key = readTlsFile(config.listen.tls.keyFile, "listen.tls.keyFile", true);
  return validateTlsMaterial(cert, key, "listen.tls");
}

function readLegacyTlsOptions(env: NodeJS.ProcessEnv): RelayTlsOptions | undefined {
  const certFile = env.RELAY_TLS_CERT_FILE?.trim();
  const keyFile = env.RELAY_TLS_KEY_FILE?.trim();
  if (!certFile && !keyFile) return undefined;
  if (!certFile || !keyFile) {
    throw new SelfHostConfigError(
      "tls_config_invalid",
      "RELAY_TLS_KEY_FILE",
      "set both RELAY_TLS_CERT_FILE and RELAY_TLS_KEY_FILE",
    );
  }
  if (!isAbsolute(certFile) || !isAbsolute(keyFile)) {
    throw new SelfHostConfigError(
      "tls_path_invalid",
      "RELAY_TLS_KEY_FILE",
      "legacy development TLS paths must be absolute",
    );
  }
  const cert = readTlsFile(certFile, "RELAY_TLS_CERT_FILE", false);
  const key = readTlsFile(keyFile, "RELAY_TLS_KEY_FILE", true);
  return validateTlsMaterial(cert, key, "RELAY_TLS_KEY_FILE");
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

async function startLegacyDev(env: NodeJS.ProcessEnv): Promise<void> {
  const host = env.RELAY_HOST?.trim() || "127.0.0.1";
  const port = parsePort(env.RELAY_PORT);
  const tls = readLegacyTlsOptions(env);
  const grants = parseLegacyDevGrants(env.RELAY_DEV_ROUTES_JSON);
  const hashedAuthorizer =
    grants.length > 0
      ? new HashedJoinTokenAuthorizer(grants)
      : null;
  const authorizer: RelayJoinAuthorizer = hashedAuthorizer
    ? (request) => hashedAuthorizer.authorize(request)
    : denyAllJoinAuthorizer;
  const server = new RelayServer({
    host,
    port,
    ...(tls ? { tls } : {}),
    allowInsecureLoopback: env.RELAY_ALLOW_INSECURE_LOOPBACK === "1",
    authorizer,
    ready: () => hashedAuthorizer?.hasActiveGrant() === true,
  });
  const info = await server.start();
  installShutdown(server);
  writeLog("info", "relay_started", {
    mode: "legacy-dev",
    url: info.url,
    secure: info.secure,
    routesConfigured: new Set(grants.map((grant) => grant.routeId)).size,
    push: "not-configured",
  });
}

export async function runRelayMain(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const mode = resolveStartupMode(env);
  if (mode.kind === "self-host") {
    await startSelfHost(mode.configFile);
    return;
  }
  await startLegacyDev(env);
}

function safeStartupMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : "relay startup failed";
  return raw.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 240);
}

export function startupFailure(error: unknown): { readonly code: string; readonly message: string } {
  if (error instanceof SelfHostConfigError) {
    return { code: error.code, message: safeStartupMessage(error.message) };
  }
  return { code: "startup_failed", message: "relay startup failed" };
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  const entry = pathToFileURL(process.argv[1]).href;
  return process.platform === "win32"
    ? entry.toLowerCase() === import.meta.url.toLowerCase()
    : entry === import.meta.url;
}

if (isMainModule()) {
  void runRelayMain().catch((error: unknown) => {
    writeLog("error", "relay_startup_failed", startupFailure(error));
    process.exitCode = 1;
  });
}
