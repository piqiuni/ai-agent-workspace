import type { CanonicalChatMessage } from "../providers/openaiCompatibleTypes.js";
import { AgentRuntimeError } from "./errors.js";
import type { ParsedToolCall, ToolParseResult } from "./parsing.js";
import { safeCode } from "./parsing.js";
import { sanitizeToolOutput, stableDigest } from "./security.js";
import {
  isAgentToolName,
  toolMetadata,
  validateAgentToolArguments,
  validateRelativeWorkspacePath,
} from "./tools.js";
import type {
  AgentApprovalRecord,
  AgentAuditEntry,
  AgentInFlightRecord,
  AgentModelToolCall,
  AgentRunSnapshot,
  AgentRuntimeDependencies,
  AgentTerminalStatus,
  AgentToolExecutionResult,
  AgentToolName,
  AgentToolReceipt,
} from "./types.js";
import { AGENT_ATTEMPT_SCHEMA_VERSION } from "./types.js";

const MAX_CHANGED_FILES = 200;

export interface AgentToolExecutionHost {
  readonly deps: AgentRuntimeDependencies;
  clock(): number;
  id(kind: "run" | "model" | "tool" | "approval" | "audit"): string;
  transition(
    run: AgentRunSnapshot,
    patch: Partial<AgentRunSnapshot>,
    now: number,
  ): AgentRunSnapshot;
  persist(expectedRevision: number, snapshot: AgentRunSnapshot): void;
  audit(
    run: AgentRunSnapshot,
    type: AgentAuditEntry["type"],
    status: string,
    extras?: Partial<{
      toolName: AgentToolName;
      callId: string;
      argsDigest: string;
      outcome: string;
    }>,
  ): void;
  terminalize(
    run: AgentRunSnapshot,
    status: AgentTerminalStatus,
    code: string,
    now: number,
    patch?: Partial<AgentRunSnapshot>,
  ): AgentRunSnapshot;
}

export function parseAgentToolCall(
  run: AgentRunSnapshot,
  call: AgentModelToolCall,
): ToolParseResult {
  if (!isAgentToolName(call.name)) return { ok: false, code: "unknown_tool" };
  const duplicate = run.toolAttempts.some((receipt) => receipt.toolCallId === call.id);
  if (duplicate) return { ok: false, code: "duplicate_tool_call_id" };
  let validated: ReturnType<typeof validateAgentToolArguments>;
  try {
    validated = validateAgentToolArguments(call.name, call.argumentsJson, run.policy);
  } catch (error) {
    return {
      ok: false,
      code: safeCode((error as { code?: unknown })?.code, "invalid_tool_arguments"),
    };
  }
  const meta = toolMetadata(call.name);
  if (meta.kind !== "read") {
    if (run.policy.mode !== "workspace-write") return { ok: false, code: "tool_policy_denied" };
    if (run.workspace.kind !== "isolated-worktree" || !run.workspace.writable) {
      return { ok: false, code: "workspace_write_requires_isolated_worktree" };
    }
  }
  const argsDigest = stableDigest({
    toolName: call.name,
    version: meta.version,
    arguments: validated,
  });
  return {
    ok: true,
    call: Object.freeze({
      callId: call.id,
      name: call.name,
      validatedArguments: validated,
      argsDigest,
      version: meta.version,
    }),
  };
}

export async function dispatchAgentTool(
  host: AgentToolExecutionHost,
  run: AgentRunSnapshot,
  call: ParsedToolCall,
  approvalId: string | null,
  signal: AbortSignal,
): Promise<AgentRunSnapshot> {
  const now = host.clock();
  if (signal.aborted) return host.terminalize(run, "canceled", "user_canceled_before_tool", now);
  if (run.startedAt !== null && now - run.startedAt >= run.policy.budgets.maxWallMs) {
    return host.terminalize(run, "budget_exhausted", "max_wall_ms_reached", now);
  }
  if (run.toolCalls >= run.policy.budgets.maxToolCalls) {
    return host.terminalize(run, "budget_exhausted", "max_tool_calls_reached", now);
  }
  const meta = toolMetadata(call.name);
  requireIsolatedWrite(run, meta.kind);
  const attemptId = host.id("tool");
  const inFlight: AgentInFlightRecord = Object.freeze({
    kind: "tool",
    attemptId,
    startedAt: now,
    toolCallId: call.callId,
    toolName: call.name,
    argsDigest: call.argsDigest,
    approvalId,
  });
  const fenced = host.transition(
    run,
    { toolCalls: run.toolCalls + 1, inFlight },
    now,
  );
  host.persist(run.revision, fenced);
  host.audit(fenced, "tool_dispatched", "in_flight", {
    toolName: call.name,
    callId: call.callId,
    argsDigest: call.argsDigest,
  });
  host.deps.onDispatchFenced?.(fenced);

  let raw: AgentToolExecutionResult;
  try {
    raw = await host.deps.tools.execute({
      userId: fenced.userId,
      runId: fenced.id,
      attemptId,
      toolCallId: call.callId,
      toolName: call.name,
      toolKind: meta.kind,
      arguments: call.validatedArguments,
      workspace: fenced.workspace,
      approvalId,
      signal,
    });
  } catch (error) {
    const code = safeCode(
      error && typeof error === "object" && "code" in error ? (error as { code: unknown }).code : null,
      "tool_dispatch_outcome_unknown",
    );
    return finishUnknownAgentTool(host, fenced, attemptId, call, approvalId, code);
  }

  if (!raw || typeof raw !== "object") {
    return finishUnknownAgentTool(host, fenced, attemptId, call, approvalId, "tool_result_invalid");
  }
  if (raw.status === "outcome_unknown") {
    return finishUnknownAgentTool(
      host,
      fenced,
      attemptId,
      call,
      approvalId,
      safeCode(raw.code, "tool_outcome_unknown"),
    );
  }
  if (raw.status === "succeeded") {
    if (typeof raw.output !== "string") {
      return finishUnknownAgentTool(host, fenced, attemptId, call, approvalId, "tool_result_invalid");
    }
    let changedFiles: string[] = [];
    if (raw.changedFiles !== undefined) {
      if (!Array.isArray(raw.changedFiles) || raw.changedFiles.length > MAX_CHANGED_FILES) {
        return finishUnknownAgentTool(host, fenced, attemptId, call, approvalId, "tool_changed_files_invalid");
      }
      try {
        changedFiles = raw.changedFiles.map((item) => validateRelativeWorkspacePath(item, "changedFile"));
      } catch {
        return finishUnknownAgentTool(host, fenced, attemptId, call, approvalId, "tool_changed_files_invalid");
      }
    }
    const output = sanitizeToolOutput(raw.output, fenced.policy.maxToolOutputChars);
    const receipt = makeAgentToolReceipt({
      attemptId,
      callId: call.callId,
      toolName: call.name,
      argsDigest: call.argsDigest,
      status: "succeeded",
      startedAt: now,
      endedAt: host.clock(),
      approvalId,
      changedFiles,
      code: null,
    });
    const next = completeAgentTool(host, fenced, receipt, call.callId, output, host.clock());
    host.audit(next, "tool_completed", "succeeded", {
      toolName: call.name,
      callId: call.callId,
      argsDigest: call.argsDigest,
      outcome: "succeeded",
    });
    return next;
  }
  if (raw.status === "failed_known") {
    if (raw.noSideEffects !== true || typeof raw.output !== "string") {
      return finishUnknownAgentTool(host, fenced, attemptId, call, approvalId, "tool_result_invalid");
    }
    const code = safeCode(raw.code, "tool_failed");
    const output = sanitizeToolOutput(raw.output, fenced.policy.maxToolOutputChars);
    const receipt = makeAgentToolReceipt({
      attemptId,
      callId: call.callId,
      toolName: call.name,
      argsDigest: call.argsDigest,
      status: "failed_known",
      startedAt: now,
      endedAt: host.clock(),
      approvalId,
      changedFiles: [],
      code,
    });
    const next = completeAgentTool(host, fenced, receipt, call.callId, output, host.clock());
    host.audit(next, "tool_completed", "failed_known", {
      toolName: call.name,
      callId: call.callId,
      argsDigest: call.argsDigest,
      outcome: code,
    });
    return next;
  }
  return finishUnknownAgentTool(host, fenced, attemptId, call, approvalId, "tool_result_invalid");
}

function completeAgentTool(
  host: AgentToolExecutionHost,
  run: AgentRunSnapshot,
  receipt: AgentToolReceipt,
  callId: string,
  output: string,
  now: number,
): AgentRunSnapshot {
  const message: CanonicalChatMessage = Object.freeze({
    role: "tool",
    toolCallId: callId,
    content: output,
  });
  const next = host.transition(
    run,
    {
      conversation: [...run.conversation, message],
      toolAttempts: [...run.toolAttempts, receipt],
      inFlight: null,
    },
    now,
  );
  host.persist(run.revision, next);
  return next;
}

function finishUnknownAgentTool(
  host: AgentToolExecutionHost,
  run: AgentRunSnapshot,
  attemptId: string,
  call: ParsedToolCall,
  approvalId: string | null,
  code: string,
): AgentRunSnapshot {
  const now = host.clock();
  const receipt = makeAgentToolReceipt({
    attemptId,
    callId: call.callId,
    toolName: call.name,
    argsDigest: call.argsDigest,
    status: "outcome_unknown",
    startedAt: run.inFlight?.startedAt ?? now,
    endedAt: now,
    approvalId,
    changedFiles: [],
    code,
  });
  const withReceipt = host.transition(run, { toolAttempts: [...run.toolAttempts, receipt] }, now);
  host.persist(run.revision, withReceipt);
  host.audit(withReceipt, "tool_completed", "outcome_unknown", {
    toolName: call.name,
    callId: call.callId,
    argsDigest: call.argsDigest,
    outcome: code,
  });
  return host.terminalize(withReceipt, "outcome_unknown", code, now);
}

export function recoverAgentToolInFlight(
  host: AgentToolExecutionHost,
  run: AgentRunSnapshot,
  inFlight: AgentInFlightRecord,
): AgentRunSnapshot {
  const now = host.clock();
  const toolName = inFlight.toolName ?? "workspace_read";
  const receipt = makeAgentToolReceipt({
    attemptId: inFlight.attemptId,
    callId: inFlight.toolCallId ?? "unknown-call",
    toolName,
    argsDigest: inFlight.argsDigest ?? stableDigest({ recovered: inFlight.attemptId }),
    status: "outcome_unknown",
    startedAt: inFlight.startedAt,
    endedAt: now,
    approvalId: inFlight.approvalId ?? null,
    changedFiles: [],
    code: "recovered_in_flight_tool",
  });
  const withReceipt = host.transition(run, { toolAttempts: [...run.toolAttempts, receipt] }, now);
  host.persist(run.revision, withReceipt);
  host.audit(withReceipt, "tool_completed", "outcome_unknown", {
    toolName,
    callId: receipt.toolCallId,
    argsDigest: receipt.argumentsDigest,
    outcome: "recovered_in_flight_tool",
  });
  return host.terminalize(withReceipt, "outcome_unknown", "recovered_in_flight_tool", now);
}

export async function recordDeniedAgentTool(
  host: AgentToolExecutionHost,
  run: AgentRunSnapshot,
  approval: AgentApprovalRecord,
  now: number,
): Promise<AgentRunSnapshot> {
  const receipt = makeAgentToolReceipt({
    attemptId: host.id("tool"),
    callId: approval.toolCallId,
    toolName: approval.toolName,
    argsDigest: approval.argumentsDigest,
    status: "denied",
    startedAt: approval.requestedAt,
    endedAt: now,
    approvalId: approval.id,
    changedFiles: [],
    code: "approval_denied",
  });
  const next = host.transition(run, { toolAttempts: [...run.toolAttempts, receipt] }, now);
  host.persist(run.revision, next);
  return next;
}

export function makeAgentToolReceipt(input: {
  attemptId: string;
  callId: string;
  toolName: AgentToolName;
  argsDigest: string;
  status: AgentToolReceipt["status"];
  startedAt: number;
  endedAt: number;
  approvalId: string | null;
  changedFiles: readonly string[];
  code: string | null;
}): AgentToolReceipt {
  return Object.freeze({
    schemaVersion: AGENT_ATTEMPT_SCHEMA_VERSION,
    attemptId: input.attemptId,
    toolCallId: input.callId,
    toolName: input.toolName,
    argumentsDigest: input.argsDigest,
    status: input.status,
    startedAt: input.startedAt,
    endedAt: input.endedAt,
    approvalId: input.approvalId,
    changedFiles: Object.freeze([...input.changedFiles]),
    code: input.code === null ? null : safeCode(input.code, "tool_error"),
  });
}

function requireIsolatedWrite(
  run: AgentRunSnapshot,
  kind: "read" | "write" | "command",
): void {
  if (kind === "read") return;
  if (
    run.policy.mode !== "workspace-write" ||
    run.workspace.kind !== "isolated-worktree" ||
    run.workspace.writable !== true
  ) {
    throw new AgentRuntimeError("workspace_write_requires_isolated_worktree");
  }
}
