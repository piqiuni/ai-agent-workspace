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

function invalidRequest(): never {
  throw new OpenAICompatibleAdapterError("invalid_request", "resolve");
}

function contentParts(
  message: Extract<CanonicalChatMessage, { role: "system" | "user" }>,
  system: boolean,
): Record<string, unknown>[] {
  if (typeof message.content === "string") return [{ text: message.content }];
  return message.content.map((part) => {
    if (part.type === "text") return { text: part.text };
    if (system) invalidRequest();
    const inline = dataImage(part.imageUrl);
    if (!inline) invalidRequest();
    return { inlineData: { mimeType: inline.mediaType, data: inline.data } };
  });
}

function objectArguments(value: string): Record<string, unknown> {
  if (!value.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    invalidRequest();
  }
  if (!isRecord(parsed)) invalidRequest();
  return parsed;
}

function buildContents(request: CanonicalChatRequest): {
  systemParts: Record<string, unknown>[];
  contents: Array<{ role: "user" | "model"; parts: Record<string, unknown>[] }>;
} {
  const systemParts: Record<string, unknown>[] = [];
  const contents: Array<{ role: "user" | "model"; parts: Record<string, unknown>[] }> = [];
  const toolNames = new Map<string, string>();
  const append = (role: "user" | "model", parts: Record<string, unknown>[]) => {
    if (parts.length === 0) return;
    const previous = contents.at(-1);
    if (previous?.role === role) previous.parts.push(...parts);
    else contents.push({ role, parts: [...parts] });
  };
  for (const message of request.messages) {
    if (message.role === "system") {
      systemParts.push(...contentParts(message, true));
      continue;
    }
    if (message.role === "user") {
      append("user", contentParts(message, false));
      continue;
    }
    if (message.role === "assistant") {
      const parts: Record<string, unknown>[] = [];
      if (typeof message.content === "string" && message.content) {
        parts.push({ text: message.content });
      }
      for (const call of message.toolCalls ?? []) {
        toolNames.set(call.id, call.function.name);
        parts.push({
          functionCall: {
            name: call.function.name,
            args: objectArguments(call.function.arguments),
          },
        });
      }
      append("model", parts);
      continue;
    }
    if (message.role !== "tool") invalidRequest();
    const name = toolNames.get(message.toolCallId);
    if (!name) invalidRequest();
    append("user", [
      {
        functionResponse: {
          name,
          response: { result: message.content },
        },
      },
    ]);
  }
  return { systemParts, contents };
}

function parseModels(payload: unknown, observedAt: number, revision: number): ModelDescriptorInput[] {
  if (!isRecord(payload) || !Array.isArray(payload.models) || payload.models.length > MAX_MODELS) {
    throw new OpenAICompatibleStreamError("models_response_invalid", "parse");
  }
  const seen = new Set<string>();
  const models: ModelDescriptorInput[] = [];
  for (const entry of payload.models) {
    if (!isRecord(entry) || typeof entry.name !== "string") {
      throw new OpenAICompatibleStreamError("models_response_invalid", "parse");
    }
    const modelId = entry.name.startsWith("models/") ? entry.name.slice("models/".length) : entry.name;
    if (!modelId || modelId.length > 200 || /[\u0000-\u001f\u007f/]/.test(modelId)) {
      throw new OpenAICompatibleStreamError("models_response_invalid", "parse");
    }
    if (seen.has(modelId)) continue;
    seen.add(modelId);
    const methods = Array.isArray(entry.supportedGenerationMethods)
      ? entry.supportedGenerationMethods.filter((value): value is string => typeof value === "string")
      : [];
    models.push({
      modelId,
      source: "discovered",
      capabilities: {
        streaming: methods.includes("streamGenerateContent") ? "supported" : "unsupported",
      },
      observedAt,
      observedEndpointRevision: revision,
    });
  }
  return models;
}

class GeminiStreamDecoder implements NativeStreamDecoder {
  private started = false;
  private finished = false;
  private toolCallCounter = 0;
  private sawToolCall = false;

  consume(_eventName: string | null, data: string): CanonicalModelEvent[] {
    if (this.finished) return [];
    let payload: Record<string, unknown>;
    try {
      payload = parseOpenAICompatibleJsonObject(data, 32);
    } catch {
      return [protocolFailure("json_invalid", "parse")];
    }
    if (payload.error !== undefined) {
      this.finished = true;
      return [{ type: "error", code: "stream_unknown_error", phase: "stream", retryable: false }];
    }
    const output: CanonicalModelEvent[] = [];
    if (!this.started) {
      this.started = true;
      output.push({
        type: "response_started",
        upstreamRequestId:
          typeof payload.responseId === "string" && payload.responseId.length <= 256
            ? payload.responseId
            : null,
      });
    }
    if (payload.candidates !== undefined) {
      if (!Array.isArray(payload.candidates) || payload.candidates.length > 1) {
        return [protocolFailure("stream_choice_count_invalid", "parse")];
      }
      const candidate = payload.candidates[0];
      if (candidate !== undefined) {
        if (!isRecord(candidate)) return [protocolFailure("stream_chunk_invalid", "parse")];
        if (candidate.content !== undefined) {
          if (!isRecord(candidate.content)) return [protocolFailure("stream_chunk_invalid", "parse")];
          const parts = candidate.content.parts;
          if (parts !== undefined && !Array.isArray(parts)) {
            return [protocolFailure("stream_chunk_invalid", "parse")];
          }
          for (const part of (parts as unknown[] | undefined) ?? []) {
            if (!isRecord(part)) return [protocolFailure("stream_chunk_invalid", "parse")];
            if (typeof part.text === "string") {
              output.push({
                type: part.thought === true ? "reasoning_delta" : "text_delta",
                text: part.text,
              });
            } else if (part.functionCall !== undefined) {
              if (
                !isRecord(part.functionCall) ||
                typeof part.functionCall.name !== "string" ||
                !isRecord(part.functionCall.args)
              ) {
                return [protocolFailure("stream_tool_call_invalid", "parse")];
              }
              output.push({
                type: "tool_call_delta",
                callId: `gemini-call-${++this.toolCallCounter}`,
                name: part.functionCall.name,
                argumentsDelta: JSON.stringify(part.functionCall.args),
              });
              this.sawToolCall = true;
            } else {
              return [protocolFailure("stream_chunk_invalid", "parse")];
            }
          }
        }
        if (candidate.finishReason !== undefined && candidate.finishReason !== null) {
          this.finished = true;
          const rawReason = finishReason(candidate.finishReason);
          output.push({
            type: "finish",
            reason:
              rawReason === "stop" && this.sawToolCall ? "tool_calls" : rawReason,
            usage: null,
          });
        }
      }
    }
    if (isRecord(payload.usageMetadata)) {
      const value = payload.usageMetadata;
      const normalized = usage({
        inputTokens: integer(value.promptTokenCount),
        cachedInputTokens: integer(value.cachedContentTokenCount),
        outputTokens: integer(value.candidatesTokenCount),
        reasoningTokens: integer(value.thoughtsTokenCount),
        totalTokens: integer(value.totalTokenCount),
      });
      const finish = output.at(-1);
      if (finish?.type === "finish") {
        output[output.length - 1] = { ...finish, usage: normalized };
      } else {
        output.push({ type: "usage", usage: normalized });
      }
    }
    return output;
  }

  finish(): CanonicalModelEvent[] {
    if (this.finished) return [];
    this.finished = true;
    return [protocolFailure("upstream_protocol_error")];
  }
}

export const geminiGenerateContentCodec: NativeProtocolCodec = Object.freeze({
  protocol: "gemini-generate-content",
  streamUrl(canonical, modelId) {
    if (!modelId || modelId.length > 200 || /[/?#\u0000-\u001f\u007f]/.test(modelId)) invalidRequest();
    return buildNativeUrl(
      canonical,
      `/models/${encodeURIComponent(modelId)}:streamGenerateContent`,
      { alt: "sse" },
    );
  },
  modelsUrl(canonical) {
    return buildNativeUrl(canonical, "/models", { pageSize: "1000" });
  },
  buildHeaders(lease, mode) {
    return buildNativeHeaders(lease, mode);
  },
  buildRequestBody(request) {
    const mapped = buildContents(request);
    const body: Record<string, unknown> = { contents: mapped.contents };
    if (mapped.systemParts.length) {
      body.systemInstruction = { parts: mapped.systemParts };
    }
    const generationConfig: Record<string, unknown> = {};
    if (request.temperature !== undefined) generationConfig.temperature = request.temperature;
    if (request.topP !== undefined) generationConfig.topP = request.topP;
    if (request.maxOutputTokens !== undefined) {
      generationConfig.maxOutputTokens = request.maxOutputTokens;
    }
    if (request.stop !== undefined) {
      generationConfig.stopSequences =
        typeof request.stop === "string" ? [request.stop] : request.stop;
    }
    if (Object.keys(generationConfig).length) body.generationConfig = generationConfig;
    if (request.tools?.length) {
      body.tools = [
        {
          functionDeclarations: request.tools.map((tool) => ({
            name: tool.function.name,
            ...(tool.function.description ? { description: tool.function.description } : {}),
            parameters: tool.function.parameters ?? { type: "object", properties: {} },
          })),
        },
      ];
    }
    if (request.toolChoice) {
      if (!request.tools?.length) invalidRequest();
      if (request.toolChoice === "auto" || request.toolChoice === "none" || request.toolChoice === "required") {
        body.toolConfig = {
          functionCallingConfig: {
            mode:
              request.toolChoice === "auto"
                ? "AUTO"
                : request.toolChoice === "none"
                  ? "NONE"
                  : "ANY",
          },
        };
      } else {
        body.toolConfig = {
          functionCallingConfig: {
            mode: "ANY",
            allowedFunctionNames: [request.toolChoice.function.name],
          },
        };
      }
    }
    return body;
  },
  createDecoder() {
    return new GeminiStreamDecoder();
  },
  parseModels,
} as NativeProtocolCodec);
