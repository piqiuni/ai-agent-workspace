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


const SUPPORT_STATES = new Set(["supported", "unsupported", "unknown"]);
const SAFETY_STATES = new Set(["read", "stream", "operation"]);

export function validateCapabilityMethodInto(
  context: ValidationContext,
  value: unknown,
  path: string,
): CapabilityMethodDescriptor | undefined {
  const record = readRecord(context, value, path);
  if (!record) return undefined;
  checkObjectKeys(context, record, path, ["name", "revision", "safety"], []);
  const name = readStringField(context, record, "name", path, {
    required: true,
    minLength: 3,
    maxLength: MAX_METHOD_LENGTH,
    pattern: NAMESPACED_NAME_PATTERN,
  });
  const revision = readIntegerField(context, record, "revision", path, {
    required: true,
    min: 1,
    max: Number.MAX_SAFE_INTEGER,
  });
  const safety = readStringField(context, record, "safety", path, {
    required: true,
    minLength: 1,
    maxLength: 16,
  });
  if (safety !== undefined && !SAFETY_STATES.has(safety)) {
    addIssue(context, childPath(path, "safety"), "invalid_value", "Unknown method safety");
  }
  if (
    name === undefined ||
    revision === undefined ||
    safety === undefined ||
    !SAFETY_STATES.has(safety)
  ) {
    return undefined;
  }
  return {
    name,
    revision,
    safety: safety as CapabilityMethodDescriptor["safety"],
  };
}

export function validateCapabilityDescriptorInto(
  context: ValidationContext,
  value: unknown,
  path: string,
): CapabilityDescriptor | undefined {
  const record = readRecord(context, value, path);
  if (!record) return undefined;
  checkObjectKeys(context, record, path, ["id", "revision", "support", "methods"], ["extensions"]);
  const id = readStringField(context, record, "id", path, {
    required: true,
    minLength: 3,
    maxLength: MAX_METHOD_LENGTH,
    pattern: NAMESPACED_NAME_PATTERN,
  });
  const revision = readIntegerField(context, record, "revision", path, {
    required: true,
    min: 1,
    max: Number.MAX_SAFE_INTEGER,
  });
  const support = readStringField(context, record, "support", path, {
    required: true,
    minLength: 1,
    maxLength: 16,
  });
  if (support !== undefined && !SUPPORT_STATES.has(support)) {
    addIssue(context, childPath(path, "support"), "invalid_value", "Unknown capability support state");
  }
  const methods: CapabilityMethodDescriptor[] = [];
  let methodsValid = true;
  if (!Array.isArray(record.methods) || record.methods.length > 256) {
    addIssue(context, childPath(path, "methods"), Array.isArray(record.methods) ? "out_of_range" : "expected_array", "Expected a bounded methods array");
    methodsValid = false;
  } else {
    const seen = new Set<string>();
    for (let index = 0; index < record.methods.length; index += 1) {
      const method = validateCapabilityMethodInto(context, record.methods[index], childPath(childPath(path, "methods"), index));
      if (!method) {
        methodsValid = false;
        continue;
      }
      if (seen.has(method.name)) {
        addIssue(context, childPath(childPath(path, "methods"), index), "protocol_invariant", `Duplicate method '${method.name}'`);
        methodsValid = false;
        continue;
      }
      seen.add(method.name);
      methods.push(method);
    }
  }
  const extensions = readExtensionsField(context, record, path);
  if (
    id === undefined ||
    revision === undefined ||
    support === undefined ||
    !SUPPORT_STATES.has(support) ||
    !methodsValid
  ) {
    return undefined;
  }
  return {
    id,
    revision,
    support: support as CapabilityDescriptor["support"],
    methods,
    ...(extensions === undefined ? {} : { extensions }),
  };
}

export function validateCapabilityListPageInto(
  context: ValidationContext,
  value: unknown,
  path: string,
): CapabilityListPage | undefined {
  const record = readRecord(context, value, path);
  if (!record) return undefined;
  checkObjectKeys(context, record, path, ["capabilities", "capabilitySetDigest"], ["nextPageToken", "extensions"]);
  const capabilities: CapabilityDescriptor[] = [];
  let capabilitiesValid = true;
  if (!Array.isArray(record.capabilities) || record.capabilities.length > 256) {
    addIssue(context, childPath(path, "capabilities"), Array.isArray(record.capabilities) ? "out_of_range" : "expected_array", "Expected a bounded capabilities array");
    capabilitiesValid = false;
  } else {
    const seen = new Set<string>();
    for (let index = 0; index < record.capabilities.length; index += 1) {
      const descriptor = validateCapabilityDescriptorInto(context, record.capabilities[index], childPath(childPath(path, "capabilities"), index));
      if (!descriptor) {
        capabilitiesValid = false;
        continue;
      }
      if (seen.has(descriptor.id)) {
        addIssue(context, childPath(childPath(path, "capabilities"), index), "protocol_invariant", `Duplicate capability '${descriptor.id}'`);
        capabilitiesValid = false;
        continue;
      }
      seen.add(descriptor.id);
      capabilities.push(descriptor);
    }
  }
  const digest = readStringField(context, record, "capabilitySetDigest", path, {
    required: true,
    minLength: 1,
    maxLength: MAX_DIGEST_LENGTH,
    forbidControl: true,
  });
  const nextPageToken = readStringField(context, record, "nextPageToken", path, {
    required: false,
    minLength: 1,
    maxLength: 1024,
    forbidControl: true,
  });
  const extensions = readExtensionsField(context, record, path);
  if (!capabilitiesValid || digest === undefined) return undefined;
  return {
    capabilities,
    capabilitySetDigest: digest,
    ...(nextPageToken === undefined ? {} : { nextPageToken }),
    ...(extensions === undefined ? {} : { extensions }),
  };
}
