import type { ModelDescriptorInput } from "../types.js";
import {
  OpenAICompatibleAdapterError,
  OpenAICompatibleStreamError,
  type CanonicalChatMessage,
  type CanonicalChatRequest,
  type CanonicalModelEvent,
} from "./openaiCompatibleTypes.js";
import { parseOpenAICompatibleJsonObject } from "./openaiCompatibleProtocol.js";
import {
  buildNativeHeaders,
  buildNativeUrl,
  finishReason,
  protocolFailure,
  usage,
  type NativeProtocolCodec,
  type NativeStreamDecoder,
} from "./nativeProtocolCommon.js";

const MAX_MODELS = 500;

function invalidRequest(): never {
  throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function integer(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new OpenAICompatibleStreamError("stream_chunk_invalid", "parse");
  }
  return value;
}

function contentParts(
  message: Extract<CanonicalChatMessage, { role: "system" | "user" }>,
): string | Record<string, unknown>[] {
  if (typeof message.content === "string") return message.content;
  return message.content.map((part) =>
    part.type === "text"
      ? { type: "input_text", text: part.text }
      : { type: "input_image", image_url: part.imageUrl },
  );
}

function buildInput(request: CanonicalChatRequest): Record<string, unknown>[] {
  const input: Record<string, unknown>[] = [];
  for (const message of request.messages) {
    if (message.role === "system" || message.role === "user") {
      input.push({ role: message.role, content: contentParts(message) });
      continue;
    }
    if (message.role === "assistant") {
      if (typeof message.content === "string" && message.content) {
        input.push({ role: "assistant", content: message.content });
      }
      for (const call of message.toolCalls ?? []) {
        input.push({
          type: "function_call",
          call_id: call.id,
          name: call.function.name,
          arguments: call.function.arguments,
        });
      }
      continue;
    }
    if (message.role !== "tool") invalidRequest();
    input.push({
      type: "function_call_output",
      call_id: message.toolCallId,
      output: message.content,
    });
  }
  return input;
}

function parseModels(payload: unknown, observedAt: number, revision: number): ModelDescriptorInput[] {
  if (!isRecord(payload) || !Array.isArray(payload.data) || payload.data.length > MAX_MODELS) {
    throw new OpenAICompatibleStreamError("models_response_invalid", "parse");
  }
  const seen = new Set<string>();
  const models: ModelDescriptorInput[] = [];
  for (const entry of payload.data) {
    if (!isRecord(entry) || typeof entry.id !== "string") {
      throw new OpenAICompatibleStreamError("models_response_invalid", "parse");
    }
    const modelId = entry.id.trim();
    if (!modelId || modelId.length > 200 || /[\u0000-\u001f\u007f]/.test(modelId)) {
      throw new OpenAICompatibleStreamError("models_response_invalid", "parse");
    }
    if (seen.has(modelId)) continue;
    seen.add(modelId);
    models.push({
      modelId,
      source: "discovered",
      capabilities: { streaming: "supported" },
      observedAt,
      observedEndpointRevision: revision,
    });
  }
  return models;
}

class OpenAIResponsesStreamDecoder implements NativeStreamDecoder {
  private started = false;
  private finished = false;
  private sawToolCall = false;

  consume(eventName: string | null, data: string): CanonicalModelEvent[] {
    if (this.finished) return [];
    let payload: Record<string, unknown>;
    try {
      payload = parseOpenAICompatibleJsonObject(data, 32);
    } catch {
      return [protocolFailure("json_invalid", "parse")];
    }
    const payloadType = typeof payload.type === "string" ? payload.type : null;
    if (eventName && payloadType && eventName !== payloadType) {
      return [protocolFailure("stream_chunk_invalid", "parse")];
    }
    const type = eventName ?? payloadType;
    if (!type) return [protocolFailure("stream_chunk_invalid", "parse")];
    if (type === "error" || type === "response.failed") {
      this.finished = true;
      return [{ type: "error", code: "stream_unknown_error", phase: "stream", retryable: false }];
    }
    if (type === "response.created") {
      const response = isRecord(payload.response) ? payload.response : null;
      if (!response) return [protocolFailure("stream_chunk_invalid", "parse")];
      this.started = true;
      return [
        {
          type: "response_started",
          upstreamRequestId:
            typeof response.id === "string" && response.id.length <= 256 ? response.id : null,
        },
      ];
    }
    if (!this.started) return [protocolFailure("stream_chunk_invalid", "parse")];
    if (type === "response.output_text.delta") {
      return typeof payload.delta === "string" ? [{ type: "text_delta", text: payload.delta }] : [];
    }
    if (
      type === "response.reasoning_summary_text.delta" ||
      type === "response.reasoning_text.delta"
    ) {
      return typeof payload.delta === "string"
        ? [{ type: "reasoning_delta", text: payload.delta }]
        : [];
    }
    if (type === "response.output_item.added") {
      if (!isRecord(payload.item) || payload.item.type !== "function_call") return [];
      if (typeof payload.item.call_id !== "string" || typeof payload.item.name !== "string") {
        return [protocolFailure("stream_tool_call_invalid", "parse")];
      }
      this.sawToolCall = true;
      return [
        {
          type: "tool_call_delta",
          callId: payload.item.call_id,
          name: payload.item.name,
          argumentsDelta: "",
        },
      ];
    }
    if (type === "response.function_call_arguments.delta") {
      const callId =
        typeof payload.call_id === "string"
          ? payload.call_id
          : typeof payload.item_id === "string"
            ? payload.item_id
            : null;
      if (!callId || typeof payload.delta !== "string") {
        return [protocolFailure("stream_tool_call_invalid", "parse")];
      }
      this.sawToolCall = true;
      return [{ type: "tool_call_delta", callId, argumentsDelta: payload.delta }];
    }
    if (type === "response.completed" || type === "response.incomplete") {
      const response = payload.response;
      if (!isRecord(response)) return [protocolFailure("stream_chunk_invalid", "parse")];
      const usageValue = isRecord(response.usage) ? response.usage : {};
      const inputDetails = isRecord(usageValue.input_tokens_details)
        ? usageValue.input_tokens_details
        : {};
      const outputDetails = isRecord(usageValue.output_tokens_details)
        ? usageValue.output_tokens_details
        : {};
      const reason =
        type === "response.incomplete"
          ? finishReason(
              isRecord(response.incomplete_details)
                ? response.incomplete_details.reason
                : null,
            )
          : this.sawToolCall
            ? "tool_calls"
            : "stop";
      this.finished = true;
      return [
        {
          type: "finish",
          reason,
          usage: usage({
            inputTokens: integer(usageValue.input_tokens),
            cachedInputTokens: integer(inputDetails.cached_tokens),
            outputTokens: integer(usageValue.output_tokens),
            reasoningTokens: integer(outputDetails.reasoning_tokens),
            totalTokens: integer(usageValue.total_tokens),
          }),
        },
      ];
    }
    return [];
  }

  finish(): CanonicalModelEvent[] {
    if (this.finished) return [];
    this.finished = true;
    return [protocolFailure("upstream_protocol_error")];
  }
}

export const openAIResponsesCodec: NativeProtocolCodec = Object.freeze({
  protocol: "openai-responses",
  streamUrl(canonical) {
    return buildNativeUrl(canonical, "/responses");
  },
  modelsUrl(canonical) {
    return buildNativeUrl(canonical, "/models");
  },
  buildHeaders(lease, mode) {
    return buildNativeHeaders(lease, mode);
  },
  buildRequestBody(request) {
    const body: Record<string, unknown> = {
      model: request.modelId,
      input: buildInput(request),
      stream: true,
    };
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.topP !== undefined) body.top_p = request.topP;
    if (request.maxOutputTokens !== undefined) body.max_output_tokens = request.maxOutputTokens;
    if (request.tools?.length) {
      body.tools = request.tools.map((tool) => ({
        type: "function",
        name: tool.function.name,
        ...(tool.function.description ? { description: tool.function.description } : {}),
        parameters: tool.function.parameters ?? { type: "object", properties: {} },
      }));
    }
    if (request.toolChoice) {
      if (request.toolChoice === "auto" || request.toolChoice === "none" || request.toolChoice === "required") {
        body.tool_choice = request.toolChoice;
      } else {
        body.tool_choice = { type: "function", name: request.toolChoice.function.name };
      }
    }
    return body;
  },
  createDecoder() {
    return new OpenAIResponsesStreamDecoder();
  },
  parseModels,
} as NativeProtocolCodec);
