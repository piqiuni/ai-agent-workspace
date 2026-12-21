import { createHash } from "node:crypto";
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
const MAX_TRACKED_FUNCTION_CALLS = 256;
const MAX_TOOL_CALL_IDENTIFIER_CHARS = 512;
const MAX_TOOL_NAME_CHARS = 200;

interface FunctionCallState {
  callId: string;
  itemId: string | null;
  outputIndex: number | null;
  name: string;
  sawArgumentsDelta: boolean;
  argumentsHash: ReturnType<typeof createHash> | null;
  finalSeen: boolean;
  finalDigest: string | null;
}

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

function toolCallInvalid(): never {
  throw new OpenAICompatibleStreamError("stream_tool_call_invalid", "parse");
}

function optionalIdentifier(value: unknown, maxChars: number): string | null {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maxChars ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    toolCallInvalid();
  }
  return value;
}

function requiredIdentifier(value: unknown, maxChars: number): string {
  const parsed = optionalIdentifier(value, maxChars);
  if (parsed === null) toolCallInvalid();
  return parsed;
}

function argumentsDigest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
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
  private readonly functionCalls = new Map<string, FunctionCallState>();
  private readonly functionCallsByItemId = new Map<string, FunctionCallState>();
  private readonly functionCallsByOutputIndex = new Map<number, FunctionCallState>();

  private registerFunctionCall(payload: Record<string, unknown>): FunctionCallState {
    const item = isRecord(payload.item) ? payload.item : null;
    if (!item || item.type !== "function_call") toolCallInvalid();
    const callId = requiredIdentifier(item.call_id, MAX_TOOL_CALL_IDENTIFIER_CHARS);
    const name = requiredIdentifier(item.name, MAX_TOOL_NAME_CHARS);
    const itemId = optionalIdentifier(item.id, MAX_TOOL_CALL_IDENTIFIER_CHARS);
    const outputIndex = integer(payload.output_index);
    if (
      this.functionCalls.size >= MAX_TRACKED_FUNCTION_CALLS ||
      this.functionCalls.has(callId) ||
      (itemId !== null && this.functionCallsByItemId.has(itemId)) ||
      (outputIndex !== null && this.functionCallsByOutputIndex.has(outputIndex))
    ) {
      toolCallInvalid();
    }
    const state: FunctionCallState = {
      callId,
      itemId,
      outputIndex,
      name,
      sawArgumentsDelta: false,
      argumentsHash: null,
      finalSeen: false,
      finalDigest: null,
    };
    this.functionCalls.set(callId, state);
    if (itemId !== null) this.functionCallsByItemId.set(itemId, state);
    if (outputIndex !== null) this.functionCallsByOutputIndex.set(outputIndex, state);
    return state;
  }

  private attachItemId(state: FunctionCallState, itemId: string): void {
    if (state.itemId !== null && state.itemId !== itemId) toolCallInvalid();
    state.itemId = itemId;
    this.functionCallsByItemId.set(itemId, state);
  }

  private attachOutputIndex(state: FunctionCallState, outputIndex: number): void {
    if (state.outputIndex !== null && state.outputIndex !== outputIndex) toolCallInvalid();
    state.outputIndex = outputIndex;
    this.functionCallsByOutputIndex.set(outputIndex, state);
  }

  private resolveFunctionCall(ids: {
    callId?: unknown;
    itemId?: unknown;
    outputIndex?: unknown;
  }): FunctionCallState {
    const callId = optionalIdentifier(ids.callId, MAX_TOOL_CALL_IDENTIFIER_CHARS);
    const itemId = optionalIdentifier(ids.itemId, MAX_TOOL_CALL_IDENTIFIER_CHARS);
    const outputIndex = integer(ids.outputIndex);
    let state: FunctionCallState | null = null;

    if (callId !== null) {
      state = this.functionCalls.get(callId) ?? toolCallInvalid();
    }
    if (itemId !== null) {
      const mapped = this.functionCallsByItemId.get(itemId);
      if (mapped) {
        if (state && state !== mapped) toolCallInvalid();
        state = mapped;
      }
    }
    if (outputIndex !== null) {
      const mapped = this.functionCallsByOutputIndex.get(outputIndex);
      if (mapped) {
        if (state && state !== mapped) toolCallInvalid();
        state = mapped;
      }
    }
    if (!state) toolCallInvalid();
    if (itemId !== null) this.attachItemId(state, itemId);
    if (outputIndex !== null) this.attachOutputIndex(state, outputIndex);
    return state;
  }

  private consumeArgumentsDelta(state: FunctionCallState, delta: unknown): CanonicalModelEvent[] {
    if (typeof delta !== "string" || state.finalSeen) toolCallInvalid();
    state.argumentsHash ??= createHash("sha256");
    state.argumentsHash.update(delta, "utf8");
    state.sawArgumentsDelta = true;
    this.sawToolCall = true;
    return [{ type: "tool_call_delta", callId: state.callId, argumentsDelta: delta }];
  }

  private consumeFinalArguments(
    state: FunctionCallState,
    finalArguments: unknown,
  ): CanonicalModelEvent[] {
    if (typeof finalArguments !== "string") toolCallInvalid();
    const digest = argumentsDigest(finalArguments);
    if (state.finalSeen) {
      if (state.finalDigest !== digest) toolCallInvalid();
      return [];
    }
    if (state.sawArgumentsDelta) {
      if (state.argumentsHash?.digest("hex") !== digest) toolCallInvalid();
      state.argumentsHash = null;
      state.finalSeen = true;
      state.finalDigest = digest;
      return [];
    }
    state.finalSeen = true;
    state.finalDigest = digest;
    return this.consumeArgumentsDeltaWithFinal(state, finalArguments);
  }

  private consumeArgumentsDeltaWithFinal(
    state: FunctionCallState,
    finalArguments: string,
  ): CanonicalModelEvent[] {
    state.sawArgumentsDelta = true;
    this.sawToolCall = true;
    return [{ type: "tool_call_delta", callId: state.callId, argumentsDelta: finalArguments }];
  }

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
      let state: FunctionCallState;
      try {
        state = this.registerFunctionCall(payload);
      } catch {
        return [protocolFailure("stream_tool_call_invalid", "parse")];
      }
      const initialArguments = payload.item.arguments;
      if (initialArguments !== undefined && typeof initialArguments !== "string") {
        return [protocolFailure("stream_tool_call_invalid", "parse")];
      }
      if (initialArguments) {
        state.argumentsHash = createHash("sha256").update(initialArguments, "utf8");
        state.sawArgumentsDelta = true;
      }
      this.sawToolCall = true;
      return [
        {
          type: "tool_call_delta",
          callId: state.callId,
          name: state.name,
          argumentsDelta: initialArguments ?? "",
        },
      ];
    }
    if (type === "response.function_call_arguments.delta") {
      try {
        const state = this.resolveFunctionCall({
          callId: payload.call_id,
          itemId: payload.item_id,
          outputIndex: payload.output_index,
        });
        return this.consumeArgumentsDelta(state, payload.delta);
      } catch {
        return [protocolFailure("stream_tool_call_invalid", "parse")];
      }
    }
    if (type === "response.function_call_arguments.done") {
      try {
        const state = this.resolveFunctionCall({
          callId: payload.call_id,
          itemId: payload.item_id,
          outputIndex: payload.output_index,
        });
        return this.consumeFinalArguments(state, payload.arguments);
      } catch {
        return [protocolFailure("stream_tool_call_invalid", "parse")];
      }
    }
    if (type === "response.output_item.done") {
      if (!isRecord(payload.item) || payload.item.type !== "function_call") return [];
      try {
        const state = this.resolveFunctionCall({
          callId: payload.item.call_id,
          itemId: payload.item.id,
          outputIndex: payload.output_index,
        });
        if (
          payload.item.name !== undefined &&
          requiredIdentifier(payload.item.name, MAX_TOOL_NAME_CHARS) !== state.name
        ) {
          toolCallInvalid();
        }
        if (payload.item.arguments === undefined) return [];
        return this.consumeFinalArguments(state, payload.item.arguments);
      } catch {
        return [protocolFailure("stream_tool_call_invalid", "parse")];
      }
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
