import type {
  ModelAuthMode,
  ModelDescriptor,
  ModelDescriptorInput,
  ModelEndpointTimeouts,
  ModelNetworkClass,
  ModelProtocol,
} from "../types.js";

export const OPENAI_COMPATIBLE_DEFAULT_LIMITS = Object.freeze({
  maxSseBytes: 8 * 1024 * 1024,
  maxSseEvents: 200_000,
  maxSseLineChars: 1_000_000,
  maxSseEventChars: 2_000_000,
  maxJsonDepth: 32,
  maxDiscoveryBytes: 2 * 1024 * 1024,
  maxModels: 500,
  maxRequestChars: 4 * 1024 * 1024,
});

export interface OpenAICompatibleLimits {
  maxSseBytes: number;
  maxSseEvents: number;
  maxSseLineChars: number;
  maxSseEventChars: number;
  maxJsonDepth: number;
  maxDiscoveryBytes: number;
  maxModels: number;
  maxRequestChars: number;
}

export interface OpenAICompatibleEndpointLease {
  endpointId: string;
  displayName: string;
  protocol: ModelProtocol;
  baseUrl: string;
  networkClass: ModelNetworkClass;
  authMode: ModelAuthMode;
  credential: Buffer | null;
  timeouts: ModelEndpointTimeouts;
  revision: number;
  networkVerified: boolean;
  verifiedAddresses: readonly string[];
  release(): void;
}

export interface OpenAICompatibleTransportRequest {
  url: string;
  init: RequestInit;
  /** Runtime-verified resolver lease; transports must connect only to these addresses. */
  lease: OpenAICompatibleEndpointLease;
}

export type OpenAICompatibleTransport = (
  request: OpenAICompatibleTransportRequest,
) => Promise<Response>;

export interface OpenAICompatibleEndpointResolver {
  acquire(request: {
    userId: string;
    endpointId: string;
    signal?: AbortSignal;
  }): Promise<OpenAICompatibleEndpointLease>;
}

export interface OpenAICompatibleAdapterOptions {
  resolver: OpenAICompatibleEndpointResolver;
  transport?: OpenAICompatibleTransport;
  now?: () => number;
  limits?: Partial<OpenAICompatibleLimits>;
}

export type CanonicalChatRole = "system" | "user" | "assistant" | "tool";

export type CanonicalContentPart =
  | { type: "text"; text: string }
  | {
      type: "image";
      imageUrl: string;
      detail?: "auto" | "low" | "high";
    };

export interface CanonicalToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export type CanonicalChatMessage =
  | {
      role: "system" | "user";
      content: string | readonly CanonicalContentPart[];
    }
  | {
      role: "assistant";
      content?: string | null;
      toolCalls?: readonly CanonicalToolCall[];
    }
  | {
      role: "tool";
      toolCallId: string;
      content: string;
    };

export interface CanonicalToolDefinition {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Readonly<Record<string, unknown>>;
  };
}

export type CanonicalToolChoice =
  | "auto"
  | "none"
  | "required"
  | {
      type: "function";
      function: {
        name: string;
      };
    };

export interface CanonicalChatRequest {
  userId: string;
  endpointId: string;
  modelId: string;
  messages: readonly CanonicalChatMessage[];
  tools?: readonly CanonicalToolDefinition[];
  toolChoice?: CanonicalToolChoice;
  temperature?: number;
  topP?: number;
  maxOutputTokens?: number;
  stop?: string | readonly string[];
  includeUsage?: boolean;
  signal?: AbortSignal;
}

export interface NormalizedUsage {
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
}

export type FinishReason =
  | "stop"
  | "length"
  | "tool_calls"
  | "content_filter"
  | "unknown";

export type ErrorPhase =
  | "resolve"
  | "connect"
  | "send"
  | "first_event"
  | "stream"
  | "parse"
  | "completed";

export type CanonicalModelEvent =
  | { type: "response_started"; upstreamRequestId: string | null }
  | { type: "text_delta"; text: string }
  | { type: "reasoning_delta"; text: string }
  | {
      type: "tool_call_delta";
      callId: string;
      name?: string;
      argumentsDelta?: string;
    }
  | { type: "usage"; usage: NormalizedUsage }
  | { type: "finish"; reason: FinishReason; usage: NormalizedUsage | null }
  | { type: "error"; code: string; phase: ErrorPhase; retryable: false };

export interface ModelDiscoveryRequest {
  userId: string;
  endpointId: string;
  manualModels?: readonly ModelDescriptorInput[];
  signal?: AbortSignal;
}

export interface ModelDiscoveryResult {
  models: ModelDescriptor[];
  source: "discovered" | "manual_fallback";
  warningCode: "models_endpoint_unavailable" | null;
  observedAt: number;
}

export type OpenAICompatibleAdapterErrorCode =
  | "invalid_request"
  | "endpoint_unavailable"
  | "endpoint_protocol_mismatch"
  | "endpoint_policy_invalid"
  | "endpoint_network_unverified"
  | "credential_invalid"
  | "upstream_unreachable"
  | "upstream_redirect_blocked"
  | "upstream_auth_failed"
  | "upstream_rate_limited"
  | "upstream_invalid_request"
  | "upstream_request_timeout"
  | "upstream_failed"
  | "upstream_protocol_error"
  | "models_endpoint_unavailable"
  | "models_response_too_large"
  | "models_response_invalid"
  | "response_too_large"
  | "event_limit_exceeded"
  | "stream_line_too_long"
  | "stream_event_too_large"
  | "stream_utf8_invalid"
  | "json_invalid"
  | "json_too_deep"
  | "stream_chunk_invalid"
  | "stream_choice_count_invalid"
  | "stream_tool_call_invalid"
  | "stream_unknown_error"
  | "connect_timeout"
  | "first_event_timeout"
  | "stream_idle_timeout"
  | "attempt_timeout"
  | "canceled";

const SAFE_ERROR_MESSAGES: Readonly<Record<OpenAICompatibleAdapterErrorCode, string>> =
  Object.freeze({
    invalid_request: "The OpenAI-compatible request is invalid",
    endpoint_unavailable: "The model endpoint is unavailable",
    endpoint_protocol_mismatch: "The endpoint does not use an OpenAI-compatible chat protocol",
    endpoint_policy_invalid: "The endpoint violates the model gateway policy",
    endpoint_network_unverified: "The endpoint network has not been verified",
    credential_invalid: "The endpoint credential is invalid",
    upstream_unreachable: "The upstream model endpoint is unreachable",
    upstream_redirect_blocked: "Upstream redirects are not allowed",
    upstream_auth_failed: "Upstream model authentication failed",
    upstream_rate_limited: "The upstream model endpoint rate-limited the request",
    upstream_invalid_request: "The upstream model endpoint rejected the request",
    upstream_request_timeout: "The upstream model endpoint timed out",
    upstream_failed: "The upstream model endpoint failed",
    upstream_protocol_error: "The upstream response did not follow the expected protocol",
    models_endpoint_unavailable: "The models endpoint is unavailable",
    models_response_too_large: "The models response exceeded the configured limit",
    models_response_invalid: "The models response was invalid",
    response_too_large: "The streaming response exceeded the configured limit",
    event_limit_exceeded: "The streaming response emitted too many events",
    stream_line_too_long: "A streaming response line exceeded the configured limit",
    stream_event_too_large: "A streaming event exceeded the configured limit",
    stream_utf8_invalid: "The streaming response was not valid UTF-8",
    json_invalid: "The upstream event did not contain valid JSON",
    json_too_deep: "The upstream JSON exceeded the configured depth",
    stream_chunk_invalid: "The upstream streaming chunk was invalid",
    stream_choice_count_invalid: "The streaming response contained unsupported multiple choices",
    stream_tool_call_invalid: "The upstream tool-call delta was invalid",
    stream_unknown_error: "The upstream stream reported an error",
    connect_timeout: "Connecting to the upstream model endpoint timed out",
    first_event_timeout: "The upstream model endpoint did not emit a first event in time",
    stream_idle_timeout: "The upstream stream became idle",
    attempt_timeout: "The model attempt exceeded its total duration",
    canceled: "The model request was canceled",
  });

export class OpenAICompatibleAdapterError extends Error {
  constructor(
    readonly code: OpenAICompatibleAdapterErrorCode,
    readonly phase: ErrorPhase,
    readonly httpStatus: number | null = null,
  ) {
    super(SAFE_ERROR_MESSAGES[code]);
    this.name = "OpenAICompatibleAdapterError";
  }
}

export class OpenAICompatibleStreamError extends Error {
  constructor(
    readonly code: OpenAICompatibleAdapterErrorCode,
    readonly phase: ErrorPhase = "parse",
  ) {
    super(SAFE_ERROR_MESSAGES[code]);
    this.name = "OpenAICompatibleStreamError";
  }
}

export function canonicalErrorEvent(
  error: OpenAICompatibleAdapterError | OpenAICompatibleStreamError,
): Extract<CanonicalModelEvent, { type: "error" }> {
  return {
    type: "error",
    code: error.code,
    phase: error.phase,
    retryable: false,
  };
}
