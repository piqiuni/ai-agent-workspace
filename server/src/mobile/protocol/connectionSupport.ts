import {
  DEFAULT_PROTOCOL_LIMITS,
  HARD_PROTOCOL_LIMITS,
  MAX_ID_LENGTH,
  PROTOCOL_LIMIT_KEYS,
  UUID_PATTERN,
  isProtocolErrorCode,
  type JsonObject,
  type ProtocolError,
  type ProtocolLimits,
} from "@sovrel/mobile-contracts";
import { MobileProtocolError, normalizeProtocolError, protocolErrorFor } from "./errors.js";
import type {
  MobileAuthContext,
  PersistentReplayStream,
} from "./types.js";

export const DEFAULT_PROTOCOL_FEATURES = [
  "mobile.bounded-streams",
  "mobile.operation-receipts",
  "mobile.strict-json",
] as const;

export function resolveLimits(overrides: Partial<ProtocolLimits> | undefined): ProtocolLimits {
  const resolved: Record<string, number> = { ...DEFAULT_PROTOCOL_LIMITS };
  for (const key of PROTOCOL_LIMIT_KEYS) {
    const value = overrides?.[key] ?? DEFAULT_PROTOCOL_LIMITS[key];
    if (!Number.isSafeInteger(value) || value < 1 || value > HARD_PROTOCOL_LIMITS[key]) {
      throw new RangeError(`Protocol limit '${key}' is outside the allowed range`);
    }
    resolved[key] = value;
  }
  return Object.freeze(resolved) as unknown as ProtocolLimits;
}

export function resolveFeatures(
  configured: readonly string[] | undefined,
  durable: boolean,
): readonly string[] {
  const features = new Set(configured ?? DEFAULT_PROTOCOL_FEATURES);
  if (durable) features.add("mobile.durable-operations");
  return Object.freeze([...features].filter((value) => typeof value === "string" && value.length > 0).sort());
}

export function validateAuth(auth: MobileAuthContext): void {
  for (const value of [auth.userId, auth.deviceId, auth.grantRevision]) {
    if (
      typeof value !== "string" ||
      !value.trim() ||
      value.length > MAX_ID_LENGTH ||
      /[\u0000-\u001f\u007f]/.test(value)
    ) {
      throw new Error("Authenticated mobile identity is invalid");
    }
  }
  if (!Array.isArray(auth.grants) || auth.grants.some((grant) => typeof grant !== "string" || !grant.trim())) {
    throw new Error("Mobile grant list is invalid");
  }
}

export function validateUuid(value: string): void {
  if (!UUID_PATTERN.test(value)) throw new Error("Connection id must be a UUID");
}

export function requireReplayStream(stream: PersistentReplayStream): void {
  if (
    !stream ||
    typeof stream !== "object" ||
    typeof stream.streamId !== "string" ||
    typeof stream.topic !== "string" ||
    typeof stream.currentCursor !== "function" ||
    typeof stream.snapshotPages !== "function" ||
    typeof stream.resolveResume !== "function" ||
    typeof stream.entryAt !== "function" ||
    typeof stream.subscribe !== "function"
  ) {
    throw new MobileProtocolError({
      code: "internal_error",
      messageKey: "mobile.error.stream_adapter_invalid",
      safeToRetrySameOperation: false,
    });
  }
}

export function validateOperationResult(result: unknown): asserts result is {
  readonly state: "accepted" | "completed" | "rejected" | "outcome_unknown";
  readonly resultRef?: { readonly kind: string; readonly id: string };
  readonly error?: ProtocolError;
} {
  if (!result || typeof result !== "object") {
    throw new MobileProtocolError({ code: "internal_error", safeToRetrySameOperation: false });
  }
  const candidate = result as Record<string, unknown>;
  if (!["accepted", "completed", "rejected", "outcome_unknown"].includes(String(candidate.state))) {
    throw new MobileProtocolError({ code: "internal_error", safeToRetrySameOperation: false });
  }
  if (candidate.resultRef !== undefined) {
    const ref = candidate.resultRef as Record<string, unknown>;
    if (!ref || typeof ref.kind !== "string" || typeof ref.id !== "string") {
      throw new MobileProtocolError({ code: "internal_error", safeToRetrySameOperation: false });
    }
  }
  if ((candidate.state === "rejected" || candidate.state === "outcome_unknown") && candidate.error === undefined) {
    throw new MobileProtocolError({ code: "internal_error", safeToRetrySameOperation: false });
  }
}

export function cloneSanitizedError(error: ProtocolError): ProtocolError {
  if (!error || typeof error !== "object" || !isProtocolErrorCode(error.code)) {
    return protocolErrorFor("internal_error");
  }
  return normalizeProtocolError(new MobileProtocolError({
    code: error.code,
    messageKey: error.messageKey,
    detail: error.detail,
    operationId: error.operationId,
    resource: error.resource,
    safeToRetrySameOperation: error.safeToRetrySameOperation,
    retryAfterMs: error.retryAfterMs,
  }));
}

export function rejectUnknownKeys(params: JsonObject, allowed: readonly string[]): void {
  const set = new Set(allowed);
  if (Object.keys(params).some((key) => !set.has(key))) {
    throw new MobileProtocolError({ code: "invalid_params", safeToRetrySameOperation: true });
  }
}

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

export function encodePageToken(offset: number, digest: string): string {
  return Buffer.from(JSON.stringify({ offset, digest }), "utf8").toString("base64url");
}

export function decodePageToken(token: string | undefined, digest: string): number {
  if (token === undefined) return 0;
  try {
    const parsed = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as {
      offset?: unknown;
      digest?: unknown;
    };
    if (parsed.digest !== digest || !Number.isSafeInteger(parsed.offset) || Number(parsed.offset) < 0) {
      throw new Error("invalid token");
    }
    return Number(parsed.offset);
  } catch {
    throw new MobileProtocolError({ code: "page_token_expired", safeToRetrySameOperation: true });
  }
}

export function extractReplyTo(input: unknown): string | undefined {
  let value: unknown = input;
  if (typeof input === "string" || input instanceof Uint8Array) {
    try {
      const text = typeof input === "string"
        ? input
        : new TextDecoder("utf-8", { fatal: true }).decode(input);
      value = JSON.parse(text) as unknown;
    } catch {
      return undefined;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  for (const key of ["requestId", "clientRequestId", "replyTo"]) {
    if (isUuid(record[key])) return record[key];
  }
  return undefined;
}
