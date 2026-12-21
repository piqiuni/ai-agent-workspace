import {
  OpenAICompatibleAdapterError,
} from "../providers/openaiCompatibleTypes.js";
import type { ModelChatEventHub } from "./eventHub.js";
import type { DirectModelAdapter } from "./modelAdapter.js";
import type { SqliteModelChatStore } from "./sqliteStore.js";
import {
  buildModelChatContext,
  isTerminalAttempt,
  mapAttemptStreamError,
  normalizeAttemptFinishReason,
  normalizeAttemptUsage,
} from "./serviceHelpers.js";
import type { ModelAttemptUsage } from "./types.js";

interface ModelChatAttemptExecution {
  readonly store: SqliteModelChatStore;
  readonly adapter: DirectModelAdapter;
  readonly eventHub: ModelChatEventHub;
  readonly clock: () => number;
}

type AttemptSettlement = Parameters<SqliteModelChatStore["settleAttempt"]>[2];

function settle(
  execution: ModelChatAttemptExecution,
  userId: string,
  attemptId: string,
  settlement: AttemptSettlement,
): void {
  const settled = execution.store.settleAttempt(userId, attemptId, settlement);
  if (settled.event.seq > 0) {
    execution.eventHub.publish(userId, attemptId, settled.event);
  }
}

export async function executeModelChatAttempt(
  execution: ModelChatAttemptExecution,
  userId: string,
  attemptId: string,
  controller: AbortController,
): Promise<void> {
  const { store } = execution;
  try {
    if (!store.markAttemptInFlight(userId, attemptId, execution.clock())) return;
    const attempt = store.getAttempt(userId, attemptId);
    if (!attempt) return;
    const messages = buildModelChatContext(store, userId, attempt);
    let usage: ModelAttemptUsage | null = null;
    let settled = false;
    for await (const event of execution.adapter.streamChat({
      userId,
      endpointId: attempt.endpointId,
      modelId: attempt.modelId,
      messages,
      temperature: attempt.assistant.temperature ?? undefined,
      maxOutputTokens: attempt.assistant.maxOutputTokens ?? undefined,
      includeUsage: true,
      signal: controller.signal,
    })) {
      if (settled) break;
      if (event.type === "response_started" || event.type === "tool_call_delta") {
        if (event.type === "tool_call_delta") {
          settle(execution, userId, attemptId, {
            state: "failed_upstream",
            finishReason: null,
            errorCode: "tool_calling_disallowed",
            errorPhase: "stream",
            usage,
            settledAt: execution.clock(),
          });
          settled = true;
        }
        continue;
      }
      if (event.type === "text_delta") {
        const persisted = store.appendTextDelta(
          userId,
          attemptId,
          event.text,
          execution.clock(),
        );
        execution.eventHub.publish(userId, attemptId, persisted);
        continue;
      }
      if (event.type === "reasoning_delta") {
        const persisted = store.appendEvent(
          userId,
          attemptId,
          "reasoning_delta",
          { delta: event.text },
          execution.clock(),
        );
        execution.eventHub.publish(userId, attemptId, persisted);
        continue;
      }
      if (event.type === "usage") {
        usage = normalizeAttemptUsage(event);
        const persisted = store.appendEvent(
          userId,
          attemptId,
          "usage",
          { usage },
          execution.clock(),
        );
        execution.eventHub.publish(userId, attemptId, persisted);
        continue;
      }
      if (event.type === "finish") {
        usage = event.usage ? normalizeAttemptUsage({ usage: event.usage }) : usage;
        settle(execution, userId, attemptId, {
          state: "completed",
          finishReason: normalizeAttemptFinishReason(event.reason),
          errorCode: null,
          errorPhase: null,
          usage,
          settledAt: execution.clock(),
        });
        settled = true;
        continue;
      }
      if (event.type === "error") {
        const latest = store.getAttempt(userId, attemptId);
        const mapped = mapAttemptStreamError(
          event.code,
          event.phase,
          latest?.cancelRequested ?? false,
        );
        settle(execution, userId, attemptId, {
          state: mapped.state,
          finishReason: null,
          errorCode: mapped.code,
          errorPhase: mapped.phase,
          usage,
          settledAt: execution.clock(),
        });
        settled = true;
      }
    }
    if (!settled) {
      settle(execution, userId, attemptId, {
        state: "outcome_unknown",
        finishReason: null,
        errorCode: "stream_ended_without_finish",
        errorPhase: "completed",
        usage,
        settledAt: execution.clock(),
      });
    }
  } catch (error) {
    const current = store.getAttempt(userId, attemptId);
    if (!current || isTerminalAttempt(current.state)) return;
    if (error instanceof OpenAICompatibleAdapterError) {
      const mapped = mapAttemptStreamError(error.code, error.phase, current.cancelRequested);
      settle(execution, userId, attemptId, {
        state: mapped.state,
        finishReason: null,
        errorCode: mapped.code,
        errorPhase: mapped.phase,
        usage: current.usage,
        settledAt: execution.clock(),
      });
      return;
    }
    settle(execution, userId, attemptId, {
      state: "outcome_unknown",
      finishReason: null,
      errorCode: current.cancelRequested ? "cancel_unconfirmed" : "internal_stream_failure",
      errorPhase: "completed",
      usage: current.usage,
      settledAt: execution.clock(),
    });
  }
}
