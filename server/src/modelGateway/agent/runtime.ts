import { randomUUID } from "node:crypto";
import type {
  CanonicalChatMessage,
  CanonicalToolCall,
} from "../providers/openaiCompatibleTypes.js";
import { AgentRuntimeError } from "./errors.js";
import {
  approvalEffectDigest,
  isTerminal,
  nextKnownTotal,
  parseModelTurn,
  safeCode,
  type ParsedToolCall,
  usageTotal,
} from "./parsing.js";
import {
  createInitialConversation,
  resolveAgentRunPolicy,
} from "./policy.js";
import { deepFreeze } from "./repository.js";
import { normalizeApprovalDecision } from "./security.js";
import {
  availableAgentToolDefinitions,
  toolMetadata,
} from "./tools.js";
import {
  dispatchAgentTool,
  makeAgentToolReceipt,
  parseAgentToolCall,
  recordDeniedAgentTool,
  recoverAgentToolInFlight,
  type AgentToolExecutionHost,
} from "./toolExecution.js";
import type {
  AgentApprovalDecision,
  AgentApprovalRecord,
  AgentAuditEntry,
  AgentModelAttempt,
  AgentRunPublicView,
  AgentRunSnapshot,
  AgentRuntimeDependencies,
  AgentTerminalStatus,
  AgentToolName,
  CreateAgentRunInput,
} from "./types.js";
import { AGENT_ATTEMPT_SCHEMA_VERSION, AGENT_RUN_SCHEMA_VERSION } from "./types.js";
import { recordSpeedEvent } from "../../usage/speedTracker.js";
import { toAgentRunPublicView } from "./view.js";

export interface AgentRunExecutionOptions {
  readonly signal?: AbortSignal;
}

export interface AgentApprovalResumeInput extends AgentRunExecutionOptions {
  readonly userId: string;
  readonly runId: string;
  readonly decision: AgentApprovalDecision;
}

type ModelStepResult =
  | { readonly kind: "terminal"; readonly run: AgentRunSnapshot }
  | { readonly kind: "tool"; readonly run: AgentRunSnapshot; readonly call: ParsedToolCall };

function defaultNow(): number {
  return Date.now();
}

function defaultNewId(kind: "run" | "model" | "tool" | "approval" | "audit"): string {
  const prefix = { run: "ar", model: "ma", tool: "ta", approval: "apr", audit: "aud" }[kind];
  return `${prefix}:v1:${randomUUID()}`;
}

export class ModelAgentRuntime {
  private readonly now: () => number;
  private readonly newId: AgentRuntimeDependencies["newId"] & ((kind: "run") => string);
  private readonly active = new Set<string>();
  private readonly toolHost: AgentToolExecutionHost;

  constructor(private readonly deps: AgentRuntimeDependencies) {
    this.now = deps.now ?? defaultNow;
    this.newId = deps.newId ?? defaultNewId;
    this.toolHost = {
      deps,
      clock: () => this.clock(),
      id: (kind) => this.id(kind),
      transition: (run, patch, now) => this.transition(run, patch, now),
      persist: (expectedRevision, snapshot) => this.persist(expectedRevision, snapshot),
      audit: (run, type, status, extras) => this.audit(run, type, status, extras),
      terminalize: (run, status, code, now, patch) =>
        this.terminalize(run, status, code, now, patch),
    };
  }

  private clock(): number {
    const now = this.now();
    if (!Number.isSafeInteger(now) || now < 0) throw new AgentRuntimeError("invalid_agent_input");
    return now;
  }

  private id(kind: "run" | "model" | "tool" | "approval" | "audit"): string {
    const value = this.newId(kind);
    if (typeof value !== "string" || value.length < 1 || value.length > 160 || value.includes("\u0000")) {
      throw new AgentRuntimeError("invalid_agent_input");
    }
    return value;
  }

  private key(userId: string, runId: string): string {
    return `${userId}\u0000${runId}`;
  }

  private transition(
    run: AgentRunSnapshot,
    patch: Partial<AgentRunSnapshot>,
    now: number,
  ): AgentRunSnapshot {
    return deepFreeze({
      ...run,
      ...patch,
      revision: run.revision + 1,
      updatedAt: now,
    });
  }

  private persist(expectedRevision: number, snapshot: AgentRunSnapshot): void {
    if (!this.deps.repository.replace(expectedRevision, snapshot)) {
      throw new AgentRuntimeError("invalid_run_transition");
    }
  }

  private audit(
    run: AgentRunSnapshot,
    type: AgentAuditEntry["type"],
    status: string,
    extras: Partial<{
      toolName: AgentToolName;
      callId: string;
      argsDigest: string;
      outcome: string;
    }> = {},
  ): void {
    this.deps.repository.appendAudit({
      id: this.id("audit"),
      runId: run.id,
      userId: run.userId,
      at: run.updatedAt,
      type,
      status,
      ...extras,
    });
  }

  private terminalize(
    run: AgentRunSnapshot,
    status: AgentTerminalStatus,
    code: string,
    now: number,
    patch: Partial<AgentRunSnapshot> = {},
  ): AgentRunSnapshot {
    const next = this.transition(
      run,
      {
        ...patch,
        status,
        completedAt: now,
        pendingApproval: null,
        inFlight: null,
        terminal: Object.freeze({ code: safeCode(code, "agent_terminal"), at: now }),
      },
      now,
    );
    this.persist(run.revision, next);
    this.audit(next, "run_terminal", status, { outcome: next.terminal!.code });
    return next;
  }

  createRun(input: CreateAgentRunInput): AgentRunSnapshot {
    if (!input || typeof input !== "object") throw new AgentRuntimeError("invalid_agent_input");
    if (typeof input.userId !== "string" || !input.userId.trim() || input.userId.length > 160) {
      throw new AgentRuntimeError("invalid_agent_input");
    }
    const now = this.clock();
    const resolved = resolveAgentRunPolicy(input.model, input.workspace, input.policy);
    const conversation = createInitialConversation(input.prompt);
    const snapshot = deepFreeze<AgentRunSnapshot>({
      schemaVersion: AGENT_RUN_SCHEMA_VERSION,
      id: this.id("run"),
      userId: input.userId,
      model: resolved.model,
      workspace: resolved.workspace,
      policy: resolved.policy,
      status: "queued",
      revision: 1,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      completedAt: null,
      modelCalls: 0,
      toolCalls: 0,
      totalTokens: null,
      knownCostUsd: null,
      conversation,
      modelAttempts: [],
      toolAttempts: [],
      pendingApproval: null,
      inFlight: null,
      terminal: null,
    });
    if (!this.deps.repository.create(snapshot)) throw new AgentRuntimeError("invalid_run_transition");
    this.audit(snapshot, "run_created", "queued");
    return snapshot;
  }

  getPublicView(userId: string, runId: string): AgentRunPublicView | null {
    const run = this.deps.repository.get(userId, runId);
    return run ? toAgentRunPublicView(run) : null;
  }

  async run(
    userId: string,
    runId: string,
    options: AgentRunExecutionOptions = {},
  ): Promise<AgentRunSnapshot> {
    return this.withLock(userId, runId, async () => {
      const run = this.deps.repository.get(userId, runId);
      if (!run) throw new AgentRuntimeError("run_not_found");
      return this.driveLocked(run, options.signal ?? new AbortController().signal);
    });
  }

  async resumeApproval(input: AgentApprovalResumeInput): Promise<AgentRunSnapshot> {
    return this.withLock(input.userId, input.runId, async () => {
      const run = this.deps.repository.get(input.userId, input.runId);
      if (!run) throw new AgentRuntimeError("run_not_found");
      if (run.status !== "waiting_approval" || !run.pendingApproval) {
        throw new AgentRuntimeError("approval_not_pending");
      }
      const approval = run.pendingApproval;
      const decision = input.decision;
      if (
        !decision ||
        decision.approvalId !== approval.id ||
        decision.effectDigest !== approval.effectDigest
      ) {
        throw new AgentRuntimeError("approval_mismatch");
      }
      const now = this.clock();
      if (
        normalizeApprovalDecision(decision.decidedAt, approval.expiresAt) === "expired" ||
        decision.decidedAt < approval.requestedAt ||
        decision.decidedAt > now ||
        now > approval.expiresAt ||
        typeof decision.approved !== "boolean"
      ) {
        return this.terminalize(run, "failed", "approval_expired", now);
      }
      if (!decision.approved) {
        const denied = await recordDeniedAgentTool(this.toolHost, run, approval, now);
        const terminal = this.terminalize(denied, "rejected", "approval_denied", now);
        this.audit(terminal, "approval_decided", "denied", {
          toolName: approval.toolName,
          callId: approval.toolCallId,
          argsDigest: approval.argumentsDigest,
          outcome: "denied",
        });
        return terminal;
      }
      const approvedRun = this.transition(run, { status: "running", pendingApproval: null }, now);
      this.persist(run.revision, approvedRun);
      this.audit(approvedRun, "approval_decided", "approved", {
        toolName: approval.toolName,
        callId: approval.toolCallId,
        argsDigest: approval.argumentsDigest,
        outcome: "approved",
      });
      const call: ParsedToolCall = {
        callId: approval.toolCallId,
        name: approval.toolName,
        validatedArguments: approval.validatedArguments,
        argsDigest: approval.argumentsDigest,
        version: approval.toolVersion,
      };
      const signal = input.signal ?? new AbortController().signal;
      const afterTool = await dispatchAgentTool(this.toolHost, approvedRun, call, approval.id, signal);
      return afterTool.status === "running" ? this.driveLocked(afterTool, signal) : afterTool;
    });
  }

  cancel(userId: string, runId: string): AgentRunSnapshot {
    const run = this.deps.repository.get(userId, runId);
    if (!run) throw new AgentRuntimeError("run_not_found");
    if (isTerminal(run.status)) return run;
    if (this.active.has(this.key(userId, runId)) || run.inFlight) {
      throw new AgentRuntimeError("run_busy");
    }
    const now = this.clock();
    if (run.status === "queued") return this.terminalize(run, "canceled", "user_canceled", now);
    if (run.status === "waiting_approval" && run.pendingApproval) {
      const approval = run.pendingApproval;
      const receipt = makeAgentToolReceipt({
        attemptId: this.id("tool"),
        callId: approval.toolCallId,
        toolName: approval.toolName,
        argsDigest: approval.argumentsDigest,
        status: "not_dispatched",
        startedAt: now,
        endedAt: now,
        approvalId: approval.id,
        changedFiles: [],
        code: "run_canceled",
      });
      const withReceipt = this.transition(run, { toolAttempts: [...run.toolAttempts, receipt] }, now);
      this.persist(run.revision, withReceipt);
      return this.terminalize(withReceipt, "canceled", "user_canceled", now);
    }
    throw new AgentRuntimeError("run_busy");
  }

  private async withLock<T>(
    userId: string,
    runId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const key = this.key(userId, runId);
    if (this.active.has(key)) throw new AgentRuntimeError("run_busy");
    this.active.add(key);
    recordSpeedEvent({
      userId,
      hostId: "direct-model",
      hostName: "Direct Model",
      provider: "delegation",
      sessionId: `dm-agent:${runId}`,
      active: true,
      lifecycle: true,
      activeReason: "thinking",
      timestamp: this.clock(),
    });
    try {
      return await operation();
    } finally {
      this.active.delete(key);
      recordSpeedEvent({
        userId,
        hostId: "direct-model",
        hostName: "Direct Model",
        provider: "delegation",
        sessionId: `dm-agent:${runId}`,
        active: false,
        timestamp: this.clock(),
      });
    }
  }

  private async driveLocked(
    initial: AgentRunSnapshot,
    signal: AbortSignal,
  ): Promise<AgentRunSnapshot> {
    let run = initial;
    if (isTerminal(run.status)) return run;
    if (run.inFlight) return this.recoverInFlight(run);
    if (run.status === "waiting_approval") return run;
    const now = this.clock();
    if (signal.aborted) return this.terminalize(run, "canceled", "user_canceled_before_dispatch", now);
    if (run.status === "queued") {
      run = this.transition(run, { status: "running", startedAt: now }, now);
      this.persist(run.revision - 1, run);
      this.audit(run, "run_started", "running");
    }
    while (run.status === "running") {
      const current = this.clock();
      if (signal.aborted) return this.terminalize(run, "canceled", "user_canceled", current);
      const budgetCode = this.preModelBudgetCode(run, current);
      if (budgetCode) return this.terminalize(run, "budget_exhausted", budgetCode, current);
      const modelResult = await this.modelStep(run, signal);
      run = modelResult.run;
      if (modelResult.kind === "terminal") return run;
      run = await dispatchAgentTool(this.toolHost, run, modelResult.call, null, signal);
    }
    return run;
  }

  private preModelBudgetCode(run: AgentRunSnapshot, now: number): string | null {
    if (run.startedAt !== null && now - run.startedAt >= run.policy.budgets.maxWallMs) {
      return "max_wall_ms_reached";
    }
    if (run.modelCalls >= run.policy.budgets.maxModelCalls) return "max_model_calls_reached";
    if (
      run.policy.budgets.maxTotalTokens !== null &&
      run.totalTokens !== null &&
      run.totalTokens >= run.policy.budgets.maxTotalTokens
    ) {
      return "max_total_tokens_reached";
    }
    if (
      run.policy.budgets.maxKnownCostUsd !== null &&
      run.knownCostUsd !== null &&
      run.knownCostUsd >= run.policy.budgets.maxKnownCostUsd
    ) {
      return "max_known_cost_reached";
    }
    return null;
  }

  private async modelStep(
    run: AgentRunSnapshot,
    signal: AbortSignal,
  ): Promise<ModelStepResult> {
    const now = this.clock();
    const attemptId = this.id("model");
    const ordinal = run.modelCalls + 1;
    const attempt: AgentModelAttempt = Object.freeze({
      schemaVersion: AGENT_ATTEMPT_SCHEMA_VERSION,
      id: attemptId,
      ordinal,
      status: "in_flight",
      startedAt: now,
      endedAt: null,
      usage: null,
      costUsd: null,
      errorCode: null,
    });
    const fenced = this.transition(
      run,
      {
        modelCalls: ordinal,
        modelAttempts: [...run.modelAttempts, attempt],
        inFlight: Object.freeze({ kind: "model", attemptId, startedAt: now }),
      },
      now,
    );
    this.persist(run.revision, fenced);
    this.audit(fenced, "model_dispatched", "in_flight");
    this.deps.onDispatchFenced?.(fenced);

    let raw;
    try {
      raw = await this.deps.models.call({
        userId: fenced.userId,
        runId: fenced.id,
        attemptId,
        endpointId: fenced.model.endpointId,
        modelId: fenced.model.modelId,
        messages: fenced.conversation,
        tools: availableAgentToolDefinitions(fenced.policy),
        signal,
      });
    } catch (error) {
      const code = safeCode(
        error && typeof error === "object" && "code" in error ? (error as { code: unknown }).code : null,
        "model_dispatch_failed",
      );
      const notDispatched =
        error instanceof Error &&
        error.name === "AgentModelDispatchError" &&
        (error as { outcome?: unknown }).outcome === "not_dispatched";
      const nextAttempt = this.replaceModelAttempt(
        fenced.modelAttempts, attemptId, "failed", this.clock(), null, null, code,
      );
      return {
        kind: "terminal",
        run: this.terminalize(
          fenced,
          notDispatched ? "failed" : "outcome_unknown",
          notDispatched ? `model_not_dispatched:${code}` : "model_dispatch_outcome_unknown",
          this.clock(),
          { modelAttempts: nextAttempt, inFlight: null },
        ),
      };
    }

    const parsed = parseModelTurn(raw);
    if (!parsed.ok) {
      const nextAttempt = this.replaceModelAttempt(
        fenced.modelAttempts, attemptId, "failed", this.clock(), null, null, parsed.code,
      );
      return {
        kind: "terminal",
        run: this.terminalize(fenced, "failed", parsed.code, this.clock(), {
          modelAttempts: nextAttempt,
          inFlight: null,
        }),
      };
    }
    const turn = parsed.turn;
    const turnTotal = usageTotal(turn.usage);
    const totalTokens = nextKnownTotal(fenced.totalTokens, fenced.modelCalls - 1, turnTotal);
    const knownCostUsd = nextKnownTotal(fenced.knownCostUsd, fenced.modelCalls - 1, turn.costUsd);
    const calls: CanonicalToolCall[] = turn.toolCalls.map((call) => ({
      id: call.id,
      type: "function",
      function: { name: call.name, arguments: call.argumentsJson },
    }));
    const assistant: CanonicalChatMessage = Object.freeze({
      role: "assistant",
      content: turn.text,
      ...(calls.length > 0 ? { toolCalls: Object.freeze(calls) } : {}),
    });
    const nextAttempts = this.replaceModelAttempt(
      fenced.modelAttempts, attemptId, "completed", this.clock(), turn.usage, turn.costUsd, null,
    );
    const next = this.transition(
      fenced,
      {
        conversation: [...fenced.conversation, assistant],
        modelAttempts: nextAttempts,
        totalTokens,
        knownCostUsd,
        inFlight: null,
      },
      this.clock(),
    );
    this.persist(fenced.revision, next);
    this.audit(next, "model_completed", "completed");

    if (fenced.policy.budgets.maxTotalTokens !== null && (turnTotal === null || totalTokens === null)) {
      return {
        kind: "terminal",
        run: this.terminalize(next, "outcome_unknown", "token_budget_unverifiable", this.clock()),
      };
    }
    if (fenced.policy.budgets.maxKnownCostUsd !== null && (turn.costUsd === null || knownCostUsd === null)) {
      return {
        kind: "terminal",
        run: this.terminalize(next, "outcome_unknown", "cost_budget_unverifiable", this.clock()),
      };
    }
    if (fenced.policy.budgets.maxTotalTokens !== null && totalTokens !== null && totalTokens > fenced.policy.budgets.maxTotalTokens) {
      return { kind: "terminal", run: this.terminalize(next, "budget_exhausted", "max_total_tokens_exceeded", this.clock()) };
    }
    if (fenced.policy.budgets.maxKnownCostUsd !== null && knownCostUsd !== null && knownCostUsd > fenced.policy.budgets.maxKnownCostUsd) {
      return { kind: "terminal", run: this.terminalize(next, "budget_exhausted", "max_known_cost_exceeded", this.clock()) };
    }

    if (turn.toolCalls.length === 0) {
      if (turn.finishReason === "stop") {
        return { kind: "terminal", run: this.terminalize(next, "completed", "model_completed", this.clock()) };
      }
      if (turn.finishReason === "unknown") {
        return { kind: "terminal", run: this.terminalize(next, "outcome_unknown", "model_finish_unknown", this.clock()) };
      }
      return { kind: "terminal", run: this.terminalize(next, "failed", `model_finish_${turn.finishReason}`, this.clock()) };
    }
    if (turn.finishReason !== "tool_calls") {
      return { kind: "terminal", run: this.terminalize(next, "failed", "model_tool_call_finish_mismatch", this.clock()) };
    }

    const budgetNow = this.clock();
    if (fenced.policy.budgets.maxTotalTokens !== null && totalTokens !== null && totalTokens >= fenced.policy.budgets.maxTotalTokens) {
      return { kind: "terminal", run: this.terminalize(next, "budget_exhausted", "max_total_tokens_reached", budgetNow) };
    }
    if (fenced.policy.budgets.maxKnownCostUsd !== null && knownCostUsd !== null && knownCostUsd >= fenced.policy.budgets.maxKnownCostUsd) {
      return { kind: "terminal", run: this.terminalize(next, "budget_exhausted", "max_known_cost_reached", budgetNow) };
    }
    if (next.modelCalls >= next.policy.budgets.maxModelCalls) {
      return { kind: "terminal", run: this.terminalize(next, "budget_exhausted", "max_model_calls_reached", budgetNow) };
    }
    if (next.startedAt !== null && budgetNow - next.startedAt >= next.policy.budgets.maxWallMs) {
      return { kind: "terminal", run: this.terminalize(next, "budget_exhausted", "max_wall_ms_reached", budgetNow) };
    }

    const rawCall = turn.toolCalls[0]!;
    const parsedCall = parseAgentToolCall(next, rawCall);
    if (!parsedCall.ok) {
      this.audit(next, "tool_requested", "rejected", { callId: rawCall.id, outcome: parsedCall.code });
      return { kind: "terminal", run: this.terminalize(next, "failed", parsedCall.code, this.clock()) };
    }
    const meta = toolMetadata(parsedCall.call.name);
    this.audit(next, "tool_requested", "validated", {
      toolName: meta.name,
      callId: parsedCall.call.callId,
      argsDigest: parsedCall.call.argsDigest,
    });
    if (meta.approvalRequired) {
      const approvalNow = this.clock();
      const record: AgentApprovalRecord = Object.freeze({
        id: this.id("approval"),
        toolCallId: parsedCall.call.callId,
        toolName: meta.name,
        toolVersion: meta.version,
        argumentsDigest: parsedCall.call.argsDigest,
        validatedArguments: parsedCall.call.validatedArguments,
        effectDigest: approvalEffectDigest(
          next,
          parsedCall.call.callId,
          meta.name,
          meta.version,
          parsedCall.call.validatedArguments,
          parsedCall.call.argsDigest,
        ),
        workspaceId: next.workspace.id,
        requestedAt: approvalNow,
        expiresAt: approvalNow + next.policy.approvalTtlMs,
      });
      const waiting = this.transition(next, { status: "waiting_approval", pendingApproval: record }, approvalNow);
      this.persist(next.revision, waiting);
      this.audit(waiting, "approval_requested", "waiting_approval", {
        toolName: meta.name,
        callId: record.toolCallId,
        argsDigest: record.argumentsDigest,
      });
      return { kind: "terminal", run: waiting };
    }
    return { kind: "tool", run: next, call: parsedCall.call };
  }

  private recoverInFlight(run: AgentRunSnapshot): AgentRunSnapshot {
    const inFlight = run.inFlight!;
    if (inFlight.kind === "tool") return recoverAgentToolInFlight(this.toolHost, run, inFlight);
    const now = this.clock();
    const attempts = this.replaceModelAttempt(
      run.modelAttempts, inFlight.attemptId, "outcome_unknown", now, null, null, "recovered_in_flight_model",
    );
    const next = this.transition(run, { modelAttempts: attempts }, now);
    this.persist(run.revision, next);
    return this.terminalize(next, "outcome_unknown", "recovered_in_flight_model", now);
  }

  private replaceModelAttempt(
    attempts: readonly AgentModelAttempt[],
    attemptId: string,
    status: AgentModelAttempt["status"],
    endedAt: number,
    usage: AgentModelAttempt["usage"],
    costUsd: number | null,
    errorCode: string | null,
  ): readonly AgentModelAttempt[] {
    return Object.freeze(
      attempts.map((attempt) =>
        attempt.id === attemptId
          ? Object.freeze({ ...attempt, status, endedAt, usage, costUsd, errorCode })
          : attempt,
      ),
    );
  }
}
