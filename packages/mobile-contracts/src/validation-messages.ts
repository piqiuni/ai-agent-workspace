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
  type TerminalSignal,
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
import { readVersionAndType } from "./validation-version.js";

export function validateRequestInto(
  context: ValidationContext,
  value: unknown,
  path: string,
): Request | undefined {
  const record = readRecord(context, value, path);
  if (!record) return undefined;
  checkObjectKeys(context, record, path, ["v", "type", "requestId", "method", "params"], ["operationId", "extensions"]);
  if (!readVersionAndType(context, record, path)) return undefined;
  if (record.type !== "request") {
    addIssue(context, childPath(path, "type"), "invalid_value", "Expected type 'request'");
  }
  const requestId = readStringField(context, record, "requestId", path, {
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
  const params = readJsonObjectField(context, record, "params", path);
  const operationId = readStringField(context, record, "operationId", path, {
    required: false,
    minLength: 36,
    maxLength: 36,
    pattern: UUID_PATTERN,
  });
  const extensions = readExtensionsField(context, record, path);
  if (record.type !== "request" || requestId === undefined || method === undefined || params === undefined) {
    return undefined;
  }
  return {
    v: 1,
    type: "request",
    requestId,
    method,
    params,
    ...(operationId === undefined ? {} : { operationId }),
    ...(extensions === undefined ? {} : { extensions }),
  };
}

export function validateResponseInto(
  context: ValidationContext,
  value: unknown,
  path: string,
): Response | undefined {
  const record = readRecord(context, value, path);
  if (!record) return undefined;
  checkObjectKeys(
    context,
    record,
    path,
    ["v", "type", "replyTo", "ok"],
    ["result", "error", "extensions"],
  );
  if (!readVersionAndType(context, record, path)) return undefined;
  if (record.type !== "response") {
    addIssue(context, childPath(path, "type"), "invalid_value", "Expected type 'response'");
  }
  const replyTo = readStringField(context, record, "replyTo", path, {
    required: true,
    minLength: 36,
    maxLength: 36,
    pattern: UUID_PATTERN,
  });
  const ok = readBooleanField(context, record, "ok", path, true);
  const extensions = readExtensionsField(context, record, path);
  if (record.type !== "response" || replyTo === undefined || ok === undefined) return undefined;

  if (ok) {
    if (hasOwn(record, "error")) {
      addIssue(context, childPath(path, "error"), "invalid_value", "Success response cannot contain error");
    }
    const result = readJsonField(context, record, "result", path, true);
    if (result === undefined) return undefined;
    return {
      v: 1,
      type: "response",
      replyTo,
      ok: true,
      result,
      ...(extensions === undefined ? {} : { extensions }),
    } satisfies SuccessResponse;
  }

  if (hasOwn(record, "result")) {
    addIssue(context, childPath(path, "result"), "invalid_value", "Error response cannot contain result");
  }
  if (!hasOwn(record, "error")) {
    addIssue(context, childPath(path, "error"), "missing_field", "Error response requires error");
    return undefined;
  }
  const error = validateProtocolErrorValue(context, record.error, childPath(path, "error"));
  if (error === undefined) return undefined;
  return {
    v: 1,
    type: "response",
    replyTo,
    ok: false,
    error,
    ...(extensions === undefined ? {} : { extensions }),
  };
}

export function validateTerminalSignalInto(
  context: ValidationContext,
  value: unknown,
  path: string,
): TerminalSignal | undefined {
  const record = readRecord(context, value, path);
  if (!record) return undefined;
  checkObjectKeys(
    context,
    record,
    path,
    [
      "v",
      "type",
      "reason",
      "closeCode",
      "messageKey",
      "safeToRetrySameOperation",
    ],
    [],
  );
  if (!readVersionAndType(context, record, path)) return undefined;
  if (
    record.type !== "terminal" ||
    record.reason !== "authorization_revoked" ||
    record.closeCode !== 4012 ||
    record.messageKey !== "mobile.error.authorization_revoked" ||
    record.safeToRetrySameOperation !== false
  ) {
    addIssue(context, path, "invalid_value", "Invalid terminal signal");
    return undefined;
  }
  return record as unknown as TerminalSignal;
}
