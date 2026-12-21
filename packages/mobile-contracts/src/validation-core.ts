import type {
  JsonObject,
  JsonValue,
  Extensions,
  OpaqueResourceRef,
} from "./protocol.js";
import type { ValidationIssue, ValidationIssueCode } from "./errors.js";
import {
  DEFAULT_MAX_JSON_DEPTH,
  DEFAULT_MAX_JSON_STRING_LENGTH,
  MAX_ID_LENGTH,
  MAX_RESOURCE_KIND_LENGTH,
} from "./limits.js";

export interface ValidationOptions {
  readonly maxJsonDepth?: number;
  readonly maxJsonStringLength?: number;
}

export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly issues: readonly ValidationIssue[] };

export interface ValidationContext {
  readonly issues: ValidationIssue[];
  readonly maxJsonDepth: number;
  readonly maxJsonStringLength: number;
}

export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const NAMESPACED_NAME_PATTERN =
  /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/;
export const RESOURCE_KIND_PATTERN =
  /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/;
export const MESSAGE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const MAX_JSON_ARRAY_ITEMS = 100_000;
const MAX_JSON_OBJECT_FIELDS = 10_000;
const MAX_EXTENSION_FIELDS = 64;

function positiveInteger(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
  return resolved;
}

export function createValidationContext(options: ValidationOptions = {}): ValidationContext {
  return {
    issues: [],
    maxJsonDepth: positiveInteger(
      options.maxJsonDepth,
      DEFAULT_MAX_JSON_DEPTH,
      "maxJsonDepth",
    ),
    maxJsonStringLength: positiveInteger(
      options.maxJsonStringLength,
      DEFAULT_MAX_JSON_STRING_LENGTH,
      "maxJsonStringLength",
    ),
  };
}

export function finishValidation<T>(
  context: ValidationContext,
  value: T | undefined,
): ValidationResult<T> {
  if (context.issues.length > 0 || value === undefined) {
    if (context.issues.length === 0) {
      addIssue(context, "", "invalid_value", "Validation did not produce a value");
    }
    return { ok: false, issues: Object.freeze([...context.issues]) };
  }
  return { ok: true, value };
}

export function addIssue(
  context: ValidationContext,
  path: string,
  code: ValidationIssueCode,
  message: string,
): void {
  context.issues.push({ path, code, message });
}

export function childPath(path: string, key: string | number): string {
  if (!path) return String(key);
  return `${path}.${String(key)}`;
}

export function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = value.charCodeAt(index + 1);
      if (!(low >= 0xdc00 && low <= 0xdfff)) return true;
      index += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

export function containsControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function readRecord(
  context: ValidationContext,
  value: unknown,
  path: string,
): Record<string, unknown> | undefined {
  if (!isRecord(value)) {
    addIssue(context, path, "expected_object", "Expected a plain JSON object");
    return undefined;
  }
  return value;
}

export function checkObjectKeys(
  context: ValidationContext,
  value: Record<string, unknown>,
  path: string,
  required: readonly string[],
  optional: readonly string[],
): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of required) {
    if (!hasOwn(value, key)) {
      addIssue(context, childPath(path, key), "missing_field", `Missing required field '${key}'`);
    }
  }
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      addIssue(context, childPath(path, key), "unknown_field", `Unknown field '${key}'`);
    }
  }
}

export interface StringRule {
  readonly required: boolean;
  readonly minLength: number;
  readonly maxLength: number;
  readonly pattern?: RegExp;
  readonly forbidControl?: boolean;
}

export function readStringField(
  context: ValidationContext,
  value: Record<string, unknown>,
  key: string,
  path: string,
  rule: StringRule,
): string | undefined {
  const targetPath = childPath(path, key);
  if (!hasOwn(value, key)) {
    if (rule.required) {
      addIssue(context, targetPath, "missing_field", `Missing required field '${key}'`);
    }
    return undefined;
  }
  return validateStringAtPath(context, value[key], targetPath, rule);
}

export function validateStringAtPath(
  context: ValidationContext,
  value: unknown,
  path: string,
  rule: StringRule,
): string | undefined {
  if (typeof value !== "string") {
    addIssue(context, path, "expected_string", "Expected a string");
    return undefined;
  }
  if (
    value.length < rule.minLength ||
    value.length > rule.maxLength ||
    hasLoneSurrogate(value) ||
    (rule.forbidControl === true && containsControlCharacter(value))
  ) {
    addIssue(context, path, "out_of_range", "String length or content is outside the contract");
    return undefined;
  }
  if (rule.pattern && !rule.pattern.test(value)) {
    addIssue(context, path, "invalid_format", "String does not match the required format");
    return undefined;
  }
  return value;
}

export function readBooleanField(
  context: ValidationContext,
  value: Record<string, unknown>,
  key: string,
  path: string,
  required: boolean,
): boolean | undefined {
  const targetPath = childPath(path, key);
  if (!hasOwn(value, key)) {
    if (required) addIssue(context, targetPath, "missing_field", `Missing required field '${key}'`);
    return undefined;
  }
  if (typeof value[key] !== "boolean") {
    addIssue(context, targetPath, "expected_boolean", "Expected a boolean");
    return undefined;
  }
  return value[key];
}

export interface IntegerRule {
  readonly required: boolean;
  readonly min: number;
  readonly max: number;
}

export function readIntegerField(
  context: ValidationContext,
  value: Record<string, unknown>,
  key: string,
  path: string,
  rule: IntegerRule,
): number | undefined {
  const targetPath = childPath(path, key);
  if (!hasOwn(value, key)) {
    if (rule.required) addIssue(context, targetPath, "missing_field", `Missing required field '${key}'`);
    return undefined;
  }
  const candidate = value[key];
  if (typeof candidate !== "number" || !Number.isSafeInteger(candidate)) {
    addIssue(context, targetPath, "expected_integer", "Expected a safe integer");
    return undefined;
  }
  if (candidate < rule.min || candidate > rule.max) {
    addIssue(context, targetPath, "out_of_range", "Integer is outside the allowed range");
    return undefined;
  }
  return candidate;
}

export function readJsonField(
  context: ValidationContext,
  value: Record<string, unknown>,
  key: string,
  path: string,
  required: boolean,
  depth = 0,
): JsonValue | undefined {
  const targetPath = childPath(path, key);
  if (!hasOwn(value, key)) {
    if (required) addIssue(context, targetPath, "missing_field", `Missing required field '${key}'`);
    return undefined;
  }
  return validateJsonValueAtPath(context, value[key], targetPath, depth);
}

export function readJsonObjectField(
  context: ValidationContext,
  value: Record<string, unknown>,
  key: string,
  path: string,
): JsonObject | undefined {
  const targetPath = childPath(path, key);
  if (!hasOwn(value, key)) {
    addIssue(context, targetPath, "missing_field", `Missing required field '${key}'`);
    return undefined;
  }
  return validateJsonObjectAtPath(context, value[key], targetPath);
}

export function validateJsonObjectAtPath(
  context: ValidationContext,
  value: unknown,
  path: string,
): JsonObject | undefined {
  const record = readRecord(context, value, path);
  if (!record) return undefined;
  let valid = true;
  for (const [key, item] of Object.entries(record)) {
    if (key.length > MAX_ID_LENGTH || hasLoneSurrogate(key)) {
      addIssue(context, childPath(path, key), "out_of_range", "JSON object key is invalid");
      valid = false;
      continue;
    }
    if (validateJsonValueAtPath(context, item, childPath(path, key), 1) === undefined) {
      valid = false;
    }
  }
  return valid ? (record as JsonObject) : undefined;
}

export function validateJsonValueAtPath(
  context: ValidationContext,
  value: unknown,
  path: string,
  depth = 0,
): JsonValue | undefined {
  if (depth > context.maxJsonDepth) {
    addIssue(context, path, "out_of_range", "JSON nesting exceeds the contract limit");
    return undefined;
  }
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (value.length > context.maxJsonStringLength || hasLoneSurrogate(value)) {
      addIssue(context, path, "out_of_range", "JSON string is invalid or too long");
      return undefined;
    }
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      addIssue(context, path, "expected_json_value", "JSON numbers must be finite");
      return undefined;
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_JSON_ARRAY_ITEMS) {
      addIssue(context, path, "out_of_range", "JSON array exceeds the contract limit");
      return undefined;
    }
    for (let index = 0; index < value.length; index += 1) {
      if (validateJsonValueAtPath(context, value[index], childPath(path, index), depth + 1) === undefined) {
        return undefined;
      }
    }
    return value as JsonValue[];
  }
  if (!isRecord(value)) {
    addIssue(context, path, "expected_json_value", "Value is not JSON-compatible");
    return undefined;
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_JSON_OBJECT_FIELDS) {
    addIssue(context, path, "out_of_range", "JSON object exceeds the contract limit");
    return undefined;
  }
  for (const [key, item] of entries) {
    if (
      key.length > MAX_ID_LENGTH ||
      hasLoneSurrogate(key) ||
      validateJsonValueAtPath(context, item, childPath(path, key), depth + 1) === undefined
    ) {
      if (key.length > MAX_ID_LENGTH || hasLoneSurrogate(key)) {
        addIssue(context, childPath(path, key), "out_of_range", "JSON object key is invalid");
      }
      return undefined;
    }
  }
  return value as JsonObject;
}

export function readExtensionsField(
  context: ValidationContext,
  value: Record<string, unknown>,
  path: string,
): Extensions | undefined {
  if (!hasOwn(value, "extensions")) return undefined;
  const targetPath = childPath(path, "extensions");
  const record = readRecord(context, value.extensions, targetPath);
  if (!record) return undefined;
  const entries = Object.entries(record);
  if (entries.length > MAX_EXTENSION_FIELDS) {
    addIssue(context, targetPath, "out_of_range", "Too many extension values");
    return undefined;
  }
  let valid = true;
  for (const [key, item] of entries) {
    if (!NAMESPACED_NAME_PATTERN.test(key)) {
      addIssue(
        context,
        childPath(targetPath, key),
        "invalid_format",
        "Extension keys must be namespaced with at least one dot",
      );
      valid = false;
      continue;
    }
    if (validateJsonValueAtPath(context, item, childPath(targetPath, key), 1) === undefined) {
      valid = false;
    }
  }
  return valid ? (record as Extensions) : undefined;
}

export function readResourceRefValue(
  context: ValidationContext,
  value: unknown,
  path: string,
): OpaqueResourceRef | undefined {
  const record = readRecord(context, value, path);
  if (!record) return undefined;
  checkObjectKeys(context, record, path, ["kind", "id"], []);
  const kind = readStringField(context, record, "kind", path, {
    required: true,
    minLength: 1,
    maxLength: MAX_RESOURCE_KIND_LENGTH,
    pattern: RESOURCE_KIND_PATTERN,
  });
  const id = readStringField(context, record, "id", path, {
    required: true,
    minLength: 1,
    maxLength: MAX_ID_LENGTH,
    forbidControl: true,
  });
  return kind !== undefined && id !== undefined ? { kind, id } : undefined;
}

export function readOptionalResourceRefField(
  context: ValidationContext,
  value: Record<string, unknown>,
  key: string,
  path: string,
): OpaqueResourceRef | undefined {
  if (!hasOwn(value, key)) return undefined;
  return readResourceRefValue(context, value[key], childPath(path, key));
}
