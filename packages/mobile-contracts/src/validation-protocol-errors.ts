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


export function validateProtocolErrorValue(
  context: ValidationContext,
  value: unknown,
  path: string,
): ProtocolError | undefined {
  const record = readRecord(context, value, path);
  if (!record) return undefined;
  checkObjectKeys(
    context,
    record,
    path,
    ["code", "messageKey", "safeToRetrySameOperation"],
    ["detail", "operationId", "resource", "retryAfterMs", "extensions"],
  );
  const code = readStringField(context, record, "code", path, {
    required: true,
    minLength: 1,
    maxLength: 128,
  });
  if (code !== undefined && !isProtocolErrorCode(code)) {
    addIssue(context, childPath(path, "code"), "invalid_value", "Unknown protocol error code");
  }
  const messageKey = readStringField(context, record, "messageKey", path, {
    required: true,
    minLength: 1,
    maxLength: 128,
    pattern: MESSAGE_KEY_PATTERN,
  });
  const detail = readStringField(context, record, "detail", path, {
    required: false,
    minLength: 0,
    maxLength: MAX_ERROR_DETAIL_LENGTH,
  });
  const operationId = readStringField(context, record, "operationId", path, {
    required: false,
    minLength: 36,
    maxLength: 36,
    pattern: UUID_PATTERN,
  });
  const resource = readOptionalResourceRefField(context, record, "resource", path);
  const safe = readBooleanField(context, record, "safeToRetrySameOperation", path, true);
  const retryAfterMs = readIntegerField(context, record, "retryAfterMs", path, {
    required: false,
    min: 0,
    max: 2_147_483_647,
  });
  const extensions = readExtensionsField(context, record, path);
  if (code === undefined || !isProtocolErrorCode(code) || messageKey === undefined || safe === undefined) {
    return undefined;
  }
  return {
    code: code as ProtocolErrorCode,
    messageKey,
    safeToRetrySameOperation: safe,
    ...(detail === undefined ? {} : { detail }),
    ...(operationId === undefined ? {} : { operationId }),
    ...(resource === undefined ? {} : { resource }),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    ...(extensions === undefined ? {} : { extensions }),
  };
}
