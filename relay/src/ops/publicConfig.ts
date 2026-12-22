import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { X509Certificate, createPrivateKey, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { isAbsolute } from "node:path";
import { createSecureContext } from "node:tls";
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
import type { RelayClientAddressPolicy } from "../clientAddress.js";
import {
  currentFileAccess,
  validateProtectedFileMetadata,
} from "../protectedFile.js";
import { windowsFileAclIsProtectedForHandle } from "../windowsFileAcl.js";
import {
  DEFAULT_RELAY_LIMITS,
  type RelayServerLimits,
  type RelayTlsOptions,
} from "../server.js";

export const PUBLIC_RELAY_CONFIG_VERSION = 1 as const;
export const PUBLIC_RELAY_MAX_CONFIG_BYTES = 1024 * 1024;
export const PUBLIC_RELAY_MIN_SECRET_BYTES = 32;
export const DEFAULT_PUBLIC_RETENTION_INTERVAL_MS = 60 * 60 * 1000;
const MAX_RETENTION_MS = 10 * 365 * 24 * 60 * 60 * 1000;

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
  readonly clientAddress: RelayClientAddressPolicy;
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
  readonly clientAddress: RelayClientAddressPolicy;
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

function readRegularBoundedFile(
  filePath: string,
  field: string,
  maxBytes: number,
  options: {
    readonly description: string;
    readonly invalidCode: string;
    readonly sizeCode: string;
    readonly unreadableCode: string;
    readonly requireProtected?: boolean;
  },
): Buffer {
  let before;
  try {
    before = lstatSync(filePath, { bigint: true });
  } catch {
    fail(options.unreadableCode, field, `${options.description} could not be read`);
  }
  if (before.isSymbolicLink() || !before.isFile()) {
    fail(options.invalidCode, field, `${options.description} must be a regular non-symlink file`);
  }
  if (before.size < 1n || before.size > BigInt(maxBytes)) {
    fail(options.sizeCode, field, `${options.description} size is invalid`);
  }
  let fd: number | null = null;
  try {
    const noFollow =
      (constants as unknown as { readonly O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
    fd = openSync(filePath, constants.O_RDONLY | noFollow);
    const after = fstatSync(fd);
    const identity = fstatSync(fd, { bigint: true });
    if (
      !after.isFile() ||
      identity.size < 1n ||
      identity.size > BigInt(maxBytes) ||
      (before.ino !== 0n &&
        identity.ino !== 0n &&
        (before.ino !== identity.ino || before.dev !== identity.dev))
    ) {
      fail(options.invalidCode, field, `${options.description} changed while being opened`);
    }
    if (options.requireProtected) {
      const access = currentFileAccess();
      const aclProtected =
        process.platform === "win32"
          ? windowsFileAclIsProtectedForHandle(filePath, {
              dev: identity.dev,
              ino: identity.ino,
            })
          : true;
      if (
        !validateProtectedFileMetadata({
          platform: process.platform,
          isSymbolicLink: false,
          isFile: after.isFile(),
          size: after.size,
          mode: after.mode,
          uid: after.uid,
          gid: after.gid,
          expectedUid: access.uid,
          expectedGid: access.gid,
          allowedGids: access.gids,
          minBytes: 1,
          maxBytes,
          aclProtected,
        })
      ) {
        fail(
          options.invalidCode,
          field,
          `${options.description} must have restrictive ownership and permissions`,
        );
      }
    }
    const buffer = readFileSync(fd);
    const finalIdentity = fstatSync(fd, { bigint: true });
    if (
      finalIdentity.dev !== identity.dev ||
      finalIdentity.ino !== identity.ino ||
      finalIdentity.size !== identity.size ||
      buffer.byteLength !== Number(identity.size)
    ) {
      fail(options.invalidCode, field, `${options.description} changed while being read`);
    }
    if (buffer.byteLength < 1 || buffer.byteLength > maxBytes) {
      fail(options.sizeCode, field, `${options.description} size is invalid`);
    }
    return buffer;
  } catch (error) {
    if (error instanceof PublicConfigError) throw error;
    return fail(options.unreadableCode, field, `${options.description} could not be read`);
  } finally {
    if (fd !== null) closeSync(fd);
  }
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

function parseClientAddress(value: unknown): RelayClientAddressPolicy {
  if (value === undefined) return Object.freeze({ mode: "direct" });
  const record = assertObject(value, "clientAddress");
  assertExactKeys(record, ["mode"], ["header"], "clientAddress");
  if (record.mode === "direct") {
    if (Object.hasOwn(record, "header")) {
      fail("unknown_field", "clientAddress.header", "direct mode does not use a proxy header");
    }
    return Object.freeze({ mode: "direct" });
  }
  if (record.mode !== "trusted-loopback-proxy") {
    fail("invalid_client_address_mode", "clientAddress.mode", "unsupported client address mode");
  }
  if (!Object.hasOwn(record, "header")) {
    fail("missing_field", "clientAddress.header", "trusted proxy mode requires a header");
  }
  if (record.header !== "x-forwarded-for" && record.header !== "cf-connecting-ip") {
    fail("invalid_proxy_header", "clientAddress.header", "unsupported trusted proxy header");
  }
  return Object.freeze({
    mode: "trusted-loopback-proxy",
    header: record.header,
  });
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
      merged[key] = integerField(record[key], `retention.${key}`, 1, MAX_RETENTION_MS);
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
    ["limits", "policy", "clientAddress", "retention", "maintenance", "logging"],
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
  const clientAddress = parseClientAddress(record.clientAddress);
  if (clientAddress.mode === "trusted-loopback-proxy" && !isLoopbackHost(dataPlane.host)) {
    fail(
      "proxy_requires_loopback",
      "clientAddress.mode",
      "trusted proxy mode requires a loopback data-plane listener",
    );
  }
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
    clientAddress,
    retention,
    security,
    stateFile,
    push: Object.freeze({ mode }),
    maintenance: parseMaintenance(record.maintenance),
    logging: parseLogging(record.logging),
  });
}

export function loadPublicRelayConfig(filePath: string): PublicRelayConfig {
  const buffer = readRegularBoundedFile(filePath, "$", PUBLIC_RELAY_MAX_CONFIG_BYTES, {
    description: "configuration file",
    invalidCode: "config_symlink_rejected",
    sizeCode: "config_size_invalid",
    unreadableCode: "config_unreadable",
  });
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
    clientAddress: Object.freeze({ ...config.clientAddress }),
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
  const buffer = readRegularBoundedFile(filePath, field, 4096, {
    description: "secret key file",
    invalidCode: "secret_file_invalid",
    sizeCode: "secret_file_invalid",
    unreadableCode: "secret_file_unreadable",
    requireProtected: true,
  });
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
  const maxBytes = 4 * 1024 * 1024;
  const read = (filePath: string, fileField: string, requireProtected: boolean): Buffer =>
    readRegularBoundedFile(filePath, fileField, maxBytes, {
      description: "TLS file",
      invalidCode: "tls_file_invalid",
      sizeCode: "tls_file_invalid",
      unreadableCode: "tls_file_unreadable",
      requireProtected,
    });
  const cert = read(files.certFile, `${field}.certFile`, false);
  const key = read(files.keyFile, `${field}.keyFile`, true);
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
      now > validTo
    ) {
      throw new Error("tls_certificate_not_current");
    }
    if (!certificate.checkPrivateKey(privateKey)) {
      throw new Error("tls_key_mismatch");
    }
    createSecureContext({ cert, key, minVersion: "TLSv1.2" });
  } catch {
    fail(
      "tls_material_invalid",
      field,
      "configured TLS certificate and key are invalid, expired or do not match",
    );
  }
  return Object.freeze({ cert, key });
}

export function loadPublicRelayRuntimeMaterial(
  config: PublicRelayConfig,
): PublicRelayRuntimeMaterial {
  const validated = parsePublicRelayConfig(config);
  const dataPlaneTls = readTlsFiles(validated.dataPlane.tls, "dataPlane.tls");
  const controlPlaneTls = readTlsFiles(validated.controlPlane.tls, "controlPlane.tls");
  const metadataHmacKey = readPublicSecretKeyFile(
    validated.security.metadataHmacKeyFile,
    "security.metadataHmacKeyFile",
  );
  const pushEncryptionKey =
    validated.push.mode === "management-only" &&
    validated.security.pushEncryptionKeyFile !== null
      ? readPublicSecretKeyFile(
          validated.security.pushEncryptionKeyFile,
          "security.pushEncryptionKeyFile",
        )
      : undefined;
  if (
    pushEncryptionKey &&
    metadataHmacKey.byteLength === pushEncryptionKey.byteLength &&
    timingSafeEqual(metadataHmacKey, pushEncryptionKey)
  ) {
    fail(
      "shared_secret_key",
      "security.pushEncryptionKeyFile",
      "metadata HMAC and push encryption keys must differ",
    );
  }
  return Object.freeze({
    ...(dataPlaneTls ? { dataPlaneTls } : {}),
    ...(controlPlaneTls ? { controlPlaneTls } : {}),
    metadataHmacKey,
    ...(pushEncryptionKey ? { pushEncryptionKey } : {}),
  });
}
