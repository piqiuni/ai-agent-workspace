import crypto from "node:crypto";
import type {
  DelegationPlan,
  DelegationQueueExecutionStatus,
} from "../contracts.js";
import {
  claimDelegationReviewReinjection,
  finishDelegationReviewReinjection,
  getConversationState,
  getHost,
  listHostEvents,
  releaseBlockedDelegationReviewReinjection,
  type DelegationReviewControllerRow,
  type DelegationReviewRow,
} from "../db.js";
import type {
  DelegationReviewRoundsProjection,
  DelegationReviewWorkerEvidence,
} from "../delegationReviewRoundsContract.js";
import { redactRuntimeSecrets } from "../delegationRuntime.js";
import { isHostDisabled } from "../hostDisabled.js";
import { observedConnectionFor } from "../hub.js";
import { redactAbsolutePaths } from "../probe.js";
import {
  injectSessionText,
  SessionInjectionError,
} from "../sessionInjection.js";
import {
  ROUND_AGGREGATION_MAX_BYTES,
  type DelegationRoundAggregation,
  type DelegationRoundAggregationPlanItem,
  type DelegationRoundAggregationReinjection,
  type DelegationRoundAggregationStatus,
  type DelegationRoundControllerState,
  type RoundSessionInjector,
} from "./roundControllerContract.js";

const TRUNCATION_MARKER = "\n[truncated]";
const ABNORMAL_CONTROLLER_STATES = new Set<DelegationRoundControllerState>([
  "blocked",
  "budget_exhausted",
  "canceled",
  "disconnected",
  "outcome_unknown",
]);
const BLOCKED_EXECUTION_STATES = new Set<DelegationQueueExecutionStatus>([
  "failed",
  "canceled",
  "outcome_unknown",
]);

function sanitizeText(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const cleaned = redactRuntimeSecrets(redactAbsolutePaths(value) ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
    .trim();
  return cleaned || null;
}

function sanitizeRepoRelativeList(values: string[], limit: number): string[] {
  const out: string[] = [];
  for (const raw of values) {
    if (out.length >= limit) break;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 512) continue;
    if (
      trimmed.startsWith("/") ||
      trimmed.startsWith("\\") ||
      /^[A-Za-z]:[\\/]/.test(trimmed) ||
      trimmed.split(/[\\/]/).includes("..")
    ) {
      continue;
    }
    const sanitized = sanitizeText(trimmed);
    if (sanitized) out.push(sanitized);
  }
  return out;
}

function truncateUtf8(value: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) {
    return { text: value, truncated: false };
  }
  const markerBytes = Buffer.byteLength(TRUNCATION_MARKER, "utf8");
  const budget = Math.max(0, maxBytes - markerBytes);
  let out = "";
  let bytes = 0;
  for (const char of value) {
    const charBytes = Buffer.byteLength(char, "utf8");
    if (bytes + charBytes > budget) break;
    out += char;
    bytes += charBytes;
  }
  return {
    text: `${out.replace(/\n+$/, "")}${TRUNCATION_MARKER}`,
    truncated: true,
  };
}

function digestText(text: string): string {
  return `sha256:${crypto.createHash("sha256").update(text, "utf8").digest("hex")}`;
}

export interface AggregateDelegationReviewInput {
  review: Pick<DelegationReviewRow, "id" | "planIds" | "status" | "maxRounds">;
  projection: DelegationReviewRoundsProjection;
  plans: Array<Pick<DelegationPlan, "id" | "sourceHostId" | "sourceSessionId">>;
  workers: ReadonlyMap<string, DelegationReviewWorkerEvidence>;
  controllerState?: DelegationRoundControllerState | null;
  expectedSource?: { hostId: string; sessionId: string } | null;
  now?: number;
}

/**
 * Pure read-only main-Agent aggregation over persisted bounded evidence.
 *
 * Security invariants:
 * - Never reads `worker-stdout.log`, `worker-stderr.log`, or raw transcripts.
 * - Includes only `summaryStatus === "available"` + `worker.state === "succeeded"`
 *   plans bound to the authorized source session.
 * - Never returns `complete` if any plan is failed/canceled/disconnected/
 *   outcome_unknown/blocked/incomplete or controller ended abnormally.
 * - Redacts secrets and absolute paths, and bounds output to <= 8 KiB.
 */
export function aggregateDelegationReviewRounds(
  input: AggregateDelegationReviewInput,
): DelegationRoundAggregation {
  const generatedAt = input.now ?? Date.now();
  const planById = new Map(input.plans.map((plan) => [plan.id, plan]));
  const roundPlanById = new Map(
    input.projection.plans.map((entry) => [entry.planId, entry]),
  );

  // Determine the single authorized source session anchor.
  let anchorHostId: string | null = input.expectedSource?.hostId ?? null;
  let anchorSessionId: string | null = input.expectedSource?.sessionId ?? null;
  if (!anchorHostId || !anchorSessionId) {
    for (const planId of input.review.planIds) {
      const plan = planById.get(planId);
      if (plan?.sourceHostId && plan?.sourceSessionId) {
        anchorHostId = plan.sourceHostId;
        anchorSessionId = plan.sourceSessionId;
        break;
      }
    }
  }

  const items: DelegationRoundAggregationPlanItem[] = [];
  const includedPlanIds: string[] = [];
  const incompletePlanIds: string[] = [];
  const incompleteReasons: Record<string, string> = {};
  let anyBlockedOrFailed = false;
  let allPlansSingleAuthorizedSource =
    input.review.planIds.length > 0 && Boolean(anchorHostId && anchorSessionId);

  for (const planId of input.review.planIds) {
    const plan = planById.get(planId) ?? null;
    const roundPlan = roundPlanById.get(planId) ?? null;
    const worker = input.workers.get(planId) ?? null;
    const executionStatus = roundPlan?.executionStatus ?? worker?.state ?? null;
    const tokensUsed = worker?.workerResult?.tokensUsed ?? null;

    if (!plan || !roundPlan) {
      allPlansSingleAuthorizedSource = false;
      anyBlockedOrFailed = true;
      const reason = "plan_missing";
      incompletePlanIds.push(planId);
      incompleteReasons[planId] = reason;
      items.push({
        planId,
        roundIndex: null,
        summaryStatus: "blocked",
        executionStatus,
        included: false,
        reason,
        summary: null,
        changedFiles: [],
        tests: [],
        tokensUsed,
      });
      continue;
    }

    const sourceBound = Boolean(plan.sourceHostId && plan.sourceSessionId);
    const sameAnchor =
      sourceBound &&
      plan.sourceHostId === anchorHostId &&
      plan.sourceSessionId === anchorSessionId;
    const returnMatches =
      !worker?.summaryReturn ||
      (worker.summaryReturn.sourceHostId === plan.sourceHostId &&
        worker.summaryReturn.sourceSessionId === plan.sourceSessionId);

    if (!sourceBound) {
      allPlansSingleAuthorizedSource = false;
      anyBlockedOrFailed = true;
      const reason = "source_session_unbound";
      incompletePlanIds.push(planId);
      incompleteReasons[planId] = reason;
      items.push({
        planId,
        roundIndex: roundPlan.roundIndex,
        summaryStatus: "blocked",
        executionStatus,
        included: false,
        reason,
        summary: null,
        changedFiles: [],
        tests: [],
        tokensUsed,
      });
      continue;
    }

    if (!sameAnchor || !returnMatches) {
      allPlansSingleAuthorizedSource = false;
      anyBlockedOrFailed = true;
      const reason = !sameAnchor
        ? "cross_session_blocked"
        : "summary_return_source_mismatch";
      incompletePlanIds.push(planId);
      incompleteReasons[planId] = reason;
      items.push({
        planId,
        roundIndex: roundPlan.roundIndex,
        summaryStatus: "blocked",
        executionStatus,
        included: false,
        reason,
        summary: null,
        changedFiles: [],
        tests: [],
        tokensUsed,
      });
      continue;
    }

    const sanitizedSummary = sanitizeText(roundPlan.summary);
    const isFailedOrBlocked =
      roundPlan.status === "blocked" ||
      roundPlan.summaryStatus === "blocked" ||
      (executionStatus !== null && BLOCKED_EXECUTION_STATES.has(executionStatus)) ||
      (worker !== null &&
        (worker.state === "failed" ||
          worker.state === "canceled" ||
          worker.state === "outcome_unknown"));

    const canInclude =
      !isFailedOrBlocked &&
      roundPlan.status === "complete" &&
      roundPlan.summaryStatus === "available" &&
      worker?.state === "succeeded" &&
      sanitizedSummary !== null;

    if (canInclude) {
      includedPlanIds.push(planId);
      items.push({
        planId,
        roundIndex: roundPlan.roundIndex,
        summaryStatus: "available",
        executionStatus,
        included: true,
        reason: null,
        summary: sanitizedSummary,
        changedFiles: sanitizeRepoRelativeList(roundPlan.changedFiles, 32),
        tests: roundPlan.tests
          .slice(0, 16)
          .map((entry) => sanitizeText(entry))
          .filter((entry): entry is string => entry !== null),
        tokensUsed,
      });
      continue;
    }

    if (isFailedOrBlocked) anyBlockedOrFailed = true;
    const reason =
      roundPlan.blockedBy?.reason ??
      (worker?.state && worker.state !== "succeeded"
        ? `worker_${worker.state}`
        : roundPlan.summaryStatus !== "available"
          ? `summary_${roundPlan.summaryStatus}`
          : "summary_missing");
    incompletePlanIds.push(planId);
    incompleteReasons[planId] = reason;
    items.push({
      planId,
      roundIndex: roundPlan.roundIndex,
      summaryStatus: isFailedOrBlocked ? "blocked" : roundPlan.summaryStatus,
      executionStatus,
      included: false,
      reason,
      summary: null,
      changedFiles: [],
      tests: [],
      tokensUsed,
    });
  }

  const controllerAbnormal =
    input.controllerState != null &&
    ABNORMAL_CONTROLLER_STATES.has(input.controllerState);
  if (controllerAbnormal) anyBlockedOrFailed = true;

  let status: DelegationRoundAggregationStatus;
  if (
    input.review.planIds.length > 0 &&
    incompletePlanIds.length === 0 &&
    includedPlanIds.length === input.review.planIds.length &&
    !anyBlockedOrFailed &&
    !controllerAbnormal
  ) {
    status = "complete";
  } else if (includedPlanIds.length === 0) {
    status = anyBlockedOrFailed ? "blocked" : "incomplete";
  } else {
    status = anyBlockedOrFailed ? "partial_blocked" : "incomplete";
  }

  const lines: string[] = [
    `Delegation Review Aggregation (${input.review.id})`,
    `Status: ${status} (${includedPlanIds.length}/${input.review.planIds.length} authorized summaries)`,
  ];
  if (controllerAbnormal && input.controllerState) {
    lines.push(`Controller state: ${input.controllerState}`);
  }
  for (const item of items) {
    if (!item.included || !item.summary) continue;
    lines.push(
      `\n[Plan ${item.planId}${item.roundIndex ? ` | Round ${item.roundIndex}` : ""}]`,
    );
    lines.push(item.summary);
    if (item.changedFiles.length > 0) {
      lines.push(`Changed files: ${item.changedFiles.join(", ")}`);
    }
    if (item.tests.length > 0) {
      lines.push(`Tests: ${item.tests.join(" ; ")}`);
    }
  }
  if (incompletePlanIds.length > 0) {
    lines.push("\nIncomplete / excluded plans:");
    for (const planId of incompletePlanIds) {
      lines.push(`- ${planId}: ${incompleteReasons[planId] ?? "unavailable"}`);
    }
  }

  const rawText = sanitizeText(lines.join("\n")) ?? `Delegation Review Aggregation (${input.review.id})\nStatus: ${status}`;
  const bounded = truncateUtf8(rawText, ROUND_AGGREGATION_MAX_BYTES);
  const boundedBytes = Buffer.byteLength(bounded.text, "utf8");

  return {
    reviewId: input.review.id,
    status,
    digest: digestText(bounded.text),
    generatedAt,
    boundedBytes,
    truncated: bounded.truncated,
    summaryText: bounded.text,
    includedPlanIds,
    incompletePlanIds,
    incompleteReasons,
    sourceHostId: allPlansSingleAuthorizedSource ? anchorHostId : null,
    sourceSessionId: allPlansSingleAuthorizedSource ? anchorSessionId : null,
    plans: items,
    reinjection: {
      status: "not_requested",
      sourceHostId: allPlansSingleAuthorizedSource ? anchorHostId : null,
      sourceSessionId: allPlansSingleAuthorizedSource ? anchorSessionId : null,
      clientMessageId: null,
      ackMode: null,
      turnId: null,
      errorCode: null,
      error: null,
      attemptedAt: null,
    },
  };
}

function sourceUnavailableReason(
  userId: string,
  hostId: string,
  sessionId: string,
): { code: string; detail: string } | null {
  const host = getHost(userId, hostId);
  if (!host) {
    return { code: "source_host_missing", detail: "Source Host not found" };
  }
  if (isHostDisabled(host.config)) {
    return { code: "host_disabled", detail: "Source Host is disabled" };
  }
  if (getConversationState(userId, sessionId)?.archived === true) {
    return {
      code: "source_conversation_archived",
      detail: "Source conversation is archived",
    };
  }
  const live = observedConnectionFor(userId, hostId);
  if (live) {
    if (live.state.status === "offline" || live.state.status === "auth-required") {
      return {
        code: "source_host_offline",
        detail: "Source Host is offline or requires authentication",
      };
    }
    return null;
  }
  const latestEvent = listHostEvents(userId, { hostId, limit: 1 })[0];
  if (latestEvent?.status === "offline" || latestEvent?.status === "auth-required") {
    return {
      code: "source_host_offline",
      detail: "Source Host is offline or requires authentication",
    };
  }
  return null;
}

/**
 * Controlled single-message reinjection into the shared authorized main-Agent
 * conversation, idempotent by `(reviewId, aggregation.digest)`.
 */
export async function reinjectAggregatedSummary(input: {
  userId: string;
  controller: DelegationReviewControllerRow;
  aggregation: DelegationRoundAggregation;
  injectSummary?: RoundSessionInjector;
  now?: number;
}): Promise<{
  reinjection: DelegationRoundAggregationReinjection;
  controller: DelegationReviewControllerRow;
}> {
  const now = input.now ?? Date.now();
  const { aggregation } = input;
  const blocked = (
    errorCode: string,
    error: string,
    controller = input.controller,
  ): {
    reinjection: DelegationRoundAggregationReinjection;
    controller: DelegationReviewControllerRow;
  } => ({
    controller,
    reinjection: {
      status: "blocked",
      sourceHostId: aggregation.sourceHostId,
      sourceSessionId: aggregation.sourceSessionId,
      clientMessageId: null,
      ackMode: null,
      turnId: null,
      errorCode,
      error: sanitizeText(error) ?? errorCode,
      attemptedAt: now,
    },
  });

  if (!aggregation.sourceHostId || !aggregation.sourceSessionId) {
    return blocked(
      "reinject_source_not_authorized",
      "all reviewed plans must be authorized and share a single source conversation before reinjection",
    );
  }
  if (aggregation.includedPlanIds.length === 0 || !aggregation.summaryText.trim()) {
    return blocked(
      "reinject_summary_empty",
      "no authorized plan summaries are available to reinject",
    );
  }
  const unavailable = sourceUnavailableReason(
    input.userId,
    aggregation.sourceHostId,
    aggregation.sourceSessionId,
  );
  if (unavailable) {
    return blocked(unavailable.code, unavailable.detail);
  }

  const clientMessageId = crypto.randomUUID();
  const claimed = claimDelegationReviewReinjection({
    userId: input.userId,
    reviewId: aggregation.reviewId,
    digest: aggregation.digest,
    clientMessageId,
    now,
  });
  const currentRow = claimed.row ?? input.controller;
  if (!claimed.claimed) {
    if (currentRow.reinjectedStatus === "injected") {
      return {
        controller: currentRow,
        reinjection: {
          status: "duplicate",
          sourceHostId: aggregation.sourceHostId,
          sourceSessionId: aggregation.sourceSessionId,
          clientMessageId: currentRow.reinjectedClientMessageId,
          ackMode: currentRow.reinjectedAckMode,
          turnId: currentRow.reinjectedTurnId,
          errorCode: null,
          error: null,
          attemptedAt: currentRow.reinjectedAt,
        },
      };
    }
    return {
      controller: currentRow,
      reinjection: {
        status: "outcome_unknown",
        sourceHostId: aggregation.sourceHostId,
        sourceSessionId: aggregation.sourceSessionId,
        clientMessageId: currentRow.reinjectedClientMessageId,
        ackMode: null,
        turnId: null,
        errorCode: "reinject_outcome_unknown",
        error:
          "A previous reinjection for this aggregation digest did not confirm; it was not replayed",
        attemptedAt: currentRow.reinjectedAt,
      },
    };
  }

  const injector: RoundSessionInjector = input.injectSummary ?? injectSessionText;
  try {
    const injected = await injector(
      input.userId,
      aggregation.sourceHostId,
      aggregation.sourceSessionId,
      aggregation.summaryText,
      { clientMessageId },
    );
    const updated =
      finishDelegationReviewReinjection({
        userId: input.userId,
        reviewId: aggregation.reviewId,
        digest: aggregation.digest,
        status: "injected",
        ackMode: injected.mode,
        turnId: injected.turnId,
        now,
      }) ?? currentRow;
    return {
      controller: updated,
      reinjection: {
        status: "injected",
        sourceHostId: aggregation.sourceHostId,
        sourceSessionId: aggregation.sourceSessionId,
        clientMessageId,
        ackMode: injected.mode,
        turnId: injected.turnId,
        errorCode: null,
        error: null,
        attemptedAt: now,
      },
    };
  } catch (cause) {
    const isBlockedError =
      cause instanceof SessionInjectionError &&
      (cause.code === "session_input_conflict" ||
        cause.code === "host_disabled" ||
        cause.code === "not_found" ||
        cause.code === "validation_failed");
    if (isBlockedError) {
      const released =
        releaseBlockedDelegationReviewReinjection({
          userId: input.userId,
          reviewId: aggregation.reviewId,
          digest: aggregation.digest,
          now,
        }) ?? currentRow;
      return blocked(cause.code, cause.message, released);
    }
    const settled =
      finishDelegationReviewReinjection({
        userId: input.userId,
        reviewId: aggregation.reviewId,
        digest: aggregation.digest,
        status: "outcome_unknown",
        now,
      }) ?? currentRow;
    return {
      controller: settled,
      reinjection: {
        status: "outcome_unknown",
        sourceHostId: aggregation.sourceHostId,
        sourceSessionId: aggregation.sourceSessionId,
        clientMessageId,
        ackMode: null,
        turnId: null,
        errorCode: "reinject_outcome_unknown",
        error:
          sanitizeText(
            cause instanceof Error ? cause.message : "summary reinjection outcome unknown",
          ) ?? "summary reinjection outcome unknown",
        attemptedAt: now,
      },
    };
  }
}
