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
import { readVersionAndType } from "./validation-version.js";

export type {
  ValidationOptions,
  ValidationResult,
} from "./validation-core.js";


const RESYNC_REASONS = new Set([
  "epoch_changed",
  "cursor_expired",
  "cursor_ahead",
  "buffer_overrun",
  "schema_changed",
  "server_reset",
]);

export function validateStreamCursorValue(
  context: ValidationContext,
  value: unknown,
  path: string,
): StreamCursor | undefined {
  const record = readRecord(context, value, path);
  if (!record) return undefined;
  checkObjectKeys(context, record, path, ["streamId", "epoch", "seq"], []);
  const streamId = readStringField(context, record, "streamId", path, {
    required: true,
    minLength: 1,
    maxLength: MAX_ID_LENGTH,
    forbidControl: true,
  });
  const epoch = readStringField(context, record, "epoch", path, {
    required: true,
    minLength: 1,
    maxLength: 128,
    forbidControl: true,
  });
  const seq = readIntegerField(context, record, "seq", path, {
    required: true,
    min: 1,
    max: Number.MAX_SAFE_INTEGER,
  });
  return streamId !== undefined && epoch !== undefined && seq !== undefined ? { streamId, epoch, seq } : undefined;
}

export function validateStreamEventPayload(
  context: ValidationContext,
  value: unknown,
  path: string,
): { payload: StreamEventPayload; ackRequired: boolean } | undefined {
  const record = readRecord(context, value, path);
  if (!record) return undefined;
  const kind = readStringField(context, record, "kind", path, {
    required: true,
    minLength: 1,
    maxLength: 32,
  });
  if (kind === "snapshot") {
    checkObjectKeys(context, record, path, ["kind", "page", "final", "cursor"], []);
    const page = readJsonField(context, record, "page", path, true);
    const final = readBooleanField(context, record, "final", path, true);
    const cursor = hasOwn(record, "cursor") ? validateStreamCursorValue(context, record.cursor, childPath(path, "cursor")) : (addIssue(context, childPath(path, "cursor"), "missing_field", "Missing required field"), undefined);
    if (page === undefined || final === undefined || cursor === undefined) return undefined;
    return { payload: { kind: "snapshot", page, final, cursor }, ackRequired: true };
  }
  if (kind === "delta") {
    checkObjectKeys(context, record, path, ["kind", "delta", "cursor"], []);
    const delta = readJsonField(context, record, "delta", path, true);
    const cursor = hasOwn(record, "cursor") ? validateStreamCursorValue(context, record.cursor, childPath(path, "cursor")) : (addIssue(context, childPath(path, "cursor"), "missing_field", "Missing required field"), undefined);
    if (delta === undefined || cursor === undefined) return undefined;
    return { payload: { kind: "delta", delta, cursor }, ackRequired: true };
  }
  if (kind === "resync_required") {
    checkObjectKeys(context, record, path, ["kind", "reason"], ["nextCursor"]);
    const reason = readStringField(context, record, "reason", path, {
      required: true,
      minLength: 1,
      maxLength: 64,
    });
    if (reason !== undefined && !RESYNC_REASONS.has(reason)) {
      addIssue(context, childPath(path, "reason"), "invalid_value", "Unknown resync reason");
    }
    const nextCursor = hasOwn(record, "nextCursor")
      ? validateStreamCursorValue(context, record.nextCursor, childPath(path, "nextCursor"))
      : undefined;
    if (reason === undefined || !RESYNC_REASONS.has(reason)) return undefined;
    return {
      payload: {
        kind: "resync_required",
        reason: reason as Extract<StreamEventPayload, { kind: "resync_required" }>["reason"],
        ...(nextCursor === undefined ? {} : { nextCursor }),
      },
      ackRequired: false,
    };
  }
  if (kind === "closed") {
    checkObjectKeys(context, record, path, ["kind", "reason"], []);
    const reason = readStringField(context, record, "reason", path, {
      required: true,
      minLength: 1,
      maxLength: MAX_ERROR_DETAIL_LENGTH,
      forbidControl: true,
    });
    if (reason === undefined) return undefined;
    return { payload: { kind: "closed", reason }, ackRequired: false };
  }
  addIssue(context, childPath(path, "kind"), "invalid_value", "Unknown stream event kind");
  return undefined;
}

export function validateStreamEventInto(
  context: ValidationContext,
  value: unknown,
  path: string,
): StreamEvent | undefined {
  const record = readRecord(context, value, path);
  if (!record) return undefined;
  checkObjectKeys(context, record, path, ["v", "type", "subscriptionId", "topic", "event", "ackRequired"], ["extensions"]);
  if (!readVersionAndType(context, record, path)) return undefined;
  if (record.type !== "stream") {
    addIssue(context, childPath(path, "type"), "invalid_value", "Expected type 'stream'");
  }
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
  const eventRecord = hasOwn(record, "event") ? readRecord(context, record.event, childPath(path, "event")) : (addIssue(context, childPath(path, "event"), "missing_field", "Missing required field"), undefined);
  const eventResult = eventRecord
    ? validateStreamEventPayload(context, eventRecord, childPath(path, "event"))
    : undefined;
  const ackRequired = readBooleanField(context, record, "ackRequired", path, true);
  if (
    ackRequired !== undefined &&
    eventResult !== undefined &&
    ackRequired !== eventResult.ackRequired
  ) {
    addIssue(context, childPath(path, "ackRequired"), "protocol_invariant", "ackRequired does not match stream event kind");
  }
  const extensions = readExtensionsField(context, record, path);
  if (
    record.type !== "stream" ||
    subscriptionId === undefined ||
    topic === undefined ||
    eventResult === undefined ||
    ackRequired === undefined ||
    ackRequired !== eventResult.ackRequired
  ) {
    return undefined;
  }
  return {
    v: 1,
    type: "stream",
    subscriptionId,
    topic,
    event: eventResult.payload,
    ackRequired,
    ...(extensions === undefined ? {} : { extensions }),
  };
}

export function validateStreamAckInto(
  context: ValidationContext,
  value: unknown,
  path: string,
): StreamAck | undefined {
  const record = readRecord(context, value, path);
  if (!record) return undefined;
  checkObjectKeys(context, record, path, ["v", "type", "subscriptionId", "cursor"], ["extensions"]);
  if (!readVersionAndType(context, record, path)) return undefined;
  if (record.type !== "stream.ack") {
    addIssue(context, childPath(path, "type"), "invalid_value", "Expected type 'stream.ack'");
  }
  const subscriptionId = readStringField(context, record, "subscriptionId", path, {
    required: true,
    minLength: 36,
    maxLength: 36,
    pattern: UUID_PATTERN,
  });
  const cursor = hasOwn(record, "cursor") ? validateStreamCursorValue(context, record.cursor, childPath(path, "cursor")) : (addIssue(context, childPath(path, "cursor"), "missing_field", "Missing required field"), undefined);
  const extensions = readExtensionsField(context, record, path);
  if (record.type !== "stream.ack" || subscriptionId === undefined || cursor === undefined) return undefined;
  return {
    v: 1,
    type: "stream.ack",
    subscriptionId,
    cursor,
    ...(extensions === undefined ? {} : { extensions }),
  };
}
