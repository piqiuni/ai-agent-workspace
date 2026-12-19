import { createHash, randomUUID } from "node:crypto";
import type {
  CanonicalChatMessage,
  NormalizedUsage,
} from "../providers/openaiCompatibleTypes.js";
import type { SqliteModelChatStore } from "./sqliteStore.js";
import {
  ASSISTANT_SCHEMA_VERSION,
  DIRECT_CHAT_SCHEMA_VERSION,
  MODEL_ATTEMPT_SCHEMA_VERSION,
  type AssistantProfileRecord,
  type AssistantProfileView,
  type DirectChatRecord,
  type DirectChatView,
  type ModelAttemptRecord,
  type ModelAttemptState,
  type ModelAttemptUsage,
  type ModelAttemptView,
  type ModelFinishReason,
} from "./types.js";

const MAX_CONTEXT_MESSAGES = 32;
const MAX_CONTEXT_CHARS = 100_000;

export function defaultModelChatId(
  kind: "assistant" | "chat" | "message" | "attempt",
): string {
  const prefix = { assistant: "as:v1:", chat: "chat:v1:", message: "msg:v1:", attempt: "ma:v1:" }[
    kind
  ];
  return `${prefix}${randomUUID()}`;
}

export function requestFingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

export function toAssistantView(record: AssistantProfileRecord): AssistantProfileView {
  return {
    schemaVersion: ASSISTANT_SCHEMA_VERSION,
    id: record.id,
    displayName: record.displayName,
    defaultEndpointId: record.defaultEndpointId,
    defaultModelId: record.defaultModelId,
    systemPrompt: record.systemPrompt,
    temperature: record.temperature,
    maxOutputTokens: record.maxOutputTokens,
    revision: record.revision,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export function toChatView(record: DirectChatRecord): DirectChatView {
  return {
    schemaVersion: DIRECT_CHAT_SCHEMA_VERSION,
    id: record.id,
    title: record.title,
    assistantId: record.assistantId,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export function toAttemptView(record: ModelAttemptRecord): ModelAttemptView {
  return {
    schemaVersion: MODEL_ATTEMPT_SCHEMA_VERSION,
    id: record.id,
    chatId: record.chatId,
    userMessageId: record.userMessageId,
    assistantMessageId: record.assistantMessageId,
    operationId: record.operationId,
    endpointId: record.endpointId,
    modelId: record.modelId,
    state: record.state,
    finishReason: record.finishReason,
    errorCode: record.errorCode,
    errorPhase: record.errorPhase,
    usage: record.usage,
    cancelRequested: record.cancelRequested,
    createdAt: record.createdAt,
    startedAt: record.startedAt,
    settledAt: record.settledAt,
  };
}

export function isTerminalAttempt(state: ModelAttemptState): boolean {
  return state !== "queued" && state !== "in_flight";
}

export function normalizeAttemptUsage(event: { usage: NormalizedUsage }): ModelAttemptUsage {
  return {
    inputTokens: event.usage.inputTokens,
    cachedInputTokens: event.usage.cachedInputTokens,
    outputTokens: event.usage.outputTokens,
    reasoningTokens: event.usage.reasoningTokens,
    totalTokens: event.usage.totalTokens,
  };
}

export function normalizeAttemptFinishReason(reason: string): ModelFinishReason {
  if (
    reason === "stop" ||
    reason === "length" ||
    reason === "tool_calls" ||
    reason === "content_filter" ||
    reason === "unknown"
  ) {
    return reason;
  }
  return "unknown";
}

export function mapAttemptStreamError(
  code: string,
  phase: string,
  cancelRequested: boolean,
): { state: ModelAttemptState; code: string; phase: string } {
  if (code === "canceled") {
    return {
      state: cancelRequested ? "outcome_unknown" : "failed_before_dispatch",
      code: cancelRequested ? "cancel_unconfirmed" : code,
      phase,
    };
  }
  if (
    phase === "resolve" ||
    phase === "connect" ||
    code.startsWith("endpoint_") ||
    code === "credential_invalid" ||
    code === "credential_unavailable"
  ) {
    return { state: "failed_before_dispatch", code, phase };
  }
  if (code === "stream_unknown_error") {
    return { state: "outcome_unknown", code, phase };
  }
  return { state: "failed_upstream", code, phase };
}

export function buildModelChatContext(
  store: SqliteModelChatStore,
  userId: string,
  attempt: ModelAttemptRecord,
): CanonicalChatMessage[] {
  const messages = store.listMessages(userId, attempt.chatId);
  const attempts = new Map(
    store.listAttempts(userId, attempt.chatId).map((entry) => [entry.id, entry]),
  );
  const selected: CanonicalChatMessage[] = [];
  for (const message of messages) {
    if (message.id === attempt.assistantMessageId) continue;
    if (message.role === "assistant") {
      const linked = message.attemptId ? attempts.get(message.attemptId) : null;
      if (!message.content || !linked || linked.state !== "completed") continue;
    }
    selected.push({ role: message.role, content: message.content });
  }
  let chars = 0;
  const bounded: CanonicalChatMessage[] = [];
  for (let index = selected.length - 1; index >= 0; index -= 1) {
    const message = selected[index]!;
    const length =
      typeof message.content === "string"
        ? message.content.length
        : JSON.stringify(message.content).length;
    if (
      bounded.length >= MAX_CONTEXT_MESSAGES ||
      (bounded.length > 0 && chars + length > MAX_CONTEXT_CHARS)
    ) {
      break;
    }
    bounded.push(message);
    chars += length;
  }
  bounded.reverse();
  if (attempt.assistant.systemPrompt.trim()) {
    bounded.unshift({ role: "system", content: attempt.assistant.systemPrompt });
  }
  return bounded;
}
