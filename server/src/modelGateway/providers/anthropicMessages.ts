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
  dataImage,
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

function textBlock(text: string): Record<string, unknown> {
  return { type: "text", text };
}

function userBlocks(message: CanonicalChatMessage): Record<string, unknown>[] {
  if (message.role !== "system" && message.role !== "user") return [];
  if (typeof message.content === "string") return [textBlock(message.content)];
  return message.content.map((part) => {
    if (part.type === "text") return textBlock(part.text);
    const inline = dataImage(part.imageUrl);
    if (inline) {
      return {
        type: "image",
        source: {
          type: "base64",
          media_type: inline.mediaType,
          data: inline.data,
        },
      };
    }
    if (part.imageUrl.startsWith("https://")) {
      return { type: "image", source: { type: "url", url: part.imageUrl } };
    }
    throw new OpenAICompatibleStreamError("stream_chunk_invalid", "parse");
  });
}

function parseToolInput(value: string): Record<string, unknown> {
  if (!value.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new OpenAICompatibleStreamError("stream_tool_call_invalid", "parse");
  }
  if (!isRecord(parsed)) {
    throw new OpenAICompatibleStreamError("stream_tool_call_invalid", "parse");
  }
  return parsed;
}

function buildMessages(request: CanonicalChatRequest): {
  system: string | undefined;
  messages: Array<{ role: "user" | "assistant"; content: Record<string, unknown>[] }>;
} {
  const systemParts: string[] = [];
  const messages: Array<{ role: "user" | "assistant"; content: Record<string, unknown>[] }> = [];
  const append = (role: "user" | "assistant", blocks: Record<string, unknown>[]) => {
    if (blocks.length === 0) return;
    const previous = messages.at(-1);
    if (previous?.role === role) previous.content.push(...blocks);
    else messages.push({ role, content: [...blocks] });
  };
  for (const message of request.messages) {
    if (message.role === "system") {
      if (typeof message.content === "string") {
        systemParts.push(message.content);
      } else if (message.content.every((part) => part.type === "text")) {
        systemParts.push(
          message.content.map((part) => (part.type === "text" ? part.text : "")).join("\n"),
        );
      } else {
        throw new OpenAICompatibleStreamError("stream_chunk_invalid", "parse");
      }
      continue;
    }
    if (message.role === "user") {
      append("user", userBlocks(message));
      continue;
    }
    if (message.role === "assistant") {
      const blocks: Record<string, unknown>[] = [];
      if (typeof message.content === "string" && message.content) {
        blocks.push(textBlock(message.content));
      }
      for (const call of message.toolCalls ?? []) {
        blocks.push({
          type: "tool_use",
          id: call.id,
          name: call.function.name,
          input: parseToolInput(call.function.arguments),
        });
      }
      append("assistant", blocks);
      continue;
    }
    if (message.role !== "tool") invalidRequest();
    append("user", [
      {
        type: "tool_result",
        tool_use_id: message.toolCallId,
        content: message.content,
      },
    ]);
  }
  return { system: systemParts.length ? systemParts.join("\n\n") : undefined, messages };
}

function parseModels(payload: unknown, observedAt: number, revision: number): ModelDescriptorInput[] {
  if (!isRecord(payload) || !Array.isArray(payload.data) || payload.data.length > MAX_MODELS) {
    throw new OpenAICompatibleStreamError("models_response_invalid", "parse");
  }
  const models: ModelDescriptorInput[] = [];
  const seen = new Set<string>();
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

class AnthropicStreamDecoder implements NativeStreamDecoder {
  private readonly toolIds = new Map<number, string>();
  private inputTokens: number | null = null;
  private outputTokens: number | null = null;
  private cachedInputTokens: number | null = null;
  private started = false;
  private finished = false;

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
    if (type === "ping") return [];
    if (type === "error") {
      this.finished = true;
      return [{ type: "error", code: "stream_unknown_error", phase: "stream", retryable: false }];
    }
    if (type === "message_start") {
      if (this.started || !isRecord(payload.message)) {
        return [protocolFailure("stream_chunk_invalid", "parse")];
      }
      this.started = true;
      const message = payload.message;
      const usageValue = isRecord(message.usage) ? message.usage : {};
      this.inputTokens = integer(usageValue.input_tokens);
      this.cachedInputTokens = integer(usageValue.cache_read_input_tokens);
      const output: CanonicalModelEvent[] = [];
      if (typeof message.id === "string" && message.id.length <= 256) {
        output.push({ type: "response_started", upstreamRequestId: message.id });
      }
      output.push({
        type: "usage",
        usage: usage({
          inputTokens: this.inputTokens,
          cachedInputTokens: this.cachedInputTokens,
          outputTokens: integer(usageValue.output_tokens),
        }),
      });
      return output;
    }
    if (!this.started) return [protocolFailure("stream_chunk_invalid", "parse")];
    if (type === "content_block_start") {
      if (!Number.isSafeInteger(payload.index) || !isRecord(payload.content_block)) {
        return [protocolFailure("stream_chunk_invalid", "parse")];
      }
      const index = payload.index as number;
      const block = payload.content_block;
      if (block.type === "text") {
        return typeof block.text === "string" && block.text
          ? [{ type: "text_delta", text: block.text }]
          : [];
      }
      if (block.type === "thinking") {
        return typeof block.thinking === "string" && block.thinking
          ? [{ type: "reasoning_delta", text: block.thinking }]
          : [];
      }
      if (block.type === "tool_use") {
        if (typeof block.id !== "string" || typeof block.name !== "string") {
          return [protocolFailure("stream_tool_call_invalid", "parse")];
        }
        this.toolIds.set(index, block.id);
        return [
          {
            type: "tool_call_delta",
            callId: block.id,
            name: block.name,
            argumentsDelta: "",
          },
        ];
      }
      return [];
    }
    if (type === "content_block_delta") {
      if (!Number.isSafeInteger(payload.index) || !isRecord(payload.delta)) {
        return [protocolFailure("stream_chunk_invalid", "parse")];
      }
      const index = payload.index as number;
      const delta = payload.delta;
      if (delta.type === "text_delta" && typeof delta.text === "string") {
        return [{ type: "text_delta", text: delta.text }];
      }
      if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
        return [{ type: "reasoning_delta", text: delta.thinking }];
      }
      if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
        const callId = this.toolIds.get(index);
        if (!callId) return [protocolFailure("stream_tool_call_invalid", "parse")];
        return [
          {
            type: "tool_call_delta",
            callId,
            argumentsDelta: delta.partial_json,
          },
        ];
      }
      return [];
    }
    if (type === "message_delta") {
      const usageValue = isRecord(payload.usage) ? payload.usage : {};
      this.outputTokens = integer(usageValue.output_tokens);
      this.finished = true;
      return [
        {
          type: "finish",
          reason: finishReason(payload.delta && isRecord(payload.delta) ? payload.delta.stop_reason : null),
          usage: usage({
            inputTokens: this.inputTokens,
            cachedInputTokens: this.cachedInputTokens,
            outputTokens: this.outputTokens,
          }),
        },
      ];
    }
    if (type === "message_stop") {
      if (!this.finished) return [protocolFailure("stream_chunk_invalid", "parse")];
      this.finished = true;
      return [];
    }
    return [];
  }

  finish(): CanonicalModelEvent[] {
    if (this.finished) return [];
    this.finished = true;
    return [protocolFailure("upstream_protocol_error")];
  }
}

export const anthropicMessagesCodec: NativeProtocolCodec = Object.freeze({
  protocol: "anthropic-messages",
  streamUrl(canonical) {
    return buildNativeUrl(canonical, "/messages");
  },
  modelsUrl(canonical) {
    return buildNativeUrl(canonical, "/models", { limit: "1000" });
  },
  buildHeaders(lease, mode) {
    return buildNativeHeaders(lease, mode);
  },
  buildRequestBody(request) {
    const mapped = buildMessages(request);
    const body: Record<string, unknown> = {
      model: request.modelId,
      max_tokens: request.maxOutputTokens ?? 1024,
      messages: mapped.messages,
      stream: true,
    };
    if (mapped.system) body.system = mapped.system;
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.topP !== undefined) body.top_p = request.topP;
    if (request.stop !== undefined) {
      body.stop_sequences = typeof request.stop === "string" ? [request.stop] : request.stop;
    }
    if (request.tools?.length) {
      body.tools = request.tools.map((tool) => ({
        name: tool.function.name,
        ...(tool.function.description ? { description: tool.function.description } : {}),
        input_schema: tool.function.parameters ?? { type: "object", properties: {} },
      }));
    }
    if (request.toolChoice) {
      if (request.toolChoice === "auto" || request.toolChoice === "none") {
        body.tool_choice = { type: request.toolChoice };
      } else if (request.toolChoice === "required") {
        body.tool_choice = { type: "any" };
      } else {
        body.tool_choice = { type: "tool", name: request.toolChoice.function.name };
      }
    }
    return body;
  },
  createDecoder() {
    return new AnthropicStreamDecoder();
  },
  parseModels,
} as NativeProtocolCodec);
