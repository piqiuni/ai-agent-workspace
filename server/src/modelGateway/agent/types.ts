import type {
  CanonicalChatMessage,
  CanonicalToolDefinition,
  NormalizedUsage,
} from "../providers/openaiCompatibleTypes.js";
import type { ModelCapabilities } from "../types.js";

export const AGENT_RUN_SCHEMA_VERSION = "model-agent-run-v1" as const;
export const AGENT_ATTEMPT_SCHEMA_VERSION = "model-agent-attempt-v1" as const;

export type AgentRunMode = "read-only" | "workspace-write";

export type AgentRunStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "rejected"
  | "canceled"
  | "budget_exhausted"
  | "outcome_unknown";

export type AgentTerminalStatus = Extract<
  AgentRunStatus,
  "completed" | "failed" | "rejected" | "canceled" | "budget_exhausted" | "outcome_unknown"
>;

export type AgentToolKind = "read" | "write" | "command";
export type AgentToolName =
  | "workspace_list"
  | "workspace_read"
  | "workspace_search"
  | "workspace_write"
  | "run_validation";

export interface AgentWorkspaceAuthority {
  readonly kind: "verified-workspace" | "isolated-worktree";
  readonly id: string;
  readonly verified: true;
  readonly canonicalRootToken: string;
  readonly sourceWorkspaceId?: string;
  readonly isolationId?: string;
  readonly writable: boolean;
}

export interface AgentRunBudgetPolicy {
  readonly maxModelCalls: number;
  readonly maxToolCalls: number;
  readonly maxTotalTokens: number | null;
  readonly maxWallMs: number;
  readonly maxKnownCostUsd: number | null;
}

export interface AgentRunPolicy {
  readonly mode?: AgentRunMode;
  readonly budgets?: Partial<AgentRunBudgetPolicy>;
  readonly allowedChecks?: readonly string[];
  readonly maxToolOutputChars?: number;
  readonly approvalTtlMs?: number;
}

export interface ResolvedAgentRunPolicy {
  readonly mode: AgentRunMode;
  readonly budgets: AgentRunBudgetPolicy;
  readonly allowedChecks: readonly string[];
  readonly maxToolOutputChars: number;
  readonly approvalTtlMs: number;
}

export interface AgentModelProfile {
  readonly endpointId: string;
  readonly modelId: string;
  readonly capabilities: ModelCapabilities;
  readonly costBasis: "known" | "unpriced";
}

export interface AgentModelToolCall {
  readonly id: string;
  readonly name: string;
  readonly argumentsJson: string;
}

export interface AgentModelTurn {
  readonly text: string | null;
  readonly toolCalls: readonly AgentModelToolCall[];
  readonly finishReason: "stop" | "tool_calls" | "length" | "content_filter" | "unknown";
  readonly usage: NormalizedUsage;
  readonly costUsd: number | null;
  readonly upstreamRequestId: string | null;
}

export interface AgentModelRequest {
  readonly userId: string;
  readonly runId: string;
  readonly attemptId: string;
  readonly endpointId: string;
  readonly modelId: string;
  readonly messages: readonly CanonicalChatMessage[];
  readonly tools: readonly CanonicalToolDefinition[];
  readonly signal: AbortSignal;
}

export interface AgentModelPort {
  call(request: AgentModelRequest): Promise<AgentModelTurn>;
}

export type AgentDispatchErrorOutcome = "not_dispatched" | "unknown";

export class AgentModelDispatchError extends Error {
  constructor(
    readonly code: string,
    readonly outcome: AgentDispatchErrorOutcome,
  ) {
    super(code);
    this.name = "AgentModelDispatchError";
  }
}

export interface AgentValidatedToolArguments {
  readonly name: AgentToolName;
  readonly path?: string;
  readonly limit?: number;
  readonly maxBytes?: number;
  readonly query?: string;
  readonly maxResults?: number;
  readonly content?: string;
  readonly check?: string;
  readonly timeoutSeconds?: number;
}

export interface AgentToolExecuteRequest {
  readonly userId: string;
  readonly runId: string;
  readonly attemptId: string;
  readonly toolCallId: string;
  readonly toolName: AgentToolName;
  readonly toolKind: AgentToolKind;
  readonly arguments: AgentValidatedToolArguments;
  readonly workspace: AgentWorkspaceAuthority;
  readonly approvalId: string | null;
  readonly signal: AbortSignal;
}

export type AgentToolExecutionResult =
  | {
      readonly status: "succeeded";
      readonly output: string;
      readonly changedFiles?: readonly string[];
    }
  | {
      readonly status: "failed_known";
      readonly code: string;
      readonly output: string;
      readonly noSideEffects: true;
    }
  | {
      readonly status: "outcome_unknown";
      readonly code: string;
    };

export interface AgentToolExecutor {
  execute(request: AgentToolExecuteRequest): Promise<AgentToolExecutionResult>;
}

export interface AgentApprovalRecord {
  readonly id: string;
  readonly toolCallId: string;
  readonly toolName: AgentToolName;
  readonly toolVersion: string;
  readonly argumentsDigest: string;
  readonly validatedArguments: AgentValidatedToolArguments;
  readonly effectDigest: string;
  readonly workspaceId: string;
  readonly requestedAt: number;
  readonly expiresAt: number;
}

export interface AgentApprovalDecision {
  readonly approvalId: string;
  readonly effectDigest: string;
  readonly approved: boolean;
  readonly decidedAt: number;
}

export interface AgentModelAttempt {
  readonly schemaVersion: typeof AGENT_ATTEMPT_SCHEMA_VERSION;
  readonly id: string;
  readonly ordinal: number;
  readonly status: "in_flight" | "completed" | "failed" | "outcome_unknown";
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly usage: NormalizedUsage | null;
  readonly costUsd: number | null;
  readonly errorCode: string | null;
}

export interface AgentToolReceipt {
  readonly schemaVersion: typeof AGENT_ATTEMPT_SCHEMA_VERSION;
  readonly attemptId: string;
  readonly toolCallId: string;
  readonly toolName: AgentToolName;
  readonly argumentsDigest: string;
  readonly status: "succeeded" | "failed_known" | "denied" | "outcome_unknown" | "not_dispatched";
  readonly startedAt: number;
  readonly endedAt: number;
  readonly approvalId: string | null;
  readonly changedFiles: readonly string[];
  readonly code: string | null;
}

export interface AgentInFlightRecord {
  readonly kind: "model" | "tool";
  readonly attemptId: string;
  readonly startedAt: number;
  readonly toolCallId?: string;
  readonly toolName?: AgentToolName;
  readonly argsDigest?: string;
  readonly approvalId?: string | null;
}

export interface AgentRunTerminalReason {
  readonly code: string;
  readonly at: number;
}

export interface AgentRunSnapshot {
  readonly schemaVersion: typeof AGENT_RUN_SCHEMA_VERSION;
  readonly id: string;
  readonly userId: string;
  readonly model: AgentModelProfile;
  readonly workspace: AgentWorkspaceAuthority;
  readonly policy: ResolvedAgentRunPolicy;
  readonly status: AgentRunStatus;
  readonly revision: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly startedAt: number | null;
  readonly completedAt: number | null;
  readonly modelCalls: number;
  readonly toolCalls: number;
  readonly totalTokens: number | null;
  readonly knownCostUsd: number | null;
  readonly conversation: readonly CanonicalChatMessage[];
  readonly modelAttempts: readonly AgentModelAttempt[];
  readonly toolAttempts: readonly AgentToolReceipt[];
  readonly pendingApproval: AgentApprovalRecord | null;
  readonly inFlight: AgentInFlightRecord | null;
  readonly terminal: AgentRunTerminalReason | null;
}

export interface AgentAuditEntry {
  readonly id: string;
  readonly runId: string;
  readonly userId: string;
  readonly at: number;
  readonly type:
    | "run_created"
    | "run_started"
    | "model_dispatched"
    | "model_completed"
    | "tool_requested"
    | "approval_requested"
    | "approval_decided"
    | "tool_dispatched"
    | "tool_completed"
    | "run_terminal";
  readonly status: string;
  readonly toolName?: AgentToolName;
  readonly callId?: string;
  readonly argsDigest?: string;
  readonly outcome?: string;
}

export interface AgentRunRepository {
  create(snapshot: AgentRunSnapshot): boolean;
  get(userId: string, runId: string): AgentRunSnapshot | null;
  replace(expectedRevision: number, snapshot: AgentRunSnapshot): boolean;
  appendAudit(entry: AgentAuditEntry): void;
  listAudit(userId: string, runId: string): readonly AgentAuditEntry[];
}

export interface AgentRuntimeDependencies {
  readonly repository: AgentRunRepository;
  readonly models: AgentModelPort;
  readonly tools: AgentToolExecutor;
  readonly now?: () => number;
  readonly newId?: (kind: "run" | "model" | "tool" | "approval" | "audit") => string;
  readonly onDispatchFenced?: (snapshot: AgentRunSnapshot) => void;
}

export interface CreateAgentRunInput {
  readonly userId: string;
  readonly model: AgentModelProfile;
  readonly workspace: AgentWorkspaceAuthority;
  readonly prompt: string;
  readonly policy?: AgentRunPolicy;
}

export interface AgentRunPublicView {
  readonly id: string;
  readonly status: AgentRunStatus;
  readonly revision: number;
  readonly mode: AgentRunMode;
  readonly workspaceId: string;
  readonly modelId: string;
  readonly modelCalls: number;
  readonly toolCalls: number;
  readonly totalTokens: number | null;
  readonly knownCostUsd: number | null;
  readonly pendingApproval: {
    readonly id: string;
    readonly toolName: AgentToolName;
    readonly argumentsDigest: string;
    readonly expiresAt: number;
  } | null;
  readonly toolReceipts: readonly Omit<AgentToolReceipt, "approvalId">[];
  readonly terminalCode: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}
