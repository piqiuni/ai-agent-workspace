import { ModelGatewayError, type ModelGatewayErrorCode } from "./errors.js";
import {
  CAPABILITY_STATES,
  DEFAULT_MODEL_ENDPOINT_TIMEOUTS,
  MODEL_AUTH_MODES,
  MODEL_CAPABILITIES,
  MODEL_NETWORK_CLASSES,
  MODEL_PROTOCOLS,
  MODEL_TIMEOUT_BOUNDS,
  type CapabilityState,
  type ClearModelCredentialInput,
  type CreateModelEndpointInput,
  type DeleteModelEndpointInput,
  type ModelAuthMode,
  type ModelCapabilities,
  type ModelCapability,
  type ModelDescriptor,
  type ModelEndpointListOptions,
  type ModelEndpointTimeouts,
  type ModelNetworkClass,
  type ModelProtocol,
  type SetModelCredentialInput,
  type UpdateModelEndpointInput,
} from "./types.js";

const CREATE_KEYS = new Set([
  "displayName",
  "protocol",
  "baseUrl",
  "networkClass",
  "authMode",
  "credential",
  "providerAccountId",
  "enabled",
  "models",
  "timeouts",
]);
const UPDATE_KEYS = new Set([
  "expectedRevision",
  "displayName",
  "protocol",
  "baseUrl",
  "networkClass",
  "authMode",
  "providerAccountId",
  "enabled",
  "models",
  "timeouts",
]);
const DESCRIPTOR_KEYS = new Set([
  "modelId",
  "source",
  "capabilities",
  "observedAt",
  "observedEndpointRevision",
]);
const TIMEOUT_KEYS = new Set(Object.keys(MODEL_TIMEOUT_BOUNDS));
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const PROVIDER_ACCOUNT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const MAX_MODELS = 200;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertAllowedKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  code: "invalid_request" | "invalid_models" | "invalid_timeout" | "invalid_list_options",
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new ModelGatewayError(400, code, "Request contains an unsupported field");
    }
  }
}

function assertPositiveRevision(value: unknown, code: "invalid_request"): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new ModelGatewayError(400, code, "Revision must be a positive integer");
  }
  return value;
}

export function isModelProtocol(value: unknown): value is ModelProtocol {
  return typeof value === "string" && (MODEL_PROTOCOLS as readonly string[]).includes(value);
}

export function isModelAuthMode(value: unknown): value is ModelAuthMode {
  return typeof value === "string" && (MODEL_AUTH_MODES as readonly string[]).includes(value);
}

export function isModelNetworkClass(value: unknown): value is ModelNetworkClass {
  return (
    typeof value === "string" && (MODEL_NETWORK_CLASSES as readonly string[]).includes(value)
  );
}

export function normalizeDisplayName(value: unknown): string {
  if (typeof value !== "string") {
    throw new ModelGatewayError(400, "invalid_display_name", "Display name must be text");
  }
  const normalized = value.trim().normalize("NFC");
  if (!normalized || normalized.length > 120 || CONTROL_CHAR_RE.test(normalized)) {
    throw new ModelGatewayError(
      400,
      "invalid_display_name",
      "Display name must contain 1-120 visible characters",
    );
  }
  return normalized;
}

export function normalizeUserId(value: unknown): string {
  if (typeof value !== "string") {
    throw new ModelGatewayError(400, "invalid_user_id", "Invalid user identity");
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 200 || CONTROL_CHAR_RE.test(trimmed)) {
    throw new ModelGatewayError(400, "invalid_user_id", "Invalid user identity");
  }
  return trimmed;
}

export function normalizeEndpointId(value: unknown): string {
  if (typeof value !== "string") {
    throw new ModelGatewayError(400, "invalid_endpoint_id", "Invalid endpoint identity");
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 200 || CONTROL_CHAR_RE.test(trimmed)) {
    throw new ModelGatewayError(400, "invalid_endpoint_id", "Invalid endpoint identity");
  }
  return trimmed;
}

export function normalizeProviderAccountId(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string") {
    throw new ModelGatewayError(
      400,
      "invalid_provider_account" as ModelGatewayErrorCode,
      "Provider account ID must be text or null",
    );
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("..") || !PROVIDER_ACCOUNT_ID_RE.test(trimmed)) {
    throw new ModelGatewayError(
      400,
      "invalid_provider_account" as ModelGatewayErrorCode,
      "Provider account ID is invalid",
    );
  }
  return trimmed;
}

export function normalizeProtocol(value: unknown): ModelProtocol {
  if (!isModelProtocol(value)) {
    throw new ModelGatewayError(400, "invalid_protocol", "Unsupported model protocol");
  }
  return value;
}

export function normalizeAuthMode(value: unknown): ModelAuthMode {
  if (!isModelAuthMode(value)) {
    throw new ModelGatewayError(400, "invalid_auth_mode", "Unsupported model authentication mode");
  }
  return value;
}

export function normalizeNetworkClass(value: unknown): ModelNetworkClass {
  if (!isModelNetworkClass(value)) {
    throw new ModelGatewayError(400, "invalid_network_class", "Unsupported endpoint network class");
  }
  return value;
}

function normalizeCapabilities(value: unknown): ModelCapabilities {
  const result = Object.fromEntries(
    MODEL_CAPABILITIES.map((capability) => [capability, "unknown"]),
  ) as ModelCapabilities;
  if (value === undefined) return result;
  if (!isRecord(value)) {
    throw new ModelGatewayError(400, "invalid_models", "Model capabilities must be an object");
  }
  for (const key of Object.keys(value)) {
    if (!(MODEL_CAPABILITIES as readonly string[]).includes(key)) {
      throw new ModelGatewayError(400, "invalid_models", "Model contains an unknown capability");
    }
    const state = value[key];
    if (typeof state !== "string" || !(CAPABILITY_STATES as readonly string[]).includes(state)) {
      throw new ModelGatewayError(400, "invalid_models", "Invalid model capability state");
    }
    result[key as ModelCapability] = state as CapabilityState;
  }
  return result;
}

export function normalizeModelDescriptors(value: unknown): ModelDescriptor[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_MODELS) {
    throw new ModelGatewayError(400, "invalid_models", "Models must be a bounded array");
  }
  const seen = new Set<string>();
  const normalized: ModelDescriptor[] = [];
  for (const raw of value) {
    if (!isRecord(raw)) {
      throw new ModelGatewayError(400, "invalid_models", "Each model must be an object");
    }
    assertAllowedKeys(raw, DESCRIPTOR_KEYS, "invalid_models");
    if (typeof raw.modelId !== "string") {
      throw new ModelGatewayError(400, "invalid_models", "Model ID is required");
    }
    const modelId = raw.modelId.trim();
    if (!modelId || modelId.length > 200 || CONTROL_CHAR_RE.test(modelId)) {
      throw new ModelGatewayError(400, "invalid_models", "Model ID is invalid");
    }
    if (seen.has(modelId)) {
      throw new ModelGatewayError(400, "invalid_models", "Duplicate model ID");
    }
    seen.add(modelId);
    const source = raw.source ?? "manual";
    if (source !== "discovered" && source !== "manual") {
      throw new ModelGatewayError(400, "invalid_models", "Invalid model descriptor source");
    }
    const observedAt = raw.observedAt ?? null;
    if (
      observedAt !== null &&
      (typeof observedAt !== "number" || !Number.isSafeInteger(observedAt) || observedAt < 0)
    ) {
      throw new ModelGatewayError(400, "invalid_models", "Invalid model observation time");
    }
    const observedEndpointRevision = raw.observedEndpointRevision ?? null;
    if (
      observedEndpointRevision !== null &&
      (typeof observedEndpointRevision !== "number" ||
        !Number.isSafeInteger(observedEndpointRevision) ||
        observedEndpointRevision < 0)
    ) {
      throw new ModelGatewayError(400, "invalid_models", "Invalid model observation revision");
    }
    normalized.push({
      modelId,
      source,
      capabilities: normalizeCapabilities(raw.capabilities),
      observedAt,
      observedEndpointRevision,
    });
  }
  normalized.sort((left, right) => left.modelId.localeCompare(right.modelId));
  return normalized;
}

export function normalizeTimeoutPatch(value: unknown): Partial<ModelEndpointTimeouts> {
  if (value === undefined) return {};
  if (!isRecord(value)) {
    throw new ModelGatewayError(400, "invalid_timeout", "Timeout configuration must be an object");
  }
  assertAllowedKeys(value, TIMEOUT_KEYS, "invalid_timeout");
  const result: Partial<ModelEndpointTimeouts> = {};
  for (const [key, bounds] of Object.entries(MODEL_TIMEOUT_BOUNDS) as Array<
    [keyof ModelEndpointTimeouts, (typeof MODEL_TIMEOUT_BOUNDS)[keyof ModelEndpointTimeouts]]
  >) {
    const candidate = value[key];
    if (candidate === undefined) continue;
    if (
      typeof candidate !== "number" ||
      !Number.isSafeInteger(candidate) ||
      candidate < bounds.minMs ||
      candidate > bounds.maxMs
    ) {
      throw new ModelGatewayError(400, "invalid_timeout", "Timeout is outside the allowed range");
    }
    result[key] = candidate;
  }
  return result;
}

export function normalizeTimeouts(
  value: unknown,
  base: ModelEndpointTimeouts = DEFAULT_MODEL_ENDPOINT_TIMEOUTS,
): ModelEndpointTimeouts {
  if (value === undefined) return { ...base };
  return { ...base, ...normalizeTimeoutPatch(value) };
}

function normalizeBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    throw new ModelGatewayError(400, "invalid_request", `${field} must be a boolean`);
  }
  return value;
}

function normalizeBaseUrlInput(value: unknown): string {
  if (typeof value !== "string") {
    throw new ModelGatewayError(400, "invalid_base_url", "Base URL must be text");
  }
  return value;
}

export function validateCreateEndpointInput(input: unknown): CreateModelEndpointInput {
  if (!isRecord(input)) {
    throw new ModelGatewayError(400, "invalid_request", "Request body must be an object");
  }
  assertAllowedKeys(input, CREATE_KEYS, "invalid_request");
  const normalized: CreateModelEndpointInput = {
    displayName: normalizeDisplayName(input.displayName),
    protocol: normalizeProtocol(input.protocol),
    baseUrl: normalizeBaseUrlInput(input.baseUrl),
    networkClass: normalizeNetworkClass(input.networkClass),
    authMode: normalizeAuthMode(input.authMode),
  };
  if (input.credential !== undefined) {
    if (typeof input.credential !== "string") {
      throw new ModelGatewayError(400, "invalid_credential", "Credential must be text");
    }
    normalized.credential = input.credential;
  }
  if (input.providerAccountId !== undefined) {
    normalized.providerAccountId = normalizeProviderAccountId(input.providerAccountId);
  }
  if (input.enabled !== undefined) {
    normalized.enabled = normalizeBoolean(input.enabled, "enabled");
  }
  if (input.models !== undefined) {
    normalized.models = normalizeModelDescriptors(input.models);
  }
  if (input.timeouts !== undefined) {
    normalized.timeouts = normalizeTimeouts(input.timeouts);
  }
  return normalized;
}

export function validateUpdateEndpointInput(input: unknown): UpdateModelEndpointInput {
  if (!isRecord(input)) {
    throw new ModelGatewayError(400, "invalid_request", "Request body must be an object");
  }
  assertAllowedKeys(input, UPDATE_KEYS, "invalid_request");
  const normalized: UpdateModelEndpointInput = {
    expectedRevision: assertPositiveRevision(input.expectedRevision, "invalid_request"),
  };
  let changed = false;
  if (input.displayName !== undefined) {
    normalized.displayName = normalizeDisplayName(input.displayName);
    changed = true;
  }
  if (input.protocol !== undefined) {
    normalized.protocol = normalizeProtocol(input.protocol);
    changed = true;
  }
  if (input.baseUrl !== undefined) {
    normalized.baseUrl = normalizeBaseUrlInput(input.baseUrl);
    changed = true;
  }
  if (input.networkClass !== undefined) {
    normalized.networkClass = normalizeNetworkClass(input.networkClass);
    changed = true;
  }
  if (input.authMode !== undefined) {
    normalized.authMode = normalizeAuthMode(input.authMode);
    changed = true;
  }
  if (input.providerAccountId !== undefined) {
    normalized.providerAccountId = normalizeProviderAccountId(input.providerAccountId);
    changed = true;
  }
  if (input.enabled !== undefined) {
    normalized.enabled = normalizeBoolean(input.enabled, "enabled");
    changed = true;
  }
  if (input.models !== undefined) {
    normalized.models = normalizeModelDescriptors(input.models);
    changed = true;
  }
  if (input.timeouts !== undefined) {
    if (!isRecord(input.timeouts) || Object.keys(input.timeouts).length === 0) {
      throw new ModelGatewayError(400, "invalid_timeout", "Timeout update is empty");
    }
    normalized.timeouts = normalizeTimeoutPatch(input.timeouts);
    changed = true;
  }
  if (!changed) {
    throw new ModelGatewayError(400, "invalid_request", "Update contains no endpoint changes");
  }
  return normalized;
}

export function validateSetCredentialInput(input: unknown): SetModelCredentialInput {
  if (!isRecord(input)) {
    throw new ModelGatewayError(400, "invalid_request", "Request body must be an object");
  }
  assertAllowedKeys(input, new Set(["expectedCredentialRevision", "credential"]), "invalid_request");
  const expected = input.expectedCredentialRevision;
  if (
    expected !== null &&
    (typeof expected !== "number" || !Number.isSafeInteger(expected) || expected < 1)
  ) {
    throw new ModelGatewayError(400, "invalid_request", "Invalid credential revision");
  }
  if (typeof input.credential !== "string") {
    throw new ModelGatewayError(400, "invalid_credential", "Credential must be text");
  }
  return { expectedCredentialRevision: expected, credential: input.credential };
}

export function validateClearCredentialInput(input: unknown): ClearModelCredentialInput {
  if (!isRecord(input)) {
    throw new ModelGatewayError(400, "invalid_request", "Request body must be an object");
  }
  assertAllowedKeys(input, new Set(["expectedCredentialRevision", "confirm"]), "invalid_request");
  const expected = assertPositiveRevision(input.expectedCredentialRevision, "invalid_request");
  if (input.confirm !== true) {
    throw new ModelGatewayError(
      400,
      "credential_clear_confirmation_required",
      "Credential clear requires explicit confirmation",
    );
  }
  return { expectedCredentialRevision: expected, confirm: true };
}

export function validateDeleteEndpointInput(input: unknown): DeleteModelEndpointInput {
  if (!isRecord(input)) {
    throw new ModelGatewayError(400, "invalid_request", "Request body must be an object");
  }
  assertAllowedKeys(input, new Set(["expectedRevision"]), "invalid_request");
  return { expectedRevision: assertPositiveRevision(input.expectedRevision, "invalid_request") };
}

export function normalizeListOptions(input: unknown): Required<ModelEndpointListOptions> {
  if (input === undefined) return { limit: 100, offset: 0 };
  if (!isRecord(input)) {
    throw new ModelGatewayError(400, "invalid_list_options", "List options must be an object");
  }
  assertAllowedKeys(input, new Set(["limit", "offset"]), "invalid_list_options");
  const limit = input.limit ?? 100;
  const offset = input.offset ?? 0;
  if (
    typeof limit !== "number" ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 200 ||
    typeof offset !== "number" ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  ) {
    throw new ModelGatewayError(400, "invalid_list_options", "Invalid endpoint list options");
  }
  return { limit, offset };
}
