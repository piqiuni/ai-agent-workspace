import type {
  NormalizedUsage,
} from "../providers/openaiCompatibleTypes.js";
import { stableDigest } from "./security.js";
import type {
  AgentModelToolCall,
  AgentModelTurn,
  AgentRunSnapshot,
  AgentTerminalStatus,
  AgentToolName,
  AgentValidatedToolArguments,
} from "./types.js";

const TERMINAL_STATUSES = new Set<AgentTerminalStatus>([
  "completed",
  "failed",
  "rejected",
  "canceled",
  "budget_exhausted",
  "outcome_unknown",
]);
const FINISH_REASONS = new Set(["stop", "tool_calls", "length", "content_filter", "unknown"]);
const MAX_MODEL_TEXT_CHARS = 524_288;
const MAX_ARGUMENT_JSON_CHARS = 262_144;
const CODE_PATTERN = /^[a-z0-9][a-z0-9:_.-]{0,127}$/iu;

export interface NormalizedTurn {
  readonly text: string | null;
  readonly toolCalls: readonly AgentModelToolCall[];
  readonly finishReason: AgentModelTurn["finishReason"];
  readonly usage: NormalizedUsage;
  readonly costUsd: number | null;
}

export type TurnParseResult =
  | { readonly ok: true; readonly turn: NormalizedTurn }
  | { readonly ok: false; readonly code: string };

export interface ParsedToolCall {
  readonly callId: string;
  readonly name: AgentToolName;
  readonly validatedArguments: AgentValidatedToolArguments;
  readonly argsDigest: string;
  readonly version: string;
}

export type ToolParseResult =
  | { readonly ok: true; readonly call: ParsedToolCall }
  | { readonly ok: false; readonly code: string };

export function isTerminal(
  status: AgentRunSnapshot["status"],
): status is AgentTerminalStatus {
  return TERMINAL_STATUSES.has(status as AgentTerminalStatus);
}

export function safeCode(value: unknown, fallback: string): string {
  return typeof value === "string" && CODE_PATTERN.test(value) ? value : fallback;
}

function validUsageNumber(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
}

export function parseModelTurn(raw: AgentModelTurn): TurnParseResult {
  if (!raw || typeof raw !== "object") return { ok: false, code: "invalid_model_response" };
  if (raw.text !== null && (typeof raw.text !== "string" || raw.text.length > MAX_MODEL_TEXT_CHARS)) {
    return { ok: false, code: "invalid_model_text" };
  }
  if (typeof raw.text === "string" && raw.text.includes("\u0000")) {
    return { ok: false, code: "invalid_model_text" };
  }
  if (!Array.isArray(raw.toolCalls)) return { ok: false, code: "invalid_model_tool_calls" };
  if (raw.toolCalls.length > 1) return { ok: false, code: "parallel_tool_calls_unsupported" };
  if (!FINISH_REASONS.has(raw.finishReason)) {
    return { ok: false, code: "invalid_model_finish_reason" };
  }
  const toolCalls: AgentModelToolCall[] = [];
  for (const candidate of raw.toolCalls) {
    if (
      !candidate ||
      typeof candidate !== "object" ||
      typeof candidate.id !== "string" ||
      !/^[A-Za-z0-9._:-]{1,128}$/u.test(candidate.id) ||
      typeof candidate.name !== "string" ||
      candidate.name.length > 128 ||
      typeof candidate.argumentsJson !== "string" ||
      candidate.argumentsJson.length > MAX_ARGUMENT_JSON_CHARS
    ) {
      return { ok: false, code: "invalid_model_tool_call" };
    }
    toolCalls.push(Object.freeze({ ...candidate }));
  }
  const usage = raw.usage;
  if (
    !usage ||
    typeof usage !== "object" ||
    !validUsageNumber(usage.inputTokens) ||
    !validUsageNumber(usage.cachedInputTokens) ||
    !validUsageNumber(usage.outputTokens) ||
    !validUsageNumber(usage.reasoningTokens) ||
    !validUsageNumber(usage.totalTokens)
  ) {
    return { ok: false, code: "invalid_model_usage" };
  }
  const costUsd =
    raw.costUsd === null
      ? null
      : typeof raw.costUsd === "number" && Number.isFinite(raw.costUsd) && raw.costUsd >= 0
        ? raw.costUsd
        : undefined;
  if (costUsd === undefined) return { ok: false, code: "invalid_model_cost" };
  return {
    ok: true,
    turn: Object.freeze({
      text: raw.text,
      toolCalls: Object.freeze(toolCalls),
      finishReason: raw.finishReason,
      usage: Object.freeze({ ...usage }),
      costUsd,
    }),
  };
}

export function usageTotal(usage: NormalizedUsage): number | null {
  if (usage.totalTokens !== null) return usage.totalTokens;
  if (usage.inputTokens !== null && usage.outputTokens !== null) {
    return usage.inputTokens + usage.outputTokens;
  }
  return null;
}

export function nextKnownTotal(
  previous: number | null,
  previousCalls: number,
  addition: number | null,
): number | null {
  if (addition === null) return null;
  if (previousCalls > 0 && previous === null) return null;
  return (previous ?? 0) + addition;
}

export function approvalEffectDigest(
  run: AgentRunSnapshot,
  callId: string,
  toolName: AgentToolName,
  version: string,
  validatedArguments: AgentValidatedToolArguments,
  argsDigest: string,
): string {
  return stableDigest({
    schemaVersion: "agent-tool-approval-v1",
    runId: run.id,
    workspaceId: run.workspace.id,
    workspaceKind: run.workspace.kind,
    isolationId: run.workspace.isolationId ?? null,
    toolCallId: callId,
    toolName,
    toolVersion: version,
    validatedArguments,
    argsDigest,
  });
}
