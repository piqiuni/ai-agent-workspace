import {
  isProtocolErrorCode,
  MobileProtocolContractError,
  type ProtocolErrorCode,
  type ValidationIssue,
} from "./errors.js";
import {
  DEFAULT_PROTOCOL_LIMITS,
  HARD_PROTOCOL_LIMITS,
  MAX_DIGEST_LENGTH,
  MAX_ERROR_DETAIL_LENGTH,
  MAX_ID_LENGTH,
  MAX_LOCALE_LENGTH,
  MAX_METHOD_LENGTH,
  MAX_TOPIC_LENGTH,
  MAX_VERSION_STRING_LENGTH,
  PROTOCOL_LIMIT_KEYS,
  type ProtocolLimits,
} from "./limits.js";
import {
  MOBILE_PROTOCOL_VERSION,
  type BinaryTransferKind,
  type CapabilityDescriptor,
  type CapabilityListPage,
  type CapabilityMethodDescriptor,
  type ClientIdentity,
  type Hello,
  type OperationLookup,
  type OperationReceipt,
  type OperationState,
  type ProtocolError,
  type ProtocolMessage,
  type Request,
  type Response,
  type StreamAck,
  type StreamCursor,
  type StreamEvent,
  type StreamEventPayload,
  type SubscribeParams,
  type SubscribeResult,
  type SuccessResponse,
  type Welcome,
} from "./protocol.js";
import {
  addIssue,
  checkObjectKeys,
  childPath,
  createValidationContext,
  finishValidation,
  hasOwn,
  MESSAGE_KEY_PATTERN,
  NAMESPACED_NAME_PATTERN,
  readBooleanField,
  readExtensionsField,
  readIntegerField,
  readJsonField,
  readJsonObjectField,
  readOptionalResourceRefField,
  readRecord,
  readResourceRefValue,
  readStringField,
  UUID_PATTERN,
  validateJsonObjectAtPath,
  validateJsonValueAtPath,
  type ValidationContext,
  type ValidationOptions,
  type ValidationResult,
} from "./validation-core.js";

export type {
  ValidationOptions,
  ValidationResult,
} from "./validation-core.js";


import { validateProtocolErrorValue } from "./validation-protocol-errors.js";
import { validateStreamCursorValue } from "./validation-stream.js";

const OPERATION_STATES = new Set([
  "in_progress",
  "accepted",
  "completed",
  "rejected",
  "outcome_unknown",
]);

export function validateOperationReceiptInto(
  context: ValidationContext,
  record: Record<string, unknown>,
  path: string,
): OperationReceipt | undefined {
  checkObjectKeys(
    context,
    record,
    path,
    ["operationId", "method", "state", "fingerprintMatched", "safeToResendSameOperationId"],
    ["resultRef", "error", "settledAt", "extensions"],
  );
  const operationId = readStringField(context, record, "operationId", path, {
    required: true,
    minLength: 36,
    maxLength: 36,
    pattern: UUID_PATTERN,
  });
  const method = readStringField(context, record, "method", path, {
    required: true,
    minLength: 3,
    maxLength: MAX_METHOD_LENGTH,
    pattern: NAMESPACED_NAME_PATTERN,
  });
  const state = readStringField(context, record, "state", path, {
    required: true,
    minLength: 1,
    maxLength: 32,
  });
  if (state !== undefined && !OPERATION_STATES.has(state)) {
    addIssue(context, childPath(path, "state"), "invalid_value", "Unknown operation state");
  }
  const fingerprintMatched = readBooleanField(context, record, "fingerprintMatched", path, true);
  const safe = readBooleanField(context, record, "safeToResendSameOperationId", path, true);
  if (safe === true) {
    addIssue(context, childPath(path, "safeToResendSameOperationId"), "protocol_invariant", "Operation receipts must never allow resending the same operation");
  }
  const resultRef = readOptionalResourceRefField(context, record, "resultRef", path);
  const error = hasOwn(record, "error")
    ? validateProtocolErrorValue(context, record.error, childPath(path, "error"))
    : undefined;
  const settledAt = readIntegerField(context, record, "settledAt", path, {
    required: false,
    min: 0,
    max: Number.MAX_SAFE_INTEGER,
  });
  if (state === "rejected" && !hasOwn(record, "error")) {
    addIssue(context, childPath(path, "error"), "missing_field", "Rejected operations require an error");
  }
  const extensions = readExtensionsField(context, record, path);
  if (
    operationId === undefined ||
    method === undefined ||
    state === undefined ||
    !OPERATION_STATES.has(state) ||
    fingerprintMatched === undefined ||
    safe !== false ||
    (state === "rejected" && error === undefined)
  ) {
    return undefined;
  }
  return {
    operationId,
    method,
    state: state as OperationState,
    fingerprintMatched,
    safeToResendSameOperationId: false,
    ...(resultRef === undefined ? {} : { resultRef }),
    ...(error === undefined ? {} : { error }),
    ...(settledAt === undefined ? {} : { settledAt }),
    ...(extensions === undefined ? {} : { extensions }),
  };
}

export function validateOperationLookupInto(
  context: ValidationContext,
  value: unknown,
  path: string,
): OperationLookup | undefined {
  const record = readRecord(context, value, path);
  if (!record) return undefined;
  const state = readStringField(context, record, "state", path, {
    required: true,
    minLength: 1,
    maxLength: 32,
  });
  if (state === "not_seen") {
    checkObjectKeys(context, record, path, ["operationId", "state", "safeToResendSameOperationId"], []);
    const operationId = readStringField(context, record, "operationId", path, {
      required: true,
      minLength: 36,
      maxLength: 36,
      pattern: UUID_PATTERN,
    });
    const safe = readBooleanField(context, record, "safeToResendSameOperationId", path, true);
    if (safe === false) {
      addIssue(context, childPath(path, "safeToResendSameOperationId"), "protocol_invariant", "not_seen operations must allow one same-ID send");
    }
    return operationId !== undefined && safe === true
      ? { operationId, state: "not_seen", safeToResendSameOperationId: true }
      : undefined;
  }
  return validateOperationReceiptInto(context, record, path);
}

export function validateSubscribeParamsInto(
  context: ValidationContext,
  value: unknown,
  path: string,
): SubscribeParams | undefined {
  const record = readRecord(context, value, path);
  if (!record) return undefined;
  checkObjectKeys(context, record, path, ["topic"], ["target", "fromCursor", "pageLimit"]);
  const topic = readStringField(context, record, "topic", path, {
    required: true,
    minLength: 3,
    maxLength: MAX_TOPIC_LENGTH,
    pattern: NAMESPACED_NAME_PATTERN,
  });
  const target = readOptionalResourceRefField(context, record, "target", path);
  const fromCursor = hasOwn(record, "fromCursor")
    ? validateStreamCursorValue(context, record.fromCursor, childPath(path, "fromCursor"))
    : undefined;
  const pageLimit = readIntegerField(context, record, "pageLimit", path, {
    required: false,
    min: 1,
    max: 200,
  });
  if (topic === undefined) return undefined;
  return {
    topic,
    ...(target === undefined ? {} : { target }),
    ...(fromCursor === undefined ? {} : { fromCursor }),
    ...(pageLimit === undefined ? {} : { pageLimit }),
  };
}

export function validateSubscribeResultInto(
  context: ValidationContext,
  value: unknown,
  path: string,
): SubscribeResult | undefined {
  const record = readRecord(context, value, path);
  if (!record) return undefined;
  checkObjectKeys(context, record, path, ["subscriptionId", "topic", "mode"], ["cursor"]);
  const subscriptionId = readStringField(context, record, "subscriptionId", path, {
    required: true,
    minLength: 36,
    maxLength: 36,
    pattern: UUID_PATTERN,
  });
  const topic = readStringField(context, record, "topic", path, {
    required: true,
    minLength: 3,
    maxLength: MAX_TOPIC_LENGTH,
    pattern: NAMESPACED_NAME_PATTERN,
  });
  const mode = readStringField(context, record, "mode", path, {
    required: true,
    minLength: 1,
    maxLength: 32,
  });
  if (mode !== undefined && mode !== "snapshot_first" && mode !== "replay_then_live") {
    addIssue(context, childPath(path, "mode"), "invalid_value", "Unknown subscription mode");
  }
  const cursor = hasOwn(record, "cursor")
    ? validateStreamCursorValue(context, record.cursor, childPath(path, "cursor"))
    : undefined;
  if (
    subscriptionId === undefined ||
    topic === undefined ||
    mode === undefined ||
    (mode !== "snapshot_first" && mode !== "replay_then_live")
  ) {
    return undefined;
  }
  return {
    subscriptionId,
    topic,
    mode,
    ...(cursor === undefined ? {} : { cursor }),
  };
}
