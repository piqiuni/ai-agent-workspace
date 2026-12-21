import { ModelGatewayError } from "../errors.js";
import {
  DEFAULT_MODEL_ENDPOINT_TIMEOUTS,
  type ModelDescriptor,
  type ModelDescriptorInput,
  type ModelEndpointTimeouts,
  type ModelNetworkClass,
  type ModelProtocol,
} from "../types.js";
import {
  assertResolvedAddressesForNetworkClass,
  canonicalizeModelBaseUrl,
  assertProtocolAuthCompatibility,
  type CanonicalModelBaseUrl,
} from "../urlPolicy.js";
import { normalizeModelDescriptors } from "../validation.js";
import {
  OPENAI_COMPATIBLE_DEFAULT_LIMITS,
  OpenAICompatibleAdapterError,
  type CanonicalChatMessage,
  type CanonicalChatRequest,
  type CanonicalContentPart,
  type CanonicalToolCall,
  type CanonicalToolChoice,
  type CanonicalToolDefinition,
  type OpenAICompatibleEndpointLease,
  type OpenAICompatibleLimits,
} from "./openaiCompatibleTypes.js";

const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const GENERATION_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const MODEL_ID_RE = /^[^\u0000-\u001f\u007f]{1,200}$/;
const TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_MESSAGES = 2_000;
const MAX_TOOLS = 128;
const MAX_TOOL_CALLS = 256;
const MAX_DESCRIPTION_CHARS = 8_192;
const MAX_IMAGE_URL_CHARS = 2_000_000;
const MAX_STOP_SEQUENCES = 4;
const DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=\r\n]+$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertSafeText(
  value: unknown,
  field: string,
  maxChars: number,
  allowEmpty: boolean,
): string {
  if (typeof value !== "string" || value.length > maxChars || CONTROL_RE.test(value)) {
    throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
  }
  if (!allowEmpty && !value.trim()) {
    throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
  }
  return value;
}

function assertGenerationText(
  value: unknown,
  maxChars: number,
  allowEmpty: boolean,
): string {
  if (typeof value !== "string" || value.length > maxChars || GENERATION_CONTROL_RE.test(value)) {
    throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
  }
  if (!allowEmpty && !value.trim()) {
    throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
  }
  return value;
}

function assertNonNegativeInteger(value: unknown, field: string): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
  }
  return value;
}

function assertJsonValue(
  value: unknown,
  depth: number,
  maxDepth: number,
  seen: Set<object>,
): void {
  if (depth > maxDepth) {
    throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
  }
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
    }
    seen.add(value);
    for (const entry of value) assertJsonValue(entry, depth + 1, maxDepth, seen);
    seen.delete(value);
    return;
  }
  if (!isRecord(value)) {
    throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
  }
  if (seen.has(value)) {
    throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
  }
  seen.add(value);
  for (const key of Object.keys(value)) {
    if (key.length > 256 || CONTROL_RE.test(key)) {
      throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
    }
    assertJsonValue(value[key], depth + 1, maxDepth, seen);
  }
  seen.delete(value);
}

export function normalizeAdapterLimits(
  overrides: Partial<OpenAICompatibleLimits> | undefined,
): OpenAICompatibleLimits {
  const limits: OpenAICompatibleLimits = {
    ...OPENAI_COMPATIBLE_DEFAULT_LIMITS,
    ...(overrides ?? {}),
  };
  for (const [name, value] of Object.entries(limits)) {
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < 1 ||
      value > Number.MAX_SAFE_INTEGER
    ) {
      throw new Error(`Invalid OpenAI-compatible adapter limit: ${name}`);
    }
  }
  return limits;
}

export function validateEndpointLease(
  lease: OpenAICompatibleEndpointLease,
): CanonicalModelBaseUrl {
  return validateEndpointLeaseForProtocols(lease, ["openai-compatible-chat"]);
}

export function validateEndpointLeaseForProtocols(
  lease: OpenAICompatibleEndpointLease,
  expectedProtocols: readonly ModelProtocol[],
): CanonicalModelBaseUrl {
  if (!lease || typeof lease !== "object") {
    throw new OpenAICompatibleAdapterError("endpoint_unavailable", "resolve");
  }
  if (!expectedProtocols.includes(lease.protocol)) {
    throw new OpenAICompatibleAdapterError("endpoint_protocol_mismatch", "resolve");
  }
  if (lease.networkVerified !== true) {
    throw new OpenAICompatibleAdapterError("endpoint_network_unverified", "resolve");
  }
  if (
    !Array.isArray(lease.verifiedAddresses) ||
    lease.verifiedAddresses.length === 0 ||
    lease.verifiedAddresses.length > 64 ||
    lease.verifiedAddresses.some((address) => typeof address !== "string" || !address.trim())
  ) {
    throw new OpenAICompatibleAdapterError("endpoint_network_unverified", "resolve");
  }
  try {
    assertResolvedAddressesForNetworkClass(lease.networkClass, lease.verifiedAddresses);
  } catch {
    throw new OpenAICompatibleAdapterError("endpoint_network_unverified", "resolve");
  }
  if (
    !Number.isSafeInteger(lease.revision) ||
    lease.revision < 1 ||
    typeof lease.endpointId !== "string" ||
    !lease.endpointId
  ) {
    throw new OpenAICompatibleAdapterError("endpoint_policy_invalid", "resolve");
  }
  try {
    assertProtocolAuthCompatibility(
      lease.protocol,
      lease.authMode,
      lease.networkClass,
    );
    validateTimeouts(lease.timeouts);
    return canonicalizeModelBaseUrl(lease.baseUrl, lease.networkClass);
  } catch (error) {
    if (error instanceof ModelGatewayError) {
      throw new OpenAICompatibleAdapterError("endpoint_policy_invalid", "resolve");
    }
    throw error;
  }
}

function validateTimeouts(timeouts: unknown): void {
  if (!isRecord(timeouts)) {
    throw new OpenAICompatibleAdapterError("endpoint_policy_invalid", "resolve");
  }
  for (const key of Object.keys(DEFAULT_MODEL_ENDPOINT_TIMEOUTS) as Array<
    keyof ModelEndpointTimeouts
  >) {
    const value = timeouts[key];
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < 1
    ) {
      throw new OpenAICompatibleAdapterError("endpoint_policy_invalid", "resolve");
    }
  }
}

export function buildEndpointUrl(
  canonical: CanonicalModelBaseUrl,
  suffix: "/models" | "/chat/completions",
): URL {
  if (!suffix.startsWith("/") || suffix.includes("?") || suffix.includes("#")) {
    throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
  }
  let base: URL;
  let target: URL;
  try {
    base = new URL(canonical.baseUrl);
    target = new URL(`${canonical.baseUrl}${suffix}`);
  } catch {
    throw new OpenAICompatibleAdapterError("endpoint_policy_invalid", "resolve");
  }
  const basePath = base.pathname === "/" ? "" : base.pathname.replace(/\/+$/, "");
  const allowedPath = `${basePath}${suffix}`;
  if (
    target.origin !== base.origin ||
    target.username ||
    target.password ||
    target.search ||
    target.hash ||
    target.pathname !== allowedPath
  ) {
    throw new OpenAICompatibleAdapterError("endpoint_policy_invalid", "resolve");
  }
  return target;
}

export function credentialForEndpoint(lease: OpenAICompatibleEndpointLease): string | null {
  if (lease.authMode === "none") {
    if (lease.credential !== null) {
      throw new OpenAICompatibleAdapterError("credential_invalid", "resolve");
    }
    return null;
  }
  if (lease.authMode !== "bearer") {
    throw new OpenAICompatibleAdapterError("credential_invalid", "resolve");
  }
  if (
    !Buffer.isBuffer(lease.credential) ||
    lease.credential.byteLength < 1 ||
    lease.credential.byteLength > 4_096
  ) {
    throw new OpenAICompatibleAdapterError("credential_invalid", "resolve");
  }
  for (const byte of lease.credential) {
    if (byte <= 0x20 || byte === 0x7f) {
      throw new OpenAICompatibleAdapterError("credential_invalid", "resolve");
    }
  }
  let token: string;
  try {
    token = lease.credential.toString("utf8");
  } catch {
    throw new OpenAICompatibleAdapterError("credential_invalid", "resolve");
  }
  if (!token) {
    throw new OpenAICompatibleAdapterError("credential_invalid", "resolve");
  }
  return `Bearer ${token}`;
}

export function buildHeaders(
  lease: OpenAICompatibleEndpointLease,
  contentType: string,
  accept: string,
): Headers {
  const headers = new Headers({
    Accept: accept,
    "Content-Type": contentType,
  });
  const authorization = credentialForEndpoint(lease);
  if (authorization) headers.set("Authorization", authorization);
  return headers;
}

function normalizeToolCall(value: unknown, maxDepth: number): void {
  if (!isRecord(value)) {
    throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
  }
  const id = assertSafeText(value.id, "toolCall.id", 256, false);
  if (value.type !== "function" || !isRecord(value.function)) {
    throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
  }
  const name = assertSafeText(value.function.name, "toolCall.function.name", 64, false);
  if (!TOOL_NAME_RE.test(name)) {
    throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
  }
  assertGenerationText(value.function.arguments, 1_000_000, true);
  void id;
  void maxDepth;
}

function normalizeContentPart(
  value: unknown,
  maxDepth: number,
): CanonicalContentPart {
  if (!isRecord(value)) {
    throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
  }
  if (value.type === "text") {
    return {
      type: "text",
      text: assertGenerationText(value.text, 1_000_000, true),
    };
  }
  if (value.type === "image") {
    const imageUrl = assertGenerationText(value.imageUrl, MAX_IMAGE_URL_CHARS, false);
    if (!imageUrl.startsWith("https://") && !DATA_IMAGE_RE.test(imageUrl)) {
      throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
    }
    if (
      value.detail !== undefined &&
      value.detail !== "auto" &&
      value.detail !== "low" &&
      value.detail !== "high"
    ) {
      throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
    }
    assertJsonValue(value, 0, maxDepth, new Set());
    return {
      type: "image",
      imageUrl,
      ...(value.detail ? { detail: value.detail } : {}),
    };
  }
  throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
}

function normalizeMessage(
  value: unknown,
  maxDepth: number,
): CanonicalChatMessage {
  if (!isRecord(value) || typeof value.role !== "string") {
    throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
  }
  if (value.role === "system" || value.role === "user") {
    if (typeof value.content === "string") {
      return {
        role: value.role,
        content: assertGenerationText(value.content, 1_000_000, true),
      };
    }
    if (!Array.isArray(value.content) || value.content.length === 0 || value.content.length > 256) {
      throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
    }
    return {
      role: value.role,
      content: value.content.map((part) => normalizeContentPart(part, maxDepth)),
    };
  }
  if (value.role === "assistant") {
    if (value.content !== undefined && value.content !== null && typeof value.content !== "string") {
      throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
    }
    const content =
      typeof value.content === "string"
        ? assertGenerationText(value.content, 1_000_000, true)
        : value.content;
    if (value.toolCalls !== undefined) {
      if (!Array.isArray(value.toolCalls) || value.toolCalls.length > MAX_TOOL_CALLS) {
        throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
      }
      for (const call of value.toolCalls) normalizeToolCall(call, maxDepth);
    }
    return {
      role: "assistant",
      ...(content !== undefined ? { content } : {}),
      ...(value.toolCalls ? { toolCalls: value.toolCalls as CanonicalToolCall[] } : {}),
    };
  }
  if (value.role === "tool") {
    return {
      role: "tool",
      toolCallId: assertSafeText(value.toolCallId, "message.toolCallId", 256, false),
      content: assertGenerationText(value.content, 1_000_000, true),
    };
  }
  throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
}

function normalizeToolDefinition(
  value: unknown,
  maxDepth: number,
): CanonicalToolDefinition {
  if (!isRecord(value) || value.type !== "function" || !isRecord(value.function)) {
    throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
  }
  const name = assertSafeText(value.function.name, "tool.function.name", 64, false);
  if (!TOOL_NAME_RE.test(name)) {
    throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
  }
  if (value.function.description !== undefined) {
    assertGenerationText(value.function.description, MAX_DESCRIPTION_CHARS, true);
  }
  if (value.function.parameters !== undefined) {
    if (!isRecord(value.function.parameters)) {
      throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
    }
    assertJsonValue(value.function.parameters, 0, maxDepth, new Set());
  }
  return value as unknown as CanonicalToolDefinition;
}

function normalizeToolChoice(value: unknown): CanonicalToolChoice {
  if (value === "auto" || value === "none" || value === "required") return value;
  if (
    isRecord(value) &&
    value.type === "function" &&
    isRecord(value.function) &&
    typeof value.function.name === "string" &&
    TOOL_NAME_RE.test(value.function.name)
  ) {
    return value as unknown as CanonicalToolChoice;
  }
  throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
}

export function normalizeChatRequest(
  request: CanonicalChatRequest,
  limits: OpenAICompatibleLimits,
): CanonicalChatRequest {
  if (!request || typeof request !== "object") {
    throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
  }
  if (
    typeof request.userId !== "string" ||
    !request.userId ||
    request.userId.length > 256 ||
    CONTROL_RE.test(request.userId) ||
    typeof request.endpointId !== "string" ||
    !request.endpointId ||
    request.endpointId.length > 256 ||
    CONTROL_RE.test(request.endpointId)
  ) {
    throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
  }
  if (typeof request.modelId !== "string" || !MODEL_ID_RE.test(request.modelId.trim())) {
    throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
  }
  if (
    !Array.isArray(request.messages) ||
    request.messages.length === 0 ||
    request.messages.length > MAX_MESSAGES
  ) {
    throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
  }
  const messages = request.messages.map((message) =>
    normalizeMessage(message, limits.maxJsonDepth),
  );
  if (
    request.temperature !== undefined &&
    (typeof request.temperature !== "number" ||
      !Number.isFinite(request.temperature) ||
      request.temperature < 0 ||
      request.temperature > 2)
  ) {
    throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
  }
  if (
    request.topP !== undefined &&
    (typeof request.topP !== "number" ||
      !Number.isFinite(request.topP) ||
      request.topP < 0 ||
      request.topP > 1)
  ) {
    throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
  }
  if (request.maxOutputTokens !== undefined) {
    const value = assertNonNegativeInteger(request.maxOutputTokens, "maxOutputTokens");
    if (value < 1 || value > 10_000_000) {
      throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
    }
  }
  let stop: string | readonly string[] | undefined;
  if (typeof request.stop === "string") {
    stop = assertSafeText(request.stop, "stop", 256, false);
  } else if (request.stop !== undefined) {
    if (
      !Array.isArray(request.stop) ||
      request.stop.length === 0 ||
      request.stop.length > MAX_STOP_SEQUENCES
    ) {
      throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
    }
    stop = request.stop.map((entry) => assertSafeText(entry, "stop", 256, false));
  }
  let tools: CanonicalToolDefinition[] | undefined;
  if (request.tools !== undefined) {
    if (!Array.isArray(request.tools) || request.tools.length === 0 || request.tools.length > MAX_TOOLS) {
      throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
    }
    tools = request.tools.map((tool) =>
      normalizeToolDefinition(tool, limits.maxJsonDepth),
    );
  }
  const toolChoice =
    request.toolChoice !== undefined ? normalizeToolChoice(request.toolChoice) : undefined;
  if (toolChoice !== undefined && tools === undefined) {
    throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
  }
  if (request.includeUsage !== undefined && typeof request.includeUsage !== "boolean") {
    throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
  }
  if (request.signal !== undefined && !(request.signal instanceof AbortSignal)) {
    throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
  }
  const totalChars = JSON.stringify({
    messages,
    tools,
    stop,
  }).length;
  if (totalChars > limits.maxRequestChars) {
    throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
  }
  return {
    userId: request.userId,
    endpointId: request.endpointId,
    modelId: request.modelId.trim(),
    messages,
    ...(tools ? { tools } : {}),
    ...(toolChoice !== undefined ? { toolChoice } : {}),
    ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    ...(request.topP !== undefined ? { topP: request.topP } : {}),
    ...(request.maxOutputTokens !== undefined
      ? { maxOutputTokens: request.maxOutputTokens }
      : {}),
    ...(stop !== undefined ? { stop } : {}),
    ...(request.includeUsage !== undefined ? { includeUsage: request.includeUsage } : {}),
    ...(request.signal ? { signal: request.signal } : {}),
  };
}

function openAiMessage(message: CanonicalChatMessage): Record<string, unknown> {
  if (message.role === "system" || message.role === "user") {
    return {
      role: message.role,
      content:
        typeof message.content === "string"
          ? message.content
          : message.content.map((part) =>
              part.type === "text"
                ? { type: "text", text: part.text }
                : {
                    type: "image_url",
                    image_url: {
                      url: part.imageUrl,
                      ...(part.detail ? { detail: part.detail } : {}),
                    },
                  },
            ),
    };
  }
  if (message.role === "assistant") {
    return {
      role: "assistant",
      ...(message.content !== undefined ? { content: message.content } : {}),
      ...(message.toolCalls
        ? {
            tool_calls: message.toolCalls.map((call) => ({
              id: call.id,
              type: "function",
              function: {
                name: call.function.name,
                arguments: call.function.arguments,
              },
            })),
          }
        : {}),
    };
  }
  if (message.role === "tool") {
    return {
      role: "tool",
      tool_call_id: message.toolCallId,
      content: message.content,
    };
  }
  throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
}

export function buildOpenAIRequestBody(
  request: CanonicalChatRequest,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: request.modelId,
    messages: request.messages.map(openAiMessage),
    stream: true,
  };
  if (request.tools) {
    body.tools = request.tools.map((tool) => ({
      type: "function",
      function: {
        name: tool.function.name,
        ...(tool.function.description !== undefined
          ? { description: tool.function.description }
          : {}),
        ...(tool.function.parameters !== undefined
          ? { parameters: tool.function.parameters }
          : {}),
      },
    }));
  }
  if (request.toolChoice !== undefined) body.tool_choice = request.toolChoice;
  if (request.temperature !== undefined) body.temperature = request.temperature;
  if (request.topP !== undefined) body.top_p = request.topP;
  if (request.maxOutputTokens !== undefined) body.max_tokens = request.maxOutputTokens;
  if (request.stop !== undefined) body.stop = request.stop;
  if (request.includeUsage) body.stream_options = { include_usage: true };
  return body;
}

export function normalizeManualModels(
  value: readonly ModelDescriptorInput[] | undefined,
): ModelDescriptor[] {
  try {
    return normalizeModelDescriptors(value);
  } catch {
    throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
  }
}

export function assertNetworkClassForCanonicalUrl(
  canonical: CanonicalModelBaseUrl,
  endpointNetworkClass: ModelNetworkClass,
): void {
  if (canonical.networkClass !== endpointNetworkClass) {
    throw new OpenAICompatibleAdapterError("endpoint_policy_invalid", "resolve");
  }
}
