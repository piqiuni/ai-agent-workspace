import {
  P2P_DIGEST_HEX_LENGTH,
  P2P_WIRE_VERSION,
} from "./constants.js";
import { P2pContractError, type P2pContractErrorCode } from "./errors.js";
import { utf8ByteLength } from "./bytes.js";
import type { ContractExtensions, ExtensionValue } from "./types.js";

const HEX_SHA256_PATTERN = /^[0-9a-f]{64}$/;
const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OPAQUE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const EXTENSION_KEY_PATTERN =
  /^[a-z][a-z0-9-]{0,31}(?:\.[a-z][a-z0-9-]{0,31}){1,3}$/;
const MAX_EXTENSION_FIELDS = 16;
const ICE_PASSWORD_PATTERN = /^[A-Za-z0-9+/]{16,64}$/;

const SENSITIVE_TOKENS = Object.freeze([
  "password",
  "passwd",
  "secret",
  "privatekey",
  "apikey",
  "authorization",
  "cookie",
  "bearer",
  "credential",
  "rootseed",
  "sessionkey",
  "prompt",
  "businesspayload",
  "payloadcontent",
  "filedata",
  "filecontent",
  "messagebody",
  "ssn",
] as const);

export type SensitiveFieldAllowance =
  | { readonly path: string; readonly kind: "sha256" }
  | { readonly path: string; readonly kind: "ice-password" };

export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || value instanceof Uint8Array) return value;
  for (const key of Object.keys(value as Record<string, unknown>)) {
    deepFreeze((value as Record<string, unknown>)[key]);
  }
  return Object.freeze(value);
}

export function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function childPath(path: string, key: string | number): string {
  if (!path) return String(key);
  if (typeof key === "number") return `${path}[${key}]`;
  return `${path}.${key}`;
}

export function fail(
  code: P2pContractErrorCode,
  message: string,
  path = "$",
): never {
  throw new P2pContractError(code, message, path);
}

export function assertRecord(value: unknown, path = "$"): Record<string, unknown> {
  if (!isPlainObject(value)) fail("expected_object", "Expected a plain object", path);
  return value;
}

export function assertAllowedKeys(
  record: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  path: string,
): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of required) {
    if (!hasOwn(record, key)) {
      fail("missing_field", `Missing required field '${key}'`, childPath(path, key));
    }
  }
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      fail("unknown_field", `Unknown field '${key}'`, childPath(path, key));
    }
  }
}

export function assertNoSensitiveFields(
  value: unknown,
  allowances: readonly SensitiveFieldAllowance[] = [],
  path = "$",
): void {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      assertNoSensitiveFields(value[index], allowances, childPath(path, index));
    }
    return;
  }
  if (!isPlainObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    const keyPath = childPath(path, key);
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
    const sensitive =
      normalized.includes("token") ||
      SENSITIVE_TOKENS.some((token) => normalized.includes(token));
    if (sensitive) {
      const allowance = allowances.find((item) => item.path === keyPath);
      if (!allowance) {
        fail("sensitive_field", `Sensitive field '${key}' is forbidden in this contract`, keyPath);
      }
      if (allowance.kind === "sha256") {
        assertHexDigestString(child, keyPath, `'${key}'`);
      } else if (
        typeof child !== "string" ||
        !ICE_PASSWORD_PATTERN.test(child)
      ) {
        fail(
          "invalid_format",
          `Allowed ICE password field '${key}' is outside the v1 format`,
          keyPath,
        );
      }
    }
    assertNoSensitiveFields(child, allowances, keyPath);
  }
}

export function assertHexDigestString(
  value: unknown,
  path: string,
  label = "digest",
): string {
  if (typeof value !== "string" || !HEX_SHA256_PATTERN.test(value)) {
    fail(
      "invalid_format",
      `${label} must be exactly 32 bytes encoded as 64 lowercase hex characters`,
      path,
    );
  }
  return value;
}

export function readVersion(record: Record<string, unknown>, key: string, path: string): 1 {
  const value = record[key];
  if (!Number.isSafeInteger(value)) {
    fail("expected_integer", "Expected integer wire version 1", childPath(path, key));
  }
  if (value !== P2P_WIRE_VERSION) {
    fail("unsupported_version", `Unsupported wire version '${String(value)}'`, childPath(path, key));
  }
  return 1;
}

export function readExactString<T extends string>(
  record: Record<string, unknown>,
  key: string,
  expected: T,
  path: string,
): T {
  const value = record[key];
  if (typeof value !== "string") {
    fail("expected_string", `Expected '${key}' string`, childPath(path, key));
  }
  if (value !== expected) {
    fail(
      "unsupported_version",
      `Unsupported ${key} '${value}'; expected '${expected}'`,
      childPath(path, key),
    );
  }
  return expected;
}

export function readBoolean(
  record: Record<string, unknown>,
  key: string,
  expected: boolean | undefined,
  path: string,
): boolean {
  const value = record[key];
  if (typeof value !== "boolean") {
    fail("expected_boolean", `Expected '${key}' boolean`, childPath(path, key));
  }
  if (expected !== undefined && value !== expected) {
    fail("protocol_invariant", `'${key}' must be ${String(expected)}`, childPath(path, key));
  }
  return value;
}

export function readInteger(
  record: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
  path: string,
): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    fail("expected_integer", `Expected '${key}' safe integer`, childPath(path, key));
  }
  if (value < min || value > max) {
    fail("out_of_range", `'${key}' is outside ${min}..${max}`, childPath(path, key));
  }
  return value;
}

export function readString(
  record: Record<string, unknown>,
  key: string,
  path: string,
  options: {
    readonly minChars?: number;
    readonly maxChars?: number;
    readonly maxBytes?: number;
    readonly pattern?: RegExp;
    readonly allowControl?: boolean;
    readonly allowLoneSurrogate?: boolean;
  } = {},
): string {
  const value = record[key];
  const targetPath = childPath(path, key);
  if (typeof value !== "string") fail("expected_string", `Expected '${key}' string`, targetPath);
  const minChars = options.minChars ?? 1;
  const maxChars = options.maxChars ?? 512;
  if (value.length < minChars || value.length > maxChars) {
    fail("out_of_range", `'${key}' length is outside ${minChars}..${maxChars}`, targetPath);
  }
  if (options.maxBytes !== undefined && utf8ByteLength(value) > options.maxBytes) {
    fail("out_of_range", `'${key}' exceeds ${options.maxBytes} UTF-8 bytes`, targetPath);
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (options.allowControl !== true && (code <= 0x1f || code === 0x7f)) {
      fail("invalid_format", `'${key}' contains a control character`, targetPath);
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = value.charCodeAt(index + 1);
      if (!(low >= 0xdc00 && low <= 0xdfff)) {
        fail("invalid_unicode_scalar", `'${key}' contains a lone surrogate`, targetPath);
      }
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      fail("invalid_unicode_scalar", `'${key}' contains a lone surrogate`, targetPath);
    }
  }
  if (options.pattern && !options.pattern.test(value)) {
    fail("invalid_format", `'${key}' does not match the required format`, targetPath);
  }
  return value;
}

export function readOptionalString(
  record: Record<string, unknown>,
  key: string,
  path: string,
  options: Parameters<typeof readString>[3] = {},
): string | undefined {
  if (!hasOwn(record, key)) return undefined;
  return readString(record, key, path, options);
}

export function readHexDigest(
  record: Record<string, unknown>,
  key: string,
  path: string,
  options: { readonly nonZero?: boolean } = {},
): string {
  const value = readString(record, key, path, {
    minChars: P2P_DIGEST_HEX_LENGTH,
    maxChars: P2P_DIGEST_HEX_LENGTH,
    pattern: HEX_SHA256_PATTERN,
  });
  if (options.nonZero === true && /^0+$/.test(value)) {
    fail("protocol_invariant", `'${key}' must not be all zero`, childPath(path, key));
  }
  return value;
}

export function readOptionalHexDigest(
  record: Record<string, unknown>,
  key: string,
  path: string,
  options: { readonly nonZero?: boolean } = {},
): string | undefined {
  if (!hasOwn(record, key)) return undefined;
  return readHexDigest(record, key, path, options);
}

export function readUuidV4(record: Record<string, unknown>, key: string, path: string): string {
  return readString(record, key, path, {
    minChars: 36,
    maxChars: 36,
    pattern: UUID_V4_PATTERN,
  });
}

export function readOpaqueId(record: Record<string, unknown>, key: string, path: string): string {
  return readString(record, key, path, {
    minChars: 1,
    maxChars: 128,
    pattern: OPAQUE_ID_PATTERN,
  });
}

export function readEnum<T extends string>(
  record: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
  path: string,
): T {
  const value = record[key];
  if (typeof value !== "string") {
    fail("expected_string", `Expected '${key}' string`, childPath(path, key));
  }
  if (!allowed.includes(value as T)) {
    fail("invalid_format", `'${key}' is not a supported value`, childPath(path, key));
  }
  return value as T;
}

export function readArray(
  record: Record<string, unknown>,
  key: string,
  minItems: number,
  maxItems: number,
  path: string,
): readonly unknown[] {
  const value = record[key];
  const targetPath = childPath(path, key);
  if (!Array.isArray(value)) fail("expected_array", `Expected '${key}' array`, targetPath);
  if (value.length < minItems || value.length > maxItems) {
    fail("out_of_range", `'${key}' item count is outside ${minItems}..${maxItems}`, targetPath);
  }
  return value;
}

export function readExtensions(
  record: Record<string, unknown>,
  path: string,
): ContractExtensions | undefined {
  if (!hasOwn(record, "extensions")) return undefined;
  const extensionsPath = childPath(path, "extensions");
  const raw = assertRecord(record.extensions, extensionsPath);
  assertNoSensitiveFields(raw, [], extensionsPath);
  const keys = Object.keys(raw);
  if (keys.length > MAX_EXTENSION_FIELDS) {
    fail("out_of_range", "Too many extension fields", childPath(path, "extensions"));
  }
  const output: Record<string, ExtensionValue> = {};
  for (const key of keys) {
    const keyPath = childPath(childPath(path, "extensions"), key);
    if (!EXTENSION_KEY_PATTERN.test(key)) {
      fail("invalid_format", "Extension keys must be namespaced lowercase names", keyPath);
    }
    const value = raw[key];
    if (value === null || typeof value === "boolean") {
      Object.defineProperty(output, key, { value, enumerable: true });
      continue;
    }
    if (typeof value === "string") {
      if (value.length > 256) fail("out_of_range", "Extension string is too long", keyPath);
      for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index);
        if (code <= 0x1f || code === 0x7f) {
          fail("invalid_format", "Extension strings cannot contain control characters", keyPath);
        }
      }
      Object.defineProperty(output, key, { value, enumerable: true });
      continue;
    }
    if (Number.isSafeInteger(value)) {
      Object.defineProperty(output, key, { value, enumerable: true });
      continue;
    }
    fail(
      "invalid_format",
      "Extension values must be strings, safe integers, booleans or null",
      keyPath,
    );
  }
  return deepFreeze(output);
}

export function assertMonotonicNumber(
  previous: number,
  next: number,
  label: string,
  path: string,
): void {
  if (!Number.isSafeInteger(next) || next < 0) {
    fail("expected_integer", `${label} must be a non-negative safe integer`, path);
  }
  if (next <= previous) {
    fail("stale_route_generation", `${label} must increase monotonically`, path);
  }
}
