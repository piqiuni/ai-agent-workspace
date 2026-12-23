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

const PLATFORMS = new Set(["ios", "android"]);

function validateStringArray(
  context: ValidationContext,
  value: unknown,
  path: string,
  options: { maxItems: number; maxLength: number; pattern?: RegExp },
): string[] | undefined {
  if (!Array.isArray(value)) {
    addIssue(context, path, "expected_array", "Expected an array");
    return undefined;
  }
  if (value.length > options.maxItems) {
    addIssue(context, path, "out_of_range", "Array exceeds the contract limit");
    return undefined;
  }
  const result: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const item = value[index];
    if (
      typeof item !== "string" ||
      item.length < 1 ||
      item.length > options.maxLength ||
      (options.pattern !== undefined && !options.pattern.test(item))
    ) {
      addIssue(context, childPath(path, index), "invalid_value", "Invalid string array item");
      continue;
    }
    result.push(item);
  }
  return result.length === value.length ? result : undefined;
}

function validateClientIdentity(
  context: ValidationContext,
  value: unknown,
  path: string,
): ClientIdentity | undefined {
  const record = readRecord(context, value, path);
  if (!record) return undefined;
  checkObjectKeys(context, record, path, ["platform", "appVersion"], ["locale"]);
  const platform = readStringField(context, record, "platform", path, {
    required: true,
    minLength: 1,
    maxLength: 16,
  });
  if (platform !== undefined && !PLATFORMS.has(platform)) {
    addIssue(context, childPath(path, "platform"), "invalid_value", "Platform must be ios or android");
  }
  const appVersion = readStringField(context, record, "appVersion", path, {
    required: true,
    minLength: 1,
    maxLength: MAX_VERSION_STRING_LENGTH,
    forbidControl: true,
  });
  const locale = readStringField(context, record, "locale", path, {
    required: false,
    minLength: 2,
    maxLength: MAX_LOCALE_LENGTH,
    pattern: /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/,
  });
  if (platform === undefined || !PLATFORMS.has(platform) || appVersion === undefined) {
    return undefined;
  }
  return {
    platform: platform as ClientIdentity["platform"],
    appVersion,
    ...(locale === undefined ? {} : { locale }),
  };
}

function validateHelloInto(
  context: ValidationContext,
  value: unknown,
  path: string,
): Hello | undefined {
  const record = readRecord(context, value, path);
  if (!record) return undefined;
  checkObjectKeys(
    context,
    record,
    path,
    ["v", "type", "clientRequestId", "protocolVersions", "client"],
    ["extensions"],
  );
  if (!readVersionAndType(context, record, path)) return undefined;
  if (record.type !== "hello") {
    addIssue(context, childPath(path, "type"), "invalid_value", "Expected type 'hello'");
  }
  const clientRequestId = readStringField(context, record, "clientRequestId", path, {
    required: true,
    minLength: 36,
    maxLength: 36,
    pattern: UUID_PATTERN,
  });
  let protocolVersions: number[] | undefined;
  if (!hasOwn(record, "protocolVersions")) {
    addIssue(context, childPath(path, "protocolVersions"), "missing_field", "Missing required field");
  } else if (!Array.isArray(record.protocolVersions) || record.protocolVersions.length === 0) {
    addIssue(context, childPath(path, "protocolVersions"), "expected_array", "Expected a non-empty array");
  } else {
    const versions = new Set<number>();
    let valid = record.protocolVersions.length <= 32;
    for (let index = 0; index < record.protocolVersions.length; index += 1) {
      const candidate = record.protocolVersions[index];
      if (
        typeof candidate !== "number" ||
        !Number.isSafeInteger(candidate) ||
        candidate < 1 ||
        versions.has(candidate)
      ) {
        addIssue(context, childPath(childPath(path, "protocolVersions"), index), "invalid_value", "Invalid or duplicate version");
        valid = false;
        continue;
      }
      versions.add(candidate);
    }
    if (!valid) valid = false;
    if (valid) protocolVersions = [...versions];
    else if (record.protocolVersions.length > 32) {
      addIssue(context, childPath(path, "protocolVersions"), "out_of_range", "Too many protocol versions");
    }
  }
  const client = validateClientIdentity(context, record.client, childPath(path, "client"));
  const extensions = readExtensionsField(context, record, path);
  if (
    record.type !== "hello" ||
    clientRequestId === undefined ||
    protocolVersions === undefined ||
    client === undefined
  ) {
    return undefined;
  }
  return {
    v: 1,
    type: "hello",
    clientRequestId,
    protocolVersions,
    client,
    ...(extensions === undefined ? {} : { extensions }),
  };
}

function validateProtocolLimits(
  context: ValidationContext,
  value: unknown,
  path: string,
): ProtocolLimits | undefined {
  const record = readRecord(context, value, path);
  if (!record) return undefined;
  checkObjectKeys(context, record, path, PROTOCOL_LIMIT_KEYS, []);
  const values: Partial<Record<keyof ProtocolLimits, number>> = {};
  let valid = true;
  for (const key of PROTOCOL_LIMIT_KEYS) {
    const parsed = readIntegerField(context, record, key, path, {
      required: true,
      min: 1,
      max: HARD_PROTOCOL_LIMITS[key],
    });
    if (parsed === undefined) valid = false;
    else values[key] = parsed;
  }
  return valid
    ? {
        maxControlBytes: values.maxControlBytes!,
        maxSnapshotPageBytes: values.maxSnapshotPageBytes!,
        maxBinaryFrameBytes: values.maxBinaryFrameBytes!,
        maxInFlightRequests: values.maxInFlightRequests!,
        maxSubscriptions: values.maxSubscriptions!,
        maxUnackedEvents: values.maxUnackedEvents!,
        maxReplayEvents: values.maxReplayEvents!,
        maxReplayBytes: values.maxReplayBytes!,
      }
    : undefined;
}

function validateWelcomeInto(
  context: ValidationContext,
  value: unknown,
  path: string,
): Welcome | undefined {
  const record = readRecord(context, value, path);
  if (!record) return undefined;
  checkObjectKeys(
    context,
    record,
    path,
    ["v", "type", "replyTo", "protocolVersion", "connectionId", "connectionEpoch", "gatewayVersion", "protocolFeatures", "capabilitySetDigest", "limits"],
    ["extensions"],
  );
  if (!readVersionAndType(context, record, path)) return undefined;
  if (record.type !== "welcome") {
    addIssue(context, childPath(path, "type"), "invalid_value", "Expected type 'welcome'");
  }
  const replyTo = readStringField(context, record, "replyTo", path, {
    required: true,
    minLength: 36,
    maxLength: 36,
    pattern: UUID_PATTERN,
  });
  const protocolVersion = readIntegerField(context, record, "protocolVersion", path, {
    required: true,
    min: 1,
    max: 1,
  });
  const connectionId = readStringField(context, record, "connectionId", path, {
    required: true,
    minLength: 36,
    maxLength: 36,
    pattern: UUID_PATTERN,
  });
  const connectionEpoch = readStringField(context, record, "connectionEpoch", path, {
    required: true,
    minLength: 1,
    maxLength: 128,
    forbidControl: true,
  });
  const gatewayVersion = readStringField(context, record, "gatewayVersion", path, {
    required: true,
    minLength: 1,
    maxLength: MAX_VERSION_STRING_LENGTH,
    forbidControl: true,
  });
  const protocolFeatures = hasOwn(record, "protocolFeatures")
    ? validateStringArray(context, record.protocolFeatures, childPath(path, "protocolFeatures"), {
        maxItems: 128,
        maxLength: 128,
        pattern: NAMESPACED_NAME_PATTERN,
      })
    : (addIssue(context, childPath(path, "protocolFeatures"), "missing_field", "Missing required field"), undefined);
  const capabilitySetDigest = readStringField(context, record, "capabilitySetDigest", path, {
    required: true,
    minLength: 1,
    maxLength: MAX_DIGEST_LENGTH,
    forbidControl: true,
  });
  const limits = validateProtocolLimits(context, record.limits, childPath(path, "limits"));
  const extensions = readExtensionsField(context, record, path);
  if (
    record.type !== "welcome" ||
    replyTo === undefined ||
    protocolVersion !== 1 ||
    connectionId === undefined ||
    connectionEpoch === undefined ||
    gatewayVersion === undefined ||
    protocolFeatures === undefined ||
    capabilitySetDigest === undefined ||
    limits === undefined
  ) {
    return undefined;
  }
  return {
    v: 1,
    type: "welcome",
    replyTo,
    protocolVersion: 1,
    connectionId,
    connectionEpoch,
    gatewayVersion,
    protocolFeatures,
    capabilitySetDigest,
    limits,
    ...(extensions === undefined ? {} : { extensions }),
  };
}


import { validateCapabilityMethodInto, validateCapabilityDescriptorInto, validateCapabilityListPageInto } from "./validation-capabilities.js";
import { validateProtocolErrorValue } from "./validation-protocol-errors.js";
import {
  validateRequestInto,
  validateResponseInto,
  validateTerminalSignalInto,
} from "./validation-messages.js";
import { validateStreamCursorValue, validateStreamEventInto, validateStreamAckInto } from "./validation-stream.js";
import { validateOperationReceiptInto, validateOperationLookupInto, validateSubscribeParamsInto, validateSubscribeResultInto } from "./validation-operations.js";
import { readVersionAndType } from "./validation-version.js";

function publicValidate<T>(
  value: unknown,
  options: ValidationOptions | undefined,
  validator: (context: ValidationContext, value: unknown, path: string) => T | undefined,
): ValidationResult<T> {
  const context = createValidationContext(options);
  const parsed = validator(context, value, "$");
  return finishValidation(context, parsed);
}

function parseOrThrow<T>(result: ValidationResult<T>, name: string): T {
  if (result.ok) return result.value;
  throw new MobileProtocolContractError(`${name} failed validation`, result.issues);
}

export function validateHello(value: unknown, options?: ValidationOptions): ValidationResult<Hello> {
  return publicValidate(value, options, validateHelloInto);
}
export function parseHello(value: unknown, options?: ValidationOptions): Hello {
  return parseOrThrow(validateHello(value, options), "hello");
}
export function isHello(value: unknown): value is Hello {
  return validateHello(value).ok;
}

export function validateWelcome(value: unknown, options?: ValidationOptions): ValidationResult<Welcome> {
  return publicValidate(value, options, validateWelcomeInto);
}
export function parseWelcome(value: unknown, options?: ValidationOptions): Welcome {
  return parseOrThrow(validateWelcome(value, options), "welcome");
}
export function isWelcome(value: unknown): value is Welcome {
  return validateWelcome(value).ok;
}

export function validateCapabilityDescriptor(value: unknown, options?: ValidationOptions): ValidationResult<CapabilityDescriptor> {
  return publicValidate(value, options, validateCapabilityDescriptorInto);
}
export function validateCapabilityListPage(value: unknown, options?: ValidationOptions): ValidationResult<CapabilityListPage> {
  return publicValidate(value, options, validateCapabilityListPageInto);
}
export function validateCapabilityMethodDescriptor(value: unknown, options?: ValidationOptions): ValidationResult<CapabilityMethodDescriptor> {
  return publicValidate(value, options, validateCapabilityMethodInto);
}

export function validateProtocolError(value: unknown, options?: ValidationOptions): ValidationResult<ProtocolError> {
  return publicValidate(value, options, validateProtocolErrorValue);
}
export function validateRequest(value: unknown, options?: ValidationOptions): ValidationResult<Request> {
  return publicValidate(value, options, validateRequestInto);
}
export function parseRequest(value: unknown, options?: ValidationOptions): Request {
  return parseOrThrow(validateRequest(value, options), "request");
}
export function isRequest(value: unknown): value is Request {
  return validateRequest(value).ok;
}

export function validateResponse(value: unknown, options?: ValidationOptions): ValidationResult<Response> {
  return publicValidate(value, options, validateResponseInto);
}
export function parseResponse(value: unknown, options?: ValidationOptions): Response {
  return parseOrThrow(validateResponse(value, options), "response");
}
export function isResponse(value: unknown): value is Response {
  return validateResponse(value).ok;
}

export function validateOperationReceipt(value: unknown, options?: ValidationOptions): ValidationResult<OperationReceipt> {
  const context = createValidationContext(options);
  const record = readRecord(context, value, "$");
  const parsed = record ? validateOperationReceiptInto(context, record, "$") : undefined;
  return finishValidation(context, parsed);
}
export function validateOperationLookup(value: unknown, options?: ValidationOptions): ValidationResult<OperationLookup> {
  return publicValidate(value, options, validateOperationLookupInto);
}
export function validateStreamCursor(value: unknown, options?: ValidationOptions): ValidationResult<StreamCursor> {
  return publicValidate(value, options, validateStreamCursorValue);
}
export function validateSubscribeParams(value: unknown, options?: ValidationOptions): ValidationResult<SubscribeParams> {
  return publicValidate(value, options, validateSubscribeParamsInto);
}
export function validateSubscribeResult(value: unknown, options?: ValidationOptions): ValidationResult<SubscribeResult> {
  return publicValidate(value, options, validateSubscribeResultInto);
}
export function validateStreamEvent(value: unknown, options?: ValidationOptions): ValidationResult<StreamEvent> {
  return publicValidate(value, options, validateStreamEventInto);
}
export function parseStreamEvent(value: unknown, options?: ValidationOptions): StreamEvent {
  return parseOrThrow(validateStreamEvent(value, options), "stream event");
}
export function isStreamEvent(value: unknown): value is StreamEvent {
  return validateStreamEvent(value).ok;
}
export function validateStreamAck(value: unknown, options?: ValidationOptions): ValidationResult<StreamAck> {
  return publicValidate(value, options, validateStreamAckInto);
}

export function validateProtocolMessage(value: unknown, options?: ValidationOptions): ValidationResult<ProtocolMessage> {
  const context = createValidationContext(options);
  const record = readRecord(context, value, "$");
  if (!record) return finishValidation<ProtocolMessage>(context, undefined);
  if (!readVersionAndType(context, record, "$")) {
    return finishValidation<ProtocolMessage>(context, undefined);
  }
  const type = record.type;
  let parsed: ProtocolMessage | undefined;
  if (type === "hello") parsed = validateHelloInto(context, record, "$");
  else if (type === "welcome") parsed = validateWelcomeInto(context, record, "$");
  else if (type === "request") parsed = validateRequestInto(context, record, "$");
  else if (type === "response") parsed = validateResponseInto(context, record, "$");
  else if (type === "stream") parsed = validateStreamEventInto(context, record, "$");
  else if (type === "stream.ack") parsed = validateStreamAckInto(context, record, "$");
  else if (type === "terminal") parsed = validateTerminalSignalInto(context, record, "$");
  else {
    addIssue(context, "$.type", "unknown_message_type", "Unknown protocol message type");
  }
  return finishValidation(context, parsed);
}
export function parseProtocolMessage(value: unknown, options?: ValidationOptions): ProtocolMessage {
  return parseOrThrow(validateProtocolMessage(value, options), "protocol message");
}
export function isProtocolMessage(value: unknown): value is ProtocolMessage {
  return validateProtocolMessage(value).ok;
}

export interface MethodSelection {
  readonly capability: CapabilityDescriptor;
  readonly method: CapabilityMethodDescriptor;
}

export function findSupportedMethod(
  capabilities: readonly CapabilityDescriptor[],
  methodName: string,
): MethodSelection | undefined {
  for (const capability of capabilities) {
    if (capability.support !== "supported") continue;
    const method = capability.methods.find((candidate) => candidate.name === methodName);
    if (method) return { capability, method };
  }
  return undefined;
}

export function validateRequestForCapability(
  request: Request,
  capabilities: readonly CapabilityDescriptor[],
  options?: ValidationOptions,
): ValidationResult<Request> {
  const context = createValidationContext(options);
  const selection = findSupportedMethod(capabilities, request.method);
  if (!selection) {
    addIssue(context, "$.method", "unsupported_capability", "Method is not exposed by a supported capability");
    return finishValidation<Request>(context, undefined);
  }
  if (selection.method.safety === "operation" && request.operationId === undefined) {
    addIssue(context, "$.operationId", "missing_field", "Operation methods require operationId");
  } else if (selection.method.safety !== "operation" && request.operationId !== undefined) {
    addIssue(context, "$.operationId", "protocol_invariant", "Read and stream methods cannot carry operationId");
  }
  return finishValidation<Request>(context, context.issues.length === 0 ? request : undefined);
}

export function selectProtocolVersion(
  offeredVersions: readonly number[],
  supportedVersions: readonly number[] = [MOBILE_PROTOCOL_VERSION],
): number | null {
  const supported = new Set(
    supportedVersions.filter((version) => Number.isSafeInteger(version) && version > 0),
  );
  let selected: number | null = null;
  for (const version of offeredVersions) {
    if (!Number.isSafeInteger(version) || version <= 0 || !supported.has(version)) continue;
    if (selected === null || version > selected) selected = version;
  }
  return selected;
}

export function mayResendSameOperation(lookup: OperationLookup): boolean {
  return lookup.state === "not_seen" && lookup.safeToResendSameOperationId === true;
}

export function isOperationTerminal(state: OperationState | OperationLookup["state"]): boolean {
  return state === "accepted" || state === "completed" || state === "rejected" || state === "outcome_unknown";
}

export function isContiguousStreamCursor(
  previous: StreamCursor,
  next: StreamCursor,
): boolean {
  return previous.streamId === next.streamId &&
    previous.epoch === next.epoch &&
    next.seq === previous.seq + 1;
}

export function isBinaryTransferKind(value: unknown): value is BinaryTransferKind {
  return value === "upload" || value === "download";
}

export type { ValidationIssue };

export const DEFAULT_LIMITS = DEFAULT_PROTOCOL_LIMITS;
