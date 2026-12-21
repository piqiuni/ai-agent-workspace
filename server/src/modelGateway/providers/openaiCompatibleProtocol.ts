import {
  OpenAICompatibleStreamError,
  type CanonicalModelEvent,
  type FinishReason,
  type NormalizedUsage,
} from "./openaiCompatibleTypes.js";

const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const MAX_CHOICES = 1;
const MAX_TOOL_CALL_DELTAS = 64;
const MAX_REQUEST_ID_CHARS = 512;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function protocolError(
  code:
    | "json_invalid"
    | "json_too_deep"
    | "stream_chunk_invalid"
    | "stream_choice_count_invalid"
    | "stream_tool_call_invalid",
): never {
  throw new OpenAICompatibleStreamError(code, "parse");
}

export function assertBoundedJsonDepth(raw: string, maxDepth: number): void {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === "{" || char === "[") {
      depth += 1;
      if (depth > maxDepth) protocolError("json_too_deep");
    } else if (char === "}" || char === "]") {
      depth = Math.max(0, depth - 1);
    }
  }
}

export function parseOpenAICompatibleJsonObject(
  raw: string,
  maxDepth: number,
): Record<string, unknown> {
  assertBoundedJsonDepth(raw, maxDepth);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    protocolError("json_invalid");
  }
  if (!isRecord(parsed)) protocolError("stream_chunk_invalid");
  return parsed;
}

function optionalNonNegativeInteger(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    protocolError("stream_chunk_invalid");
  }
  return value;
}

export function normalizeOpenAIUsage(value: unknown): NormalizedUsage {
  if (!isRecord(value)) protocolError("stream_chunk_invalid");
  let cachedInputTokens: number | null = null;
  if (value.prompt_tokens_details !== undefined && value.prompt_tokens_details !== null) {
    if (!isRecord(value.prompt_tokens_details)) protocolError("stream_chunk_invalid");
    cachedInputTokens = optionalNonNegativeInteger(
      value.prompt_tokens_details.cached_tokens,
    );
  }
  let reasoningTokens: number | null = null;
  if (
    value.completion_tokens_details !== undefined &&
    value.completion_tokens_details !== null
  ) {
    if (!isRecord(value.completion_tokens_details)) protocolError("stream_chunk_invalid");
    reasoningTokens = optionalNonNegativeInteger(
      value.completion_tokens_details.reasoning_tokens,
    );
  }
  return {
    inputTokens: optionalNonNegativeInteger(value.prompt_tokens),
    cachedInputTokens,
    outputTokens: optionalNonNegativeInteger(value.completion_tokens),
    reasoningTokens,
    totalTokens: optionalNonNegativeInteger(value.total_tokens),
  };
}

function mapFinishReason(value: unknown): FinishReason {
  if (typeof value !== "string" || value.length > 128 || CONTROL_RE.test(value)) {
    protocolError("stream_chunk_invalid");
  }
  switch (value) {
    case "stop":
      return "stop";
    case "length":
      return "length";
    case "tool_calls":
    case "function_call":
      return "tool_calls";
    case "content_filter":
      return "content_filter";
    default:
      return "unknown";
  }
}

function providerErrorCode(error: unknown): string {
  if (typeof error === "string") return "stream_unknown_error";
  if (!isRecord(error)) return "stream_unknown_error";
  const type = typeof error.type === "string" ? error.type.toLowerCase() : "";
  const code = typeof error.code === "string" ? error.code.toLowerCase() : "";
  const joined = `${type} ${code}`;
  if (joined.includes("auth") || joined.includes("unauthor")) return "upstream_auth_failed";
  if (joined.includes("rate_limit") || joined.includes("too_many")) {
    return "upstream_rate_limited";
  }
  if (joined.includes("invalid_request") || joined.includes("bad_request")) {
    return "upstream_invalid_request";
  }
  return "stream_unknown_error";
}

function optionalText(
  value: unknown,
  maxChars: number,
  code:
    | "stream_chunk_invalid"
    | "stream_tool_call_invalid" = "stream_chunk_invalid",
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > maxChars || CONTROL_RE.test(value)) {
    protocolError(code);
  }
  return value;
}

export class OpenAICompatibleChunkDecoder {
  private responseStarted = false;
  private finishReason: FinishReason | null = null;
  private latestUsage: NormalizedUsage | null = null;
  private readonly toolCallIds = new Map<number, string>();

  consume(payload: unknown): CanonicalModelEvent[] {
    if (!isRecord(payload)) protocolError("stream_chunk_invalid");
    const events: CanonicalModelEvent[] = [];
    const hadFinishReason = this.finishReason !== null;

    if (payload.error !== undefined) {
      return [
        {
          type: "error",
          code: providerErrorCode(payload.error),
          phase: "stream",
          retryable: false,
        },
      ];
    }

    let upstreamRequestId: string | null = null;
    if (payload.id !== undefined && payload.id !== null) {
      if (
        typeof payload.id !== "string" ||
        payload.id.length > MAX_REQUEST_ID_CHARS ||
        CONTROL_RE.test(payload.id)
      ) {
        protocolError("stream_chunk_invalid");
      }
      upstreamRequestId = payload.id;
    }

    let recognized = false;
    let pendingFinish: FinishReason | null = null;
    if (payload.choices !== undefined && payload.choices !== null) {
      if (!Array.isArray(payload.choices)) protocolError("stream_chunk_invalid");
      if (payload.choices.length > MAX_CHOICES) protocolError("stream_choice_count_invalid");
      recognized = true;
      if (payload.choices.length === 1) {
        const choice = payload.choices[0];
        if (!isRecord(choice)) protocolError("stream_chunk_invalid");
        if (choice.index !== undefined && choice.index !== 0) {
          protocolError("stream_choice_count_invalid");
        }
        if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
          pendingFinish = mapFinishReason(choice.finish_reason);
        }
        if (choice.delta !== undefined) {
          if (!isRecord(choice.delta)) protocolError("stream_chunk_invalid");
          const delta = choice.delta;

          if (delta.content !== undefined && delta.content !== null) {
            if (typeof delta.content !== "string") protocolError("stream_chunk_invalid");
            if (delta.content) events.push({ type: "text_delta", text: delta.content });
          }

          for (const reasoningField of [delta.reasoning_content, delta.reasoning]) {
            if (
              reasoningField !== undefined &&
              reasoningField !== null &&
              typeof reasoningField !== "string"
            ) {
              protocolError("stream_chunk_invalid");
            }
          }
          const reasoning =
            typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0
              ? delta.reasoning_content
              : typeof delta.reasoning === "string" && delta.reasoning.length > 0
                ? delta.reasoning
                : null;
          if (reasoning) events.push({ type: "reasoning_delta", text: reasoning });

          if (delta.tool_calls !== undefined) {
            if (!Array.isArray(delta.tool_calls) || delta.tool_calls.length > MAX_TOOL_CALL_DELTAS) {
              protocolError("stream_tool_call_invalid");
            }
            for (const rawCall of delta.tool_calls) {
              if (!isRecord(rawCall)) protocolError("stream_tool_call_invalid");
              const index = rawCall.index ?? 0;
              if (
                typeof index !== "number" ||
                !Number.isSafeInteger(index) ||
                index < 0 ||
                index > 1023
              ) {
                protocolError("stream_tool_call_invalid");
              }
              let incomingId: string | undefined;
              if (rawCall.id !== undefined && rawCall.id !== null) {
                incomingId = optionalText(rawCall.id, 256, "stream_tool_call_invalid");
                if (!incomingId) protocolError("stream_tool_call_invalid");
              }
              let existingId = this.toolCallIds.get(index);
              if (existingId === undefined) {
                if (!incomingId) protocolError("stream_tool_call_invalid");
                existingId = incomingId;
                this.toolCallIds.set(index, existingId);
              } else if (incomingId && incomingId !== existingId) {
                protocolError("stream_tool_call_invalid");
              }
              let functionName: string | undefined;
              let argumentsDelta: string | undefined;
              if (rawCall.function !== undefined) {
                if (!isRecord(rawCall.function)) protocolError("stream_tool_call_invalid");
                functionName = optionalText(
                  rawCall.function.name,
                  128,
                  "stream_tool_call_invalid",
                );
                argumentsDelta = optionalText(
                  rawCall.function.arguments,
                  1_000_000,
                  "stream_tool_call_invalid",
                );
              }
              if (functionName !== undefined || argumentsDelta !== undefined) {
                events.push({
                  type: "tool_call_delta",
                  callId: existingId,
                  ...(functionName !== undefined ? { name: functionName } : {}),
                  ...(argumentsDelta !== undefined ? { argumentsDelta } : {}),
                });
              }
            }
          }
        }
      }
    }

    if (payload.usage !== undefined && payload.usage !== null) {
      recognized = true;
      const usage = normalizeOpenAIUsage(payload.usage);
      this.latestUsage = usage;
      events.push({ type: "usage", usage });
    }

    if (hadFinishReason && (pendingFinish !== null || events.some((event) => event.type.endsWith("_delta")))) {
      protocolError("stream_chunk_invalid");
    }
    if (pendingFinish !== null) {
      if (this.finishReason !== null && this.finishReason !== pendingFinish) {
        protocolError("stream_chunk_invalid");
      }
      this.finishReason = pendingFinish;
    }

    if (!recognized && !this.responseStarted && upstreamRequestId === null) {
      return [];
    }
    if (!this.responseStarted) {
      this.responseStarted = true;
      events.unshift({ type: "response_started", upstreamRequestId });
    }
    return events;
  }

  finalize(): CanonicalModelEvent[] {
    if (this.finishReason === null) {
      return [
        {
          type: "error",
          code: "upstream_stream_incomplete",
          phase: "stream",
          retryable: false,
        },
      ];
    }
    return [
      {
        type: "finish",
        reason: this.finishReason,
        usage: this.latestUsage,
      },
    ];
  }
}
