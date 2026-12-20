import { lstatSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import { isAbsolute } from "node:path";
import {
  RELAY_ACCEPTED_FRAME_BYTES,
  RELAY_MAX_CONTROL_BYTES,
} from "../protocol.js";
import {
  DEFAULT_PUBLIC_POLICY,
  DEFAULT_PUBLIC_RETENTION,
  type PublicPolicyConfig,
  type PublicRetentionPolicy,
} from "../control/types.js";
import {
  resolvePublicPolicy,
  resolveRetentionPolicy,
} from "../control/validation.js";
import {
  DEFAULT_RELAY_LIMITS,
  type RelayServerLimits,
  type RelayTlsOptions,
} from "../server.js";

export const PUBLIC_RELAY_CONFIG_VERSION = 1 as const;
export const PUBLIC_RELAY_MAX_CONFIG_BYTES = 1024 * 1024;
export const PUBLIC_RELAY_MIN_SECRET_BYTES = 32;
export const DEFAULT_PUBLIC_RETENTION_INTERVAL_MS = 60 * 60 * 1000;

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
const POLICY_KEYS = Object.keys(DEFAULT_PUBLIC_POLICY) as Array<keyof PublicPolicyConfig>;
const RETENTION_KEYS = Object.keys(DEFAULT_PUBLIC_RETENTION) as Array<
  keyof PublicRetentionPolicy
>;

export interface PublicTlsFiles {
  readonly certFile: string;
  readonly keyFile: string;
}

export interface PublicListenerConfig {
  readonly host: string;
  readonly port: number;
  readonly tls: PublicTlsFiles | null;
  readonly allowInsecureLoopback: boolean;
}

export interface PublicSecurityConfig {
  readonly metadataHmacKeyFile: string;
  readonly pushEncryptionKeyFile: string | null;
  readonly opsAdminTokenSha256: string;
}

export interface PublicRelayConfig {
  readonly schemaVersion: typeof PUBLIC_RELAY_CONFIG_VERSION;
  readonly dataPlane: PublicListenerConfig;
  readonly controlPlane: PublicListenerConfig;
  readonly limits: RelayServerLimits;
  readonly policy: PublicPolicyConfig;
  readonly retention: PublicRetentionPolicy;
  readonly security: PublicSecurityConfig;
  readonly stateFile: string;
  readonly push: { readonly mode: "disabled" | "management-only" };
  readonly maintenance: { readonly retentionIntervalMs: number };
  readonly logging: { readonly level: "error" | "info" | "warn" };
}

export interface PublicRelayConfigSummary {
  readonly schemaVersion: typeof PUBLIC_RELAY_CONFIG_VERSION;
  readonly listeners: {
    readonly dataPlane: {
      readonly host: string;
      readonly port: number;
      readonly secure: boolean;
      readonly loopbackInsecure: boolean;
    };
    readonly controlPlane: {
      readonly host: string;
      readonly port: number;
      readonly secure: boolean;
      readonly loopbackInsecure: boolean;
    };
  };
  readonly limits: RelayServerLimits;
  readonly policy: PublicPolicyConfig;
  readonly retention: PublicRetentionPolicy;
  readonly security: {
    readonly metadataKeyConfigured: true;
    readonly pushEncryptionConfigured: boolean;
    readonly opsAuthConfigured: true;
  };
  readonly state: { readonly persistent: true };
  readonly push: {
    readonly mode: "disabled" | "management-only";
    readonly delivery: "unavailable";
  };
  readonly maintenance: { readonly retentionIntervalMs: number };
  readonly logging: { readonly level: "error" | "info" | "warn" };
}

export class PublicConfigError extends Error {
  readonly code: string;
  readonly path: string;

  constructor(code: string, pathValue: string, message: string) {
    super(message);
    this.name = "PublicConfigError";
    this.code = code;
    this.path = pathValue;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(code: string, pathValue: string, message: string): never {
  throw new PublicConfigError(code, pathValue, message);
}

function assertObject(value: unknown, pathValue: string): Record<string, unknown> {
  if (!isRecord(value)) fail("invalid_type", pathValue, `${pathValue} must be an object`);
  return value;
}

function assertExactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  pathValue: string,
): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      fail("unknown_field", `${pathValue}.${key}`, "unknown configuration field");
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) {
      fail("missing_field", `${pathValue}.${key}`, "required configuration field is missing");
    }
  }
}

function stringField(value: unknown, pathValue: string, maxLength: number): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maxLength ||
    CONTROL_CHARACTERS.test(value) ||
    value.trim() !== value
  ) {
    fail("invalid_string", pathValue, `${pathValue} must be a bounded string`);
  }
  return value;
}

function integerField(
  value: unknown,
  pathValue: string,
  minimum: number,
  maximum: number,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    fail("invalid_integer", pathValue, `${pathValue} must be an integer from ${minimum} to ${maximum}`);
  }
  return value;
}

function normalizeHost(host: string): string {
  return host.toLowerCase().replace(/^\[|\]$/g, "");
}

function isLoopbackHost(host: string): boolean {
  const normalized = normalizeHost(host);
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost";
}

function absolutePath(value: unknown, pathValue: string): string {
  const parsed = stringField(value, pathValue, 4096);
  if (!isAbsolute(parsed)) fail("invalid_path", pathValue, `${pathValue} must be absolute`);
  return parsed;
}

function parseTls(value: unknown, pathValue: string): PublicTlsFiles | null {
  if (value === null) return null;
  const record = assertObject(value, pathValue);
  assertExactKeys(record, ["certFile", "keyFile"], [], pathValue);
  return Object.freeze({
    certFile: absolutePath(record.certFile, `${pathValue}.certFile`),
    keyFile: absolutePath(record.keyFile, `${pathValue}.keyFile`),
  });
}

function parseListener(value: unknown, pathValue: string): PublicListenerConfig {
  const record = assertObject(value, pathValue);
  assertExactKeys(record, ["host", "port", "tls"], ["allowInsecureLoopback"], pathValue);
  const host = stringField(record.host, `${pathValue}.host`, 255);
  if (host !== "localhost" && isIP(normalizeHost(host)) === 0) {
    fail("invalid_host", `${pathValue}.host`, "host must be localhost or an IP address");
  }
  const port = integerField(record.port, `${pathValue}.port`, 1, 65_535);
  const allowRaw = record.allowInsecureLoopback ?? false;
  if (typeof allowRaw !== "boolean") {
    fail("invalid_type", `${pathValue}.allowInsecureLoopback`, "must be a boolean");
  }
  const tls = parseTls(record.tls, `${pathValue}.tls`);
  if (tls === null) {
    if (!allowRaw || !isLoopbackHost(host)) {
      fail(
        "tls_required",
        `${pathValue}.tls`,
        "TLS may be omitted only for an explicit loopback reverse-proxy listener",
      );
    }
  } else if (allowRaw) {
    fail(
      "invalid_tls_mode",
      `${pathValue}.allowInsecureLoopback`,
      "insecure loopback mode cannot be combined with TLS",
    );
  }
  return Object.freeze({ host, port, tls, allowInsecureLoopback: allowRaw });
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
    fail("limit_out_of_range", "limits", "configured limits exceed the public safety ceiling");
  }
  if (
    merged.maxFrameBytes < Math.max(RELAY_MAX_CONTROL_BYTES, RELAY_ACCEPTED_FRAME_BYTES)
  ) {
    fail("limit_out_of_range", "limits.maxFrameBytes", "maxFrameBytes is below the protocol minimum");
  }
  return Object.freeze(merged);
}

function parsePolicy(value: unknown): PublicPolicyConfig {
  if (value === undefined) return DEFAULT_PUBLIC_POLICY;
  const record = assertObject(value, "policy");
  assertExactKeys(record, [], POLICY_KEYS, "policy");
  const merged: Record<keyof PublicPolicyConfig, number> = { ...DEFAULT_PUBLIC_POLICY };
  for (const key of POLICY_KEYS) {
    if (Object.hasOwn(record, key)) {
      merged[key] = integerField(record[key], `policy.${key}`, 1, 1_000_000_000);
    }
  }
  try {
    return resolvePublicPolicy(merged);
  } catch {
    fail("invalid_policy", "policy", "policy values are inconsistent or out of range");
  }
}

function parseRetention(value: unknown): PublicRetentionPolicy {
  if (value === undefined) return DEFAULT_PUBLIC_RETENTION;
  const record = assertObject(value, "retention");
  assertExactKeys(record, [], RETENTION_KEYS, "retention");
  const merged: Record<keyof PublicRetentionPolicy, number> = { ...DEFAULT_PUBLIC_RETENTION };
  for (const key of RETENTION_KEYS) {
    if (Object.hasOwn(record, key)) {
      merged[key] = integerField(record[key], `retention.${key}`, 1, 1_000_000_000);
    }
  }
  try {
    return resolveRetentionPolicy(merged);
  } catch {
    fail("invalid_retention", "retention", "retention values are out of range");
  }
}

function parseSecurity(value: unknown): PublicSecurityConfig {
  const record = assertObject(value, "security");
  assertExactKeys(
    record,
    ["metadataHmacKeyFile", "pushEncryptionKeyFile", "opsAdminTokenSha256"],
    [],
    "security",
  );
  const opsHash = stringField(record.opsAdminTokenSha256, "security.opsAdminTokenSha256", 64);
  if (!SHA256_HEX.test(opsHash)) {
    fail(
      "invalid_ops_token_hash",
      "security.opsAdminTokenSha256",
      "opsAdminTokenSha256 must contain lowercase SHA-256 hex",
    );
  }
  const pushKeyFile =
    record.pushEncryptionKeyFile === null
      ? null
      : absolutePath(record.pushEncryptionKeyFile, "security.pushEncryptionKeyFile");
  return Object.freeze({
    metadataHmacKeyFile: absolutePath(
      record.metadataHmacKeyFile,
      "security.metadataHmacKeyFile",
    ),
    pushEncryptionKeyFile: pushKeyFile,
    opsAdminTokenSha256: opsHash,
  });
}

function parseLogging(value: unknown): { readonly level: "error" | "info" | "warn" } {
  if (value === undefined) return { level: "info" };
  const record = assertObject(value, "logging");
  assertExactKeys(record, ["level"], [], "logging");
  if (record.level !== "info" && record.level !== "warn" && record.level !== "error") {
    fail("invalid_log_level", "logging.level", "logging.level must be info, warn or error");
  }
  return Object.freeze({ level: record.level });
}

function parseMaintenance(value: unknown): { readonly retentionIntervalMs: number } {
  if (value === undefined) {
    return Object.freeze({ retentionIntervalMs: DEFAULT_PUBLIC_RETENTION_INTERVAL_MS });
  }
  const record = assertObject(value, "maintenance");
  assertExactKeys(record, ["retentionIntervalMs"], [], "maintenance");
  return Object.freeze({
    retentionIntervalMs: integerField(
      record.retentionIntervalMs,
      "maintenance.retentionIntervalMs",
      1_000,
      7 * 24 * 60 * 60 * 1000,
    ),
  });
}

export function parsePublicRelayConfig(value: unknown): PublicRelayConfig {
  const record = assertObject(value, "$");
  assertExactKeys(
    record,
    ["schemaVersion", "dataPlane", "controlPlane", "security", "stateFile", "push"],
    ["limits", "policy", "retention", "maintenance", "logging"],
    "$",
  );
  if (record.schemaVersion !== PUBLIC_RELAY_CONFIG_VERSION) {
    fail("unsupported_schema", "schemaVersion", "schemaVersion must be 1");
  }
  const dataPlane = parseListener(record.dataPlane, "dataPlane");
  const controlPlane = parseListener(record.controlPlane, "controlPlane");
  if (
    normalizeHost(dataPlane.host) === normalizeHost(controlPlane.host) &&
    dataPlane.port === controlPlane.port
  ) {
    fail("listener_conflict", "controlPlane.port", "data and control listeners cannot share an address");
  }
  const limits = parseLimits(record.limits);
  const policy = parsePolicy(record.policy);
  const retention = parseRetention(record.retention);
  const security = parseSecurity(record.security);
  const stateFile = absolutePath(record.stateFile, "stateFile");
  const pushRecord = assertObject(record.push, "push");
  assertExactKeys(pushRecord, ["mode"], [], "push");
  if (pushRecord.mode !== "disabled" && pushRecord.mode !== "management-only") {
    fail("invalid_push_mode", "push.mode", "push.mode must be disabled or management-only");
  }
  const mode = pushRecord.mode;
  if (mode === "management-only" && security.pushEncryptionKeyFile === null) {
    fail(
      "push_key_required",
      "security.pushEncryptionKeyFile",
      "management-only push requires an encryption key file",
    );
  }
  if (mode === "disabled" && security.pushEncryptionKeyFile !== null) {
    fail(
      "invalid_push_mode",
      "security.pushEncryptionKeyFile",
      "disabled push mode requires pushEncryptionKeyFile=null",
    );
  }
  return Object.freeze({
    schemaVersion: PUBLIC_RELAY_CONFIG_VERSION,
    dataPlane,
    controlPlane,
    limits,
    policy,
    retention,
    security,
    stateFile,
    push: Object.freeze({ mode }),
    maintenance: parseMaintenance(record.maintenance),
    logging: parseLogging(record.logging),
  });
}

export function loadPublicRelayConfig(filePath: string): PublicRelayConfig {
  let buffer: Buffer;
  try {
    if (lstatSync(filePath).isSymbolicLink()) {
      fail("config_symlink_rejected", "$", "configuration file must not be a symbolic link");
    }
    buffer = readFileSync(filePath);
  } catch (error) {
    if (error instanceof PublicConfigError) throw error;
    fail("config_unreadable", "$", "configuration file could not be read");
  }
  if (buffer.byteLength === 0 || buffer.byteLength > PUBLIC_RELAY_MAX_CONFIG_BYTES) {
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
  return parsePublicRelayConfig(parsed);
}

export function summarizePublicRelayConfig(config: PublicRelayConfig): PublicRelayConfigSummary {
  return Object.freeze({
    schemaVersion: config.schemaVersion,
    listeners: Object.freeze({
      dataPlane: Object.freeze({
        host: config.dataPlane.host,
        port: config.dataPlane.port,
        secure: config.dataPlane.tls !== null,
        loopbackInsecure: config.dataPlane.allowInsecureLoopback,
      }),
      controlPlane: Object.freeze({
        host: config.controlPlane.host,
        port: config.controlPlane.port,
        secure: config.controlPlane.tls !== null,
        loopbackInsecure: config.controlPlane.allowInsecureLoopback,
      }),
    }),
    limits: Object.freeze({ ...config.limits }),
    policy: Object.freeze({ ...config.policy }),
    retention: Object.freeze({ ...config.retention }),
    security: Object.freeze({
      metadataKeyConfigured: true,
      pushEncryptionConfigured: config.security.pushEncryptionKeyFile !== null,
      opsAuthConfigured: true,
    }),
    state: Object.freeze({ persistent: true }),
    push: Object.freeze({ mode: config.push.mode, delivery: "unavailable" }),
    maintenance: Object.freeze({ ...config.maintenance }),
    logging: Object.freeze({ ...config.logging }),
  });
}

export interface PublicRelayRuntimeMaterial {
  readonly dataPlaneTls?: RelayTlsOptions;
  readonly controlPlaneTls?: RelayTlsOptions;
  readonly metadataHmacKey: Buffer;
  readonly pushEncryptionKey?: Buffer;
}

function parseSecretText(text: string): Buffer | null {
  const trimmed = text.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return Buffer.from(trimmed, "hex");
  if (!/^[A-Za-z0-9+/=_-]+$/.test(trimmed)) return null;
  const normalized = trimmed.replaceAll("-", "+").replaceAll("_", "/");
  const decoded = Buffer.from(normalized, "base64");
  if (decoded.byteLength !== PUBLIC_RELAY_MIN_SECRET_BYTES) return null;
  const canonical = decoded.toString("base64").replace(/=+$/, "");
  if (canonical !== normalized.replace(/=+$/, "")) return null;
  return decoded;
}

export function readPublicSecretKeyFile(filePath: string, field: string): Buffer {
  let stat;
  let buffer: Buffer;
  try {
    stat = lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      fail("secret_file_invalid", field, "secret key file must be a regular non-symlink file");
    }
    if (stat.size < 1 || stat.size > 4096) {
      fail("secret_file_invalid", field, "secret key file size is invalid");
    }
    buffer = readFileSync(filePath);
  } catch (error) {
    if (error instanceof PublicConfigError) throw error;
    fail("secret_file_unreadable", field, "secret key file could not be read");
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    fail("secret_file_invalid", field, "secret key file must contain UTF-8 hex or base64");
  }
  const key = parseSecretText(text);
  if (!key) {
    fail("secret_file_invalid", field, "secret key must decode to exactly 32 bytes");
  }
  return key;
}

function readTlsFiles(
  files: PublicTlsFiles | null,
  field: string,
): RelayTlsOptions | undefined {
  if (!files) return undefined;
  try {
    return Object.freeze({
      cert: readFileSync(files.certFile),
      key: readFileSync(files.keyFile),
    });
  } catch {
    fail("tls_file_unreadable", field, "configured TLS certificate or key file could not be read");
  }
}

export function loadPublicRelayRuntimeMaterial(
  config: PublicRelayConfig,
): PublicRelayRuntimeMaterial {
  const dataPlaneTls = readTlsFiles(config.dataPlane.tls, "dataPlane.tls");
  const controlPlaneTls = readTlsFiles(config.controlPlane.tls, "controlPlane.tls");
  const metadataHmacKey = readPublicSecretKeyFile(
    config.security.metadataHmacKeyFile,
    "security.metadataHmacKeyFile",
  );
  const pushEncryptionKey =
    config.push.mode === "management-only" &&
    config.security.pushEncryptionKeyFile !== null
      ? readPublicSecretKeyFile(
          config.security.pushEncryptionKeyFile,
          "security.pushEncryptionKeyFile",
        )
      : undefined;
  return Object.freeze({
    ...(dataPlaneTls ? { dataPlaneTls } : {}),
    ...(controlPlaneTls ? { controlPlaneTls } : {}),
    metadataHmacKey,
    ...(pushEncryptionKey ? { pushEncryptionKey } : {}),
  });
}
