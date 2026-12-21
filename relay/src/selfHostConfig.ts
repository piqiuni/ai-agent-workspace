import { lstatSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import { isAbsolute } from "node:path";
import {
  RELAY_ACCEPTED_FRAME_BYTES,
  RELAY_MAX_CONTROL_BYTES,
  isValidRelayRouteId,
} from "./protocol.js";
import { validateGatewayControlUrl } from "./gatewayControlAuthorizer.js";
import { DEFAULT_RELAY_LIMITS, type RelayServerLimits } from "./server.js";

export const SELF_HOST_CONFIG_VERSION = 1 as const;
export const SELF_HOST_MAX_CONFIG_BYTES = 1024 * 1024;

const SHA256_HEX = /^[a-f0-9]{64}$/;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const LIMIT_KEYS: readonly (keyof RelayServerLimits)[] = [
  "maxFrameBytes",
  "maxQueuedBytes",
  "maxQueuedFrames",
  "maxRoutes",
  "maxConnections",
  "handshakeTimeoutMs",
  "heartbeatIntervalMs",
];

export type SelfHostCredentialMode = "single-use" | "reusable";
export type SelfHostLogLevel = "info" | "warn" | "error";

export interface SelfHostTlsFiles {
  readonly certFile: string;
  readonly keyFile: string;
}

export interface SelfHostListenConfig {
  readonly host: string;
  readonly port: number;
  readonly tls: SelfHostTlsFiles | null;
  readonly allowInsecureLoopback: boolean;
}

export interface SelfHostRouteConfig {
  readonly routeId: string;
  readonly gatewayCredentialSha256: string;
  readonly mobileCredentialSha256: string;
  readonly credentialMode: SelfHostCredentialMode;
  readonly expiresAt: number | null;
}

export interface SelfHostGatewayControlConfig {
  readonly url: string;
  readonly sharedSecretFile: string;
  readonly timeoutMs: number;
  readonly keyId: string;
}

export interface SelfHostConfig {
  readonly schemaVersion: typeof SELF_HOST_CONFIG_VERSION;
  readonly listen: SelfHostListenConfig;
  readonly limits: RelayServerLimits;
  readonly routes: readonly SelfHostRouteConfig[];
  readonly gatewayControl: SelfHostGatewayControlConfig | null;
  readonly push: { readonly mode: "disabled" };
  readonly logging: { readonly level: SelfHostLogLevel };
}

export interface SelfHostConfigSummary {
  readonly schemaVersion: typeof SELF_HOST_CONFIG_VERSION;
  readonly listen: {
    readonly host: string;
    readonly port: number;
    readonly secure: boolean;
    readonly loopbackInsecure: boolean;
  };
  readonly limits: RelayServerLimits;
  readonly routes: {
    readonly total: number;
    readonly active: number;
    readonly reusable: number;
    readonly singleUse: number;
  };
  readonly authorization: {
    readonly mode: "gateway-control" | "static-hashes";
  };
  readonly push: { readonly mode: "disabled"; readonly availability: "unavailable" };
  readonly logging: { readonly level: SelfHostLogLevel };
}

export class SelfHostConfigError extends Error {
  constructor(
    readonly code: string,
    readonly path: string,
    message: string,
  ) {
    super(message);
    this.name = "SelfHostConfigError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(code: string, path: string, message: string): never {
  throw new SelfHostConfigError(code, path, message);
}

function assertObject(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) fail("invalid_type", path, `${path} must be an object`);
  return value;
}

function assertExactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  path: string,
): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail("unknown_field", `${path}.${key}`, "unknown configuration field");
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) {
      fail("missing_field", `${path}.${key}`, "required configuration field is missing");
    }
  }
}

function stringField(value: unknown, path: string, maxLength: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) {
    fail("invalid_string", path, `${path} must be a non-empty bounded string`);
  }
  if (CONTROL_CHARACTERS.test(value) || value.trim() !== value) {
    fail("invalid_string", path, `${path} contains invalid whitespace or control characters`);
  }
  return value;
}

function integerField(
  value: unknown,
  path: string,
  minimum: number,
  maximum: number,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    fail("invalid_integer", path, `${path} must be an integer from ${minimum} to ${maximum}`);
  }
  return value;
}

function normalizeHost(host: string): string {
  return host.toLowerCase().replace(/^\[|\]$/g, "");
}

function isLoopbackBindHost(host: string): boolean {
  const normalized = normalizeHost(host);
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost";
}

function parseAbsolutePath(value: unknown, path: string): string {
  const result = stringField(value, path, 4096);
  if (!isAbsolute(result)) fail("invalid_path", path, `${path} must be an absolute path`);
  return result;
}

function parseListen(value: unknown): SelfHostListenConfig {
  const record = assertObject(value, "listen");
  assertExactKeys(record, ["host", "port", "tls"], ["allowInsecureLoopback"], "listen");
  const host = stringField(record.host, "listen.host", 255);
  if (host !== "localhost" && isIP(normalizeHost(host)) === 0) {
    fail("invalid_host", "listen.host", "listen.host must be localhost or an IP address");
  }
  const port = integerField(record.port, "listen.port", 1, 65_535);
  const allowRaw = record.allowInsecureLoopback ?? false;
  if (typeof allowRaw !== "boolean") {
    fail(
      "invalid_type",
      "listen.allowInsecureLoopback",
      "listen.allowInsecureLoopback must be a boolean",
    );
  }
  let tls: SelfHostTlsFiles | null;
  if (record.tls === null) {
    if (!allowRaw || !isLoopbackBindHost(host)) {
      fail(
        "tls_required",
        "listen.tls",
        "TLS may be omitted only for an explicit loopback reverse-proxy deployment",
      );
    }
    tls = null;
  } else {
    if (allowRaw) {
      fail(
        "invalid_tls_mode",
        "listen.allowInsecureLoopback",
        "insecure loopback mode cannot be combined with TLS",
      );
    }
    const tlsRecord = assertObject(record.tls, "listen.tls");
    assertExactKeys(tlsRecord, ["certFile", "keyFile"], [], "listen.tls");
    tls = {
      certFile: parseAbsolutePath(tlsRecord.certFile, "listen.tls.certFile"),
      keyFile: parseAbsolutePath(tlsRecord.keyFile, "listen.tls.keyFile"),
    };
  }
  return { host, port, tls, allowInsecureLoopback: allowRaw };
}

function parseLimits(value: unknown): RelayServerLimits {
  if (value === undefined) return DEFAULT_RELAY_LIMITS;
  const record = assertObject(value, "limits");
  assertExactKeys(record, [], LIMIT_KEYS, "limits");
  const merged: Record<keyof RelayServerLimits, number> = { ...DEFAULT_RELAY_LIMITS };
  for (const key of LIMIT_KEYS) {
    if (Object.hasOwn(record, key)) {
      merged[key] = integerField(record[key], `limits.${key}`, 1, Number.MAX_SAFE_INTEGER);
    }
  }
  if (
    merged.maxFrameBytes > 16 * 1024 * 1024 ||
    merged.maxQueuedBytes > 256 * 1024 * 1024 ||
    merged.maxQueuedFrames > 4096 ||
    merged.maxRoutes > 100_000 ||
    merged.maxConnections > 100_000 ||
    merged.handshakeTimeoutMs > 120_000 ||
    merged.heartbeatIntervalMs > 3_600_000
  ) {
    fail("limit_out_of_range", "limits", "configured Relay limits exceed a self-host safety ceiling");
  }
  if (
    merged.maxFrameBytes <
    Math.max(RELAY_MAX_CONTROL_BYTES, RELAY_ACCEPTED_FRAME_BYTES)
  ) {
    fail("limit_out_of_range", "limits.maxFrameBytes", "maxFrameBytes is below the protocol minimum");
  }
  return Object.freeze(merged);
}

function parseRoutes(value: unknown, allowEmpty: boolean): readonly SelfHostRouteConfig[] {
  if (value === undefined && allowEmpty) return Object.freeze([]);
  if (
    !Array.isArray(value) ||
    (value.length === 0 && !allowEmpty) ||
    value.length > 100_000
  ) {
    fail("invalid_routes", "routes", "routes must be a non-empty bounded array");
  }
  const seenRoutes = new Set<string>();
  const seenHashes = new Set<string>();
  const routes: SelfHostRouteConfig[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const path = `routes[${index}]`;
    const record = assertObject(value[index], path);
    assertExactKeys(
      record,
      [
        "routeId",
        "gatewayCredentialSha256",
        "mobileCredentialSha256",
        "credentialMode",
      ],
      ["expiresAt"],
      path,
    );
    const routeId = stringField(record.routeId, `${path}.routeId`, 128);
    if (!isValidRelayRouteId(routeId)) {
      fail("invalid_route_id", `${path}.routeId`, "routeId does not satisfy the Relay route contract");
    }
    if (seenRoutes.has(routeId)) {
      fail("duplicate_route_id", `${path}.routeId`, "routeId is duplicated");
    }
    seenRoutes.add(routeId);

    const gatewayHash = stringField(
      record.gatewayCredentialSha256,
      `${path}.gatewayCredentialSha256`,
      64,
    );
    const mobileHash = stringField(
      record.mobileCredentialSha256,
      `${path}.mobileCredentialSha256`,
      64,
    );
    if (!SHA256_HEX.test(gatewayHash) || !SHA256_HEX.test(mobileHash)) {
      fail(
        "invalid_credential_hash",
        path,
        "credential fields must contain lowercase SHA-256 hex digests",
      );
    }
    if (gatewayHash === mobileHash) {
      fail("duplicate_credential", path, "gateway and mobile credentials must differ");
    }
    for (const hash of [gatewayHash, mobileHash]) {
      if (seenHashes.has(hash)) {
        fail("duplicate_credential", path, "credential hashes must be unique across routes and roles");
      }
      seenHashes.add(hash);
    }

    const mode = record.credentialMode;
    if (mode !== "single-use" && mode !== "reusable") {
      fail(
        "invalid_credential_mode",
        `${path}.credentialMode`,
        "credentialMode must be single-use or reusable",
      );
    }
    const expiresAt =
      record.expiresAt === undefined
        ? null
        : integerField(record.expiresAt, `${path}.expiresAt`, 1, Number.MAX_SAFE_INTEGER);
    routes.push({
      routeId,
      gatewayCredentialSha256: gatewayHash,
      mobileCredentialSha256: mobileHash,
      credentialMode: mode,
      expiresAt,
    });
  }
  return Object.freeze(routes);
}

function parseGatewayControl(
  value: unknown,
  listen: SelfHostListenConfig,
): SelfHostGatewayControlConfig | null {
  if (value === undefined) return null;
  const record = assertObject(value, "gatewayControl");
  assertExactKeys(
    record,
    ["url", "sharedSecretFile"],
    ["timeoutMs", "keyId"],
    "gatewayControl",
  );
  const url = stringField(record.url, "gatewayControl.url", 2048);
  try {
    validateGatewayControlUrl(url, listen.allowInsecureLoopback);
  } catch (error) {
    fail(
      "invalid_url",
      "gatewayControl.url",
      error instanceof Error ? error.message : "gatewayControl.url is invalid",
    );
  }
  const sharedSecretFile = parseAbsolutePath(
    record.sharedSecretFile,
    "gatewayControl.sharedSecretFile",
  );
  const timeoutMs =
    record.timeoutMs === undefined
      ? 3000
      : integerField(record.timeoutMs, "gatewayControl.timeoutMs", 1, 15_000);
  const keyId = record.keyId === undefined
    ? "primary"
    : stringField(record.keyId, "gatewayControl.keyId", 64);
  if (!/^[A-Za-z0-9._-]{1,64}$/u.test(keyId)) {
    fail("invalid_key_id", "gatewayControl.keyId", "gatewayControl.keyId is invalid");
  }
  return Object.freeze({ url, sharedSecretFile, timeoutMs, keyId });
}

function parseLogging(value: unknown): { readonly level: SelfHostLogLevel } {
  if (value === undefined) return { level: "info" };
  const record = assertObject(value, "logging");
  assertExactKeys(record, ["level"], [], "logging");
  const level = record.level;
  if (level !== "info" && level !== "warn" && level !== "error") {
    fail("invalid_log_level", "logging.level", "logging.level must be info, warn or error");
  }
  return { level };
}

export function parseSelfHostConfig(value: unknown): SelfHostConfig {
  const record = assertObject(value, "$");
  assertExactKeys(
    record,
    ["schemaVersion", "listen", "push"],
    ["routes", "limits", "logging", "gatewayControl"],
    "$",
  );
  if (record.schemaVersion !== SELF_HOST_CONFIG_VERSION) {
    fail("unsupported_schema", "schemaVersion", "schemaVersion must be 1");
  }
  const listen = parseListen(record.listen);
  const limits = parseLimits(record.limits);
  const gatewayControl = parseGatewayControl(record.gatewayControl, listen);
  if (record.routes === undefined && gatewayControl === null) {
    fail("missing_field", "$.routes", "required configuration field is missing");
  }
  const routes = parseRoutes(record.routes, gatewayControl !== null);
  if (gatewayControl !== null && routes.length > 0) {
    fail(
      "authorizer_conflict",
      "gatewayControl",
      "configure either gatewayControl or static routes, not both",
    );
  }
  const pushRecord = assertObject(record.push, "push");
  assertExactKeys(pushRecord, ["mode"], [], "push");
  if (pushRecord.mode !== "disabled") {
    fail(
      "unsupported_push_mode",
      "push.mode",
      "self-host package v1 supports only disabled push; configure APNs/FCM outside this package",
    );
  }
  if (routes.length > limits.maxRoutes) {
    fail("route_limit_exceeded", "routes", "routes exceed the configured maxRoutes limit");
  }
  return Object.freeze({
    schemaVersion: SELF_HOST_CONFIG_VERSION,
    listen,
    limits,
    routes,
    gatewayControl,
    push: { mode: "disabled" as const },
    logging: parseLogging(record.logging),
  });
}

export function loadSelfHostConfig(filePath: string): SelfHostConfig {
  let buffer: Buffer;
  try {
    if (lstatSync(filePath).isSymbolicLink()) {
      fail("config_symlink_rejected", "$", "configuration file must not be a symbolic link");
    }
    buffer = readFileSync(filePath);
  } catch (error) {
    if (error instanceof SelfHostConfigError) throw error;
    fail("config_unreadable", "$", "configuration file could not be read");
  }
  if (buffer.byteLength === 0 || buffer.byteLength > SELF_HOST_MAX_CONFIG_BYTES) {
    fail("config_size_invalid", "$", "configuration file size is invalid");
  }
  if (buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    fail("invalid_json", "$", "configuration file must not contain a UTF-8 BOM");
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    fail("invalid_utf8", "$", "configuration file must contain valid UTF-8");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    fail("invalid_json", "$", "configuration file does not contain valid JSON");
  }
  return parseSelfHostConfig(parsed);
}

function routeIsActive(route: SelfHostRouteConfig, now: number): boolean {
  return route.expiresAt === null || route.expiresAt > now;
}

export function summarizeSelfHostConfig(
  config: SelfHostConfig,
  now = Date.now(),
): SelfHostConfigSummary {
  if (!Number.isSafeInteger(now) || now < 0) throw new TypeError("now must be a non-negative integer");
  return {
    schemaVersion: config.schemaVersion,
    listen: {
      host: config.listen.host,
      port: config.listen.port,
      secure: config.listen.tls !== null,
      loopbackInsecure: config.listen.allowInsecureLoopback,
    },
    limits: { ...config.limits },
    routes: {
      total: config.routes.length,
      active: config.routes.filter((route) => routeIsActive(route, now)).length,
      reusable: config.routes.filter((route) => route.credentialMode === "reusable").length,
      singleUse: config.routes.filter((route) => route.credentialMode === "single-use").length,
    },
    authorization: {
      mode: config.gatewayControl ? "gateway-control" : "static-hashes",
    },
    push: { mode: "disabled", availability: "unavailable" },
    logging: { ...config.logging },
  };
}
