import type { CanonicalModelBaseUrl } from "../urlPolicy.js";
import type { ModelDescriptorInput } from "../types.js";
import {
  OpenAICompatibleAdapterError,
  type CanonicalChatRequest,
  type CanonicalModelEvent,
  type NormalizedUsage,
  type OpenAICompatibleEndpointLease,
} from "./openaiCompatibleTypes.js";

export const NATIVE_MODEL_PROTOCOLS = Object.freeze([
  "openai-responses",
  "anthropic-messages",
  "gemini-generate-content",
] as const);

export type NativeModelProtocol = (typeof NATIVE_MODEL_PROTOCOLS)[number];

export interface NativeStreamDecoder {
  consume(eventName: string | null, data: string): CanonicalModelEvent[];
  finish(): CanonicalModelEvent[];
}

export interface NativeProtocolCodec {
  readonly protocol: NativeModelProtocol;
  streamUrl(canonical: CanonicalModelBaseUrl, modelId: string): URL;
  modelsUrl(canonical: CanonicalModelBaseUrl): URL;
  buildHeaders(
    lease: OpenAICompatibleEndpointLease,
    mode: "stream" | "models",
  ): Headers;
  buildRequestBody(request: CanonicalChatRequest): Record<string, unknown>;
  createDecoder(): NativeStreamDecoder;
  parseModels(
    payload: unknown,
    observedAt: number,
    endpointRevision: number,
  ): ModelDescriptorInput[];
}

export function usage(input: {
  inputTokens?: number | null;
  cachedInputTokens?: number | null;
  outputTokens?: number | null;
  reasoningTokens?: number | null;
  totalTokens?: number | null;
}): NormalizedUsage {
  const inputTokens = input.inputTokens ?? null;
  const outputTokens = input.outputTokens ?? null;
  return {
    inputTokens,
    cachedInputTokens: input.cachedInputTokens ?? null,
    outputTokens,
    reasoningTokens: input.reasoningTokens ?? null,
    totalTokens:
      input.totalTokens ??
      (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null),
  };
}

export function finishReason(
  value: unknown,
): "stop" | "length" | "tool_calls" | "content_filter" | "unknown" {
  if (typeof value !== "string") return "unknown";
  const normalized = value.toLowerCase();
  if (normalized === "stop" || normalized === "end_turn" || normalized === "stop_sequence") {
    return "stop";
  }
  if (normalized === "length" || normalized === "max_tokens" || normalized === "max_output_tokens") {
    return "length";
  }
  if (normalized === "tool_calls" || normalized === "tool_use" || normalized === "function_call") {
    return "tool_calls";
  }
  if (
    normalized === "content_filter" ||
    normalized === "safety" ||
    normalized === "recitation" ||
    normalized === "prohibited_content" ||
    normalized === "spii"
  ) {
    return "content_filter";
  }
  return "unknown";
}

function rawCredential(lease: OpenAICompatibleEndpointLease): string | null {
  if (lease.authMode === "none") {
    if (lease.credential !== null) {
      throw new OpenAICompatibleAdapterError("credential_invalid", "resolve");
    }
    return null;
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
  const value = lease.credential.toString("utf8");
  if (!value) throw new OpenAICompatibleAdapterError("credential_invalid", "resolve");
  return value;
}

export function buildNativeHeaders(
  lease: OpenAICompatibleEndpointLease,
  mode: "stream" | "models",
): Headers {
  const headers = new Headers({
    Accept: mode === "stream" ? "text/event-stream" : "application/json",
    ...(mode === "stream" ? { "Content-Type": "application/json" } : {}),
  });
  const credential = rawCredential(lease);
  if (credential) {
    if (lease.authMode === "bearer") {
      headers.set("Authorization", `Bearer ${credential}`);
    } else if (lease.authMode === "anthropic-api-key") {
      headers.set("x-api-key", credential);
      headers.set("anthropic-version", "2023-06-01");
    } else if (lease.authMode === "gemini-api-key") {
      headers.set("x-goog-api-key", credential);
    } else {
      throw new OpenAICompatibleAdapterError("credential_invalid", "resolve");
    }
  }
  return headers;
}

export function buildNativeUrl(
  canonical: CanonicalModelBaseUrl,
  operationPath: string,
  query: Readonly<Record<string, string>> = {},
): URL {
  if (
    !operationPath.startsWith("/") ||
    operationPath.includes("?") ||
    operationPath.includes("#")
  ) {
    throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
  }
  let base: URL;
  let target: URL;
  try {
    base = new URL(canonical.baseUrl);
    target = new URL(`${canonical.baseUrl}${operationPath}`);
  } catch {
    throw new OpenAICompatibleAdapterError("endpoint_policy_invalid", "resolve");
  }
  const basePath = base.pathname === "/" ? "" : base.pathname.replace(/\/+$/, "");
  const expectedQuery = new URLSearchParams(query).toString();
  if (expectedQuery) target.search = expectedQuery;
  if (
    target.origin !== base.origin ||
    target.username ||
    target.password ||
    target.hash ||
    target.pathname !== `${basePath}${operationPath}`
  ) {
    throw new OpenAICompatibleAdapterError("endpoint_policy_invalid", "resolve");
  }
  if (target.search.slice(1) !== expectedQuery) {
    throw new OpenAICompatibleAdapterError("endpoint_policy_invalid", "resolve");
  }
  return target;
}

export function dataImage(
  value: string,
): { readonly mediaType: string; readonly data: string } | null {
  const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\r\n]+)$/i.exec(value);
  if (!match) return null;
  return { mediaType: match[1]!.toLowerCase(), data: match[2]!.replace(/\r|\n/g, "") };
}

export function protocolFailure(code: string, phase: "parse" | "stream" = "stream"): CanonicalModelEvent {
  return {
    type: "error",
    code,
    phase,
    retryable: false,
  };
}
