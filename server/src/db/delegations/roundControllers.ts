import {
  DELEGATION_ROUND_CONTROLLER_STATES,
  defaultRoundBudget,
  isTerminalRoundControllerState,
  type DelegationRoundAggregationStatus,
  type DelegationRoundBudget,
  type DelegationRoundControllerSnapshot,
  type DelegationRoundControllerState,
} from "../../delegation/roundControllerContract.js";
import {
  db,
  dbDiagnosticCode,
  inImmediateTransaction,
  logDbDiagnostic,
} from "../core.js";

export type PersistedReinjectionStatus = "pending" | "injected" | "outcome_unknown";

export interface DelegationReviewControllerRow extends DelegationRoundControllerSnapshot {
  userId: string;
  reinjectedStatus: PersistedReinjectionStatus | null;
  reinjectedClientMessageId: string | null;
  reinjectedAckMode: "start" | "queue" | null;
  reinjectedTurnId: string | null;
}

export interface DelegationReviewControllerPatch {
  currentRound?: number;
  completedRounds?: number;
  dispatchesUsed?: number;
  tokensUsed?: number;
  budget?: DelegationRoundBudget;
  activeExecutionIds?: string[];
  terminalReasonCode?: string | null;
  terminalReason?: string | null;
  startedAt?: number | null;
  endedAt?: number | null;
}

export interface DelegationReviewControllerTransition {
  userId: string;
  reviewId: string;
  expectedRevision: number;
  expectedStates: readonly DelegationRoundControllerState[];
  nextState: DelegationRoundControllerState;
  patch?: DelegationReviewControllerPatch;
  now?: number;
}

const VALID_AGGREGATION_STATUSES = new Set<DelegationRoundAggregationStatus>([
  "complete",
  "partial_blocked",
  "incomplete",
  "blocked",
]);

function parseBudget(value: unknown): DelegationRoundBudget {
  const fallback = defaultRoundBudget(1, 1);
  try {
    const parsed = JSON.parse(String(value ?? "{}")) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return fallback;
    }
    const readInt = (key: keyof DelegationRoundBudget, defaultVal: number): number => {
      const candidate = parsed[key];
      return typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate > 0
        ? candidate
        : defaultVal;
    };
    return {
      maxRounds: readInt("maxRounds", fallback.maxRounds),
      maxDispatches: readInt("maxDispatches", fallback.maxDispatches),
      maxParallel: readInt("maxParallel", fallback.maxParallel),
      maxTokens: readInt("maxTokens", fallback.maxTokens),
      maxWallMs: readInt("maxWallMs", fallback.maxWallMs),
    };
  } catch (error) {
    logDbDiagnostic("row_round_controller_budget", dbDiagnosticCode(error));
    return fallback;
  }
}

function parseExecutionIds(value: unknown): string[] {
  try {
    const parsed = JSON.parse(String(value ?? "[]")) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
  } catch (error) {
    logDbDiagnostic("row_round_controller_executions", dbDiagnosticCode(error));
    return [];
  }
}

function rowToController(row: Record<string, unknown>): DelegationReviewControllerRow {
  const rawAggStatus = row.last_aggregation_status == null ? null : String(row.last_aggregation_status);
  const lastAggregationStatus =
    rawAggStatus && VALID_AGGREGATION_STATUSES.has(rawAggStatus as DelegationRoundAggregationStatus)
      ? (rawAggStatus as DelegationRoundAggregationStatus)
      : null;
  const rawReinjectStatus = row.reinjected_status == null ? null : String(row.reinjected_status);
  const reinjectedStatus =
    rawReinjectStatus === "pending" ||
    rawReinjectStatus === "injected" ||
    rawReinjectStatus === "outcome_unknown"
      ? rawReinjectStatus
      : null;
  const rawAckMode = row.reinjected_ack_mode == null ? null : String(row.reinjected_ack_mode);
  const reinjectedAckMode =
    rawAckMode === "start" || rawAckMode === "queue" ? rawAckMode : null;
  return {
    reviewId: String(row.review_id),
    userId: String(row.user_id),
    state: String(row.state) as DelegationRoundControllerState,
    revision: Number(row.revision),
    currentRound: Number(row.current_round),
    completedRounds: Number(row.completed_rounds),
    dispatchesUsed: Number(row.dispatches_used),
    tokensUsed: Number(row.tokens_used),
    budget: parseBudget(row.budget_json),
    activeExecutionIds: parseExecutionIds(row.active_execution_ids_json),
    terminalReasonCode:
      row.terminal_reason_code == null ? null : String(row.terminal_reason_code),
    terminalReason:
      row.terminal_reason == null ? null : String(row.terminal_reason),
    lastAggregationDigest:
      row.last_aggregation_digest == null ? null : String(row.last_aggregation_digest),
    lastAggregationStatus,
    reinjectedDigest:
      row.reinjected_digest == null ? null : String(row.reinjected_digest),
    reinjectedStatus,
    reinjectedClientMessageId:
      row.reinjected_client_message_id == null ? null : String(row.reinjected_client_message_id),
    reinjectedAckMode,
    reinjectedTurnId:
      row.reinjected_turn_id == null ? null : String(row.reinjected_turn_id),
    reinjectedAt: row.reinjected_at == null ? null : Number(row.reinjected_at),
    startedAt: row.started_at == null ? null : Number(row.started_at),
    endedAt: row.ended_at == null ? null : Number(row.ended_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function toControllerSnapshot(
  row: DelegationReviewControllerRow,
): DelegationRoundControllerSnapshot {
  return {
    reviewId: row.reviewId,
    state: row.state,
    revision: row.revision,
    currentRound: row.currentRound,
    completedRounds: row.completedRounds,
    dispatchesUsed: row.dispatchesUsed,
    tokensUsed: row.tokensUsed,
    budget: row.budget,
    activeExecutionIds: row.activeExecutionIds,
    terminalReasonCode: row.terminalReasonCode,
    terminalReason: row.terminalReason,
    lastAggregationDigest: row.lastAggregationDigest,
    lastAggregationStatus: row.lastAggregationStatus,
    reinjectedDigest: row.reinjectedDigest,
    reinjectedAt: row.reinjectedAt,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function getDelegationReviewController(
  userId: string,
  reviewId: string,
): DelegationReviewControllerRow | null {
  const row = db
    .prepare(
      "SELECT * FROM delegation_review_controllers WHERE user_id = ? AND review_id = ?",
    )
    .get(userId, reviewId) as Record<string, unknown> | undefined;
  return row ? rowToController(row) : null;
}

export function listDelegationReviewControllers(
  userId: string,
): DelegationReviewControllerRow[] {
  const rows = db
    .prepare(
      "SELECT * FROM delegation_review_controllers WHERE user_id = ? ORDER BY updated_at DESC",
    )
    .all(userId) as Record<string, unknown>[];
  return rows.map(rowToController);
}

export function ensureDelegationReviewController(input: {
  userId: string;
  reviewId: string;
  budget: DelegationRoundBudget;
  now?: number;
}): DelegationReviewControllerRow {
  const now = input.now ?? Date.now();
  return inImmediateTransaction(() => {
    const existing = getDelegationReviewController(input.userId, input.reviewId);
    if (existing) return existing;
    db.prepare(
      `INSERT INTO delegation_review_controllers
         (review_id, user_id, state, revision, current_round, completed_rounds,
          dispatches_used, tokens_used, budget_json, active_execution_ids_json,
          created_at, updated_at)
       VALUES (?, ?, 'idle', 0, 0, 0, 0, 0, ?, '[]', ?, ?)
       ON CONFLICT(review_id) DO NOTHING`,
    ).run(
      input.reviewId,
      input.userId,
      JSON.stringify(input.budget),
      now,
      now,
    );
    const created = getDelegationReviewController(input.userId, input.reviewId);
    if (!created) {
      throw new Error("delegation review controller could not be created for this user");
    }
    return created;
  });
}

/**
 * Optimistic-lock CAS state transition for a round controller.
 * Terminal states are irreversible and never re-enter active execution.
 */
export function transitionDelegationReviewController(
  input: DelegationReviewControllerTransition,
): DelegationReviewControllerRow | null {
  if (input.expectedStates.length === 0) {
    throw new Error("expectedStates may not be empty");
  }
  if (!(DELEGATION_ROUND_CONTROLLER_STATES as readonly string[]).includes(input.nextState)) {
    throw new Error(`invalid next controller state: ${input.nextState}`);
  }
  for (const expected of input.expectedStates) {
    if (!(DELEGATION_ROUND_CONTROLLER_STATES as readonly string[]).includes(expected)) {
      throw new Error(`invalid expected controller state: ${expected}`);
    }
    if (isTerminalRoundControllerState(expected)) {
      throw new Error(`terminal controller state cannot transition: ${expected} -> ${input.nextState}`);
    }
  }

  const now = input.now ?? Date.now();
  const sets = ["state = ?", "revision = revision + 1", "updated_at = ?"];
  const values: (string | number | null)[] = [input.nextState, now];
  const patch = input.patch ?? {};

  if (patch.currentRound !== undefined) {
    sets.push("current_round = ?");
    values.push(patch.currentRound);
  }
  if (patch.completedRounds !== undefined) {
    sets.push("completed_rounds = ?");
    values.push(patch.completedRounds);
  }
  if (patch.dispatchesUsed !== undefined) {
    sets.push("dispatches_used = ?");
    values.push(patch.dispatchesUsed);
  }
  if (patch.tokensUsed !== undefined) {
    sets.push("tokens_used = ?");
    values.push(patch.tokensUsed);
  }
  if (patch.budget !== undefined) {
    sets.push("budget_json = ?");
    values.push(JSON.stringify(patch.budget));
  }
  if (patch.activeExecutionIds !== undefined) {
    sets.push("active_execution_ids_json = ?");
    values.push(JSON.stringify(patch.activeExecutionIds));
  }
  if ("terminalReasonCode" in patch) {
    sets.push("terminal_reason_code = ?");
    values.push(patch.terminalReasonCode ?? null);
  }
  if ("terminalReason" in patch) {
    sets.push("terminal_reason = ?");
    values.push(patch.terminalReason ?? null);
  }
  if ("startedAt" in patch) {
    sets.push("started_at = ?");
    values.push(patch.startedAt ?? null);
  }
  if ("endedAt" in patch) {
    sets.push("ended_at = ?");
    values.push(patch.endedAt ?? null);
  }

  const placeholders = input.expectedStates.map(() => "?").join(", ");
  const result = db.prepare(
    `UPDATE delegation_review_controllers
     SET ${sets.join(", ")}
     WHERE user_id = ? AND review_id = ? AND revision = ? AND state IN (${placeholders})`,
  ).run(
    ...values,
    input.userId,
    input.reviewId,
    input.expectedRevision,
    ...input.expectedStates,
  );
  if (Number(result.changes) !== 1) return null;
  return getDelegationReviewController(input.userId, input.reviewId);
}

/** Persist latest read-only aggregation metadata without changing controller state. */
export function recordDelegationReviewAggregation(input: {
  userId: string;
  reviewId: string;
  digest: string;
  status: DelegationRoundAggregationStatus;
  now?: number;
}): DelegationReviewControllerRow | null {
  const now = input.now ?? Date.now();
  const result = db.prepare(
    `UPDATE delegation_review_controllers
     SET last_aggregation_digest = ?, last_aggregation_status = ?, updated_at = ?
     WHERE user_id = ? AND review_id = ?`,
  ).run(input.digest, input.status, now, input.userId, input.reviewId);
  if (Number(result.changes) !== 1) return null;
  return getDelegationReviewController(input.userId, input.reviewId);
}

/**
 * Claim single-shot reinjection keyed by (reviewId, aggregationDigest).
 * Returns `claimed: false` when this exact digest was already injected or left unknown.
 */
export function claimDelegationReviewReinjection(input: {
  userId: string;
  reviewId: string;
  digest: string;
  clientMessageId: string;
  now?: number;
}): { claimed: boolean; row: DelegationReviewControllerRow | null } {
  const now = input.now ?? Date.now();
  return inImmediateTransaction(() => {
    const existing = getDelegationReviewController(input.userId, input.reviewId);
    if (!existing) return { claimed: false, row: null };
    if (existing.reinjectedDigest === input.digest && existing.reinjectedStatus !== null) {
      return { claimed: false, row: existing };
    }
    const result = db.prepare(
      `UPDATE delegation_review_controllers
       SET reinjected_digest = ?, reinjected_status = 'pending',
           reinjected_client_message_id = ?, reinjected_ack_mode = NULL,
           reinjected_turn_id = NULL, reinjected_at = ?, updated_at = ?
       WHERE user_id = ? AND review_id = ?
         AND (reinjected_digest IS NULL OR reinjected_digest <> ? OR reinjected_status IS NULL)`,
    ).run(
      input.digest,
      input.clientMessageId,
      now,
      now,
      input.userId,
      input.reviewId,
      input.digest,
    );
    const updated = getDelegationReviewController(input.userId, input.reviewId);
    return { claimed: Number(result.changes) === 1, row: updated };
  });
}

export function finishDelegationReviewReinjection(input: {
  userId: string;
  reviewId: string;
  digest: string;
  status: "injected" | "outcome_unknown";
  ackMode?: "start" | "queue" | null;
  turnId?: string | null;
  now?: number;
}): DelegationReviewControllerRow | null {
  const now = input.now ?? Date.now();
  const result = db.prepare(
    `UPDATE delegation_review_controllers
     SET reinjected_status = ?, reinjected_ack_mode = ?, reinjected_turn_id = ?,
         reinjected_at = ?, updated_at = ?
     WHERE user_id = ? AND review_id = ? AND reinjected_digest = ? AND reinjected_status = 'pending'`,
  ).run(
    input.status,
    input.ackMode ?? null,
    input.turnId ?? null,
    now,
    now,
    input.userId,
    input.reviewId,
    input.digest,
  );
  if (Number(result.changes) !== 1) return null;
  return getDelegationReviewController(input.userId, input.reviewId);
}

/** Release a pending reinjection claim only when pre-write validation blocked it cleanly. */
export function releaseBlockedDelegationReviewReinjection(input: {
  userId: string;
  reviewId: string;
  digest: string;
  now?: number;
}): DelegationReviewControllerRow | null {
  const now = input.now ?? Date.now();
  const result = db.prepare(
    `UPDATE delegation_review_controllers
     SET reinjected_digest = NULL, reinjected_status = NULL,
         reinjected_client_message_id = NULL, reinjected_ack_mode = NULL,
         reinjected_turn_id = NULL, reinjected_at = NULL, updated_at = ?
     WHERE user_id = ? AND review_id = ? AND reinjected_digest = ? AND reinjected_status = 'pending'`,
  ).run(now, input.userId, input.reviewId, input.digest);
  if (Number(result.changes) !== 1) return null;
  return getDelegationReviewController(input.userId, input.reviewId);
}

/**
 * Gateway startup recovery: active controllers from a previous process become
 * terminal `outcome_unknown` and are never replayed automatically.
 */
export function recoverAbandonedDelegationReviewControllers(now = Date.now()): number {
  return inImmediateTransaction(() => {
    const recovered = db.prepare(
      `UPDATE delegation_review_controllers
       SET state = 'outcome_unknown',
           terminal_reason_code = 'operation_outcome_unknown',
           terminal_reason = 'Gateway restarted before the round controller reached a terminal state; it was not replayed',
           ended_at = ?,
           updated_at = ?,
           revision = revision + 1
       WHERE state IN ('advancing', 'observing')`,
    ).run(now, now);
    db.prepare(
      `UPDATE delegation_review_controllers
       SET reinjected_status = 'outcome_unknown', updated_at = ?
       WHERE reinjected_status = 'pending'`,
    ).run(now);
    return Number(recovered.changes);
  });
}
