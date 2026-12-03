import { db, inImmediateTransaction } from "./db/core.js";
import {
  CODEX_WORKER_ADAPTER_VERSION,
  getCodexWorkerRun,
} from "./delegationWorkerStore.js";
import {
  parseSummaryReturn,
  summaryReturnJson,
  type CodexWorkerSummaryReturn,
  type SummaryReturnAckMode,
} from "./delegationWorkerSummaryReturnContract.js";

const SUMMARY_DIGEST = /^sha256:[0-9a-f]{64}$/;
const SUMMARY_CLIENT_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUMMARY_ERROR_CODE = /^[a-z0-9_]+$/;
const SUMMARY_ERROR_MAX_BYTES = 1_024;

export interface PrepareWorkerSummaryReturnInput {
  delegationId: string;
  sourceHostId: string;
  sourceSessionId: string;
  summaryDigest: string;
  clientMessageId: string;
  preparedAt?: number;
}

function validSummaryIdentity(value: string, maximum: number): boolean {
  return (
    value.length > 0 &&
    value.length <= maximum &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function boundedSummaryError(value: string | null): string | null {
  if (value === null) return null;
  if (Buffer.byteLength(value, "utf8") <= SUMMARY_ERROR_MAX_BYTES) return value;
  let bounded = Buffer.from(value, "utf8")
    .subarray(0, SUMMARY_ERROR_MAX_BYTES)
    .toString("utf8");
  while (Buffer.byteLength(bounded, "utf8") > SUMMARY_ERROR_MAX_BYTES) {
    bounded = bounded.slice(0, -1);
  }
  return bounded;
}

function assertSummaryReturnInput(input: PrepareWorkerSummaryReturnInput): void {
  if (
    !validSummaryIdentity(input.delegationId, 128) ||
    !validSummaryIdentity(input.sourceHostId, 128) ||
    !validSummaryIdentity(input.sourceSessionId, 512) ||
    !SUMMARY_DIGEST.test(input.summaryDigest) ||
    !SUMMARY_CLIENT_ID.test(input.clientMessageId)
  ) {
    throw new RangeError("invalid summary return receipt");
  }
}

/**
 * Persist the prepared receipt before any Provider write. Creation is one
 * conditional insert, so a second caller cannot replace the fixed message ID.
 */
export function prepareCodexWorkerSummaryReturn(
  userId: string,
  executionId: string,
  input: PrepareWorkerSummaryReturnInput,
): ReturnType<typeof getCodexWorkerRun> {
  assertSummaryReturnInput(input);
  const preparedAt = input.preparedAt ?? Date.now();
  if (!Number.isSafeInteger(preparedAt) || preparedAt <= 0) {
    throw new RangeError("invalid summary return timestamp");
  }
  return inImmediateTransaction(() => {
    const row = db.prepare(
      `SELECT summary_return_json FROM delegation_runtime_runs
       WHERE user_id = ? AND execution_id = ? AND adapter_version = ?
         AND state = 'succeeded'`,
    ).get(userId, executionId, CODEX_WORKER_ADAPTER_VERSION) as
      | { summary_return_json: unknown }
      | undefined;
    if (!row) return null;
    if (row.summary_return_json !== null && row.summary_return_json !== undefined) {
      return getCodexWorkerRun(userId, executionId);
    }
    const receipt: CodexWorkerSummaryReturn = {
      version: 1,
      executionId,
      delegationId: input.delegationId,
      sourceHostId: input.sourceHostId,
      sourceSessionId: input.sourceSessionId,
      summaryDigest: input.summaryDigest,
      clientMessageId: input.clientMessageId,
      state: "prepared",
      preparedAt,
      sendingAt: null,
      acceptedAt: null,
      outcomeUnknownAt: null,
      blockedAt: null,
      ackMode: null,
      turnId: null,
      errorCode: null,
      error: null,
      updatedAt: preparedAt,
    };
    const result = db.prepare(
      `UPDATE delegation_runtime_runs
       SET summary_return_json = ?
       WHERE user_id = ? AND execution_id = ? AND adapter_version = ?
         AND state = 'succeeded' AND summary_return_json IS NULL`,
    ).run(
      summaryReturnJson(receipt),
      userId,
      executionId,
      CODEX_WORKER_ADAPTER_VERSION,
    );
    return Number(result.changes) === 1
      ? getCodexWorkerRun(userId, executionId)
      : getCodexWorkerRun(userId, executionId);
  });
}

/**
 * CAS prepared -> sending. Exactly one caller wins the write attempt; every
 * later click or continuous round sees a non-prepared receipt and stops.
 */
export function claimCodexWorkerSummaryReturn(
  userId: string,
  executionId: string,
  now = Date.now(),
): ReturnType<typeof getCodexWorkerRun> {
  if (!Number.isSafeInteger(now) || now <= 0) {
    throw new RangeError("invalid summary return timestamp");
  }
  return inImmediateTransaction(() => {
    const row = db.prepare(
      `SELECT summary_return_json FROM delegation_runtime_runs
       WHERE user_id = ? AND execution_id = ? AND adapter_version = ?
         AND state = 'succeeded'`,
    ).get(userId, executionId, CODEX_WORKER_ADAPTER_VERSION) as
      | { summary_return_json: unknown }
      | undefined;
    const current = parseSummaryReturn(row?.summary_return_json);
    if (!row || !current || current.state !== "prepared") return null;
    const next: CodexWorkerSummaryReturn = {
      ...current,
      state: "sending",
      sendingAt: now,
      updatedAt: now,
    };
    const result = db.prepare(
      `UPDATE delegation_runtime_runs
       SET summary_return_json = ?
       WHERE user_id = ? AND execution_id = ? AND adapter_version = ?
         AND state = 'succeeded' AND summary_return_json = ?`,
    ).run(
      summaryReturnJson(next),
      userId,
      executionId,
      CODEX_WORKER_ADAPTER_VERSION,
      String(row.summary_return_json),
    );
    return Number(result.changes) === 1
      ? getCodexWorkerRun(userId, executionId)
      : null;
  });
}

export interface FinishWorkerSummaryReturnInput {
  state: "accepted" | "outcome_unknown" | "blocked";
  ackMode?: SummaryReturnAckMode | null;
  turnId?: string | null;
  errorCode?: string | null;
  error?: string | null;
  now?: number;
}

/** CAS sending -> accepted/outcome_unknown/blocked. Later settlements lose. */
export function finishCodexWorkerSummaryReturn(
  userId: string,
  executionId: string,
  input: FinishWorkerSummaryReturnInput,
): ReturnType<typeof getCodexWorkerRun> {
  const now = input.now ?? Date.now();
  if (
    !Number.isSafeInteger(now) ||
    now <= 0 ||
    (input.ackMode !== undefined &&
      input.ackMode !== null &&
      input.ackMode !== "start" &&
      input.ackMode !== "queue") ||
    (input.turnId !== undefined &&
      input.turnId !== null &&
      !validSummaryIdentity(input.turnId, 512)) ||
    (input.errorCode !== undefined &&
      input.errorCode !== null &&
      (input.errorCode.length > 80 || !SUMMARY_ERROR_CODE.test(input.errorCode)))
  ) {
    throw new RangeError("invalid summary return settlement");
  }
  return inImmediateTransaction(() => {
    const row = db.prepare(
      `SELECT summary_return_json FROM delegation_runtime_runs
       WHERE user_id = ? AND execution_id = ? AND adapter_version = ?
         AND state = 'succeeded'`,
    ).get(userId, executionId, CODEX_WORKER_ADAPTER_VERSION) as
      | { summary_return_json: unknown }
      | undefined;
    const current = parseSummaryReturn(row?.summary_return_json);
    if (!row || !current || current.state !== "sending") return null;
    const next: CodexWorkerSummaryReturn = {
      ...current,
      state: input.state,
      acceptedAt: input.state === "accepted" ? now : current.acceptedAt,
      outcomeUnknownAt:
        input.state === "outcome_unknown" ? now : current.outcomeUnknownAt,
      blockedAt: input.state === "blocked" ? now : current.blockedAt,
      ackMode:
        input.state === "accepted" ? input.ackMode ?? null : current.ackMode,
      turnId: input.state === "accepted" ? input.turnId ?? null : current.turnId,
      errorCode: input.errorCode ?? null,
      error: boundedSummaryError(input.error ?? null),
      updatedAt: now,
    };
    const result = db.prepare(
      `UPDATE delegation_runtime_runs
       SET summary_return_json = ?
       WHERE user_id = ? AND execution_id = ? AND adapter_version = ?
         AND state = 'succeeded' AND summary_return_json = ?`,
    ).run(
      summaryReturnJson(next),
      userId,
      executionId,
      CODEX_WORKER_ADAPTER_VERSION,
      String(row.summary_return_json),
    );
    return Number(result.changes) === 1
      ? getCodexWorkerRun(userId, executionId)
      : null;
  });
}

/**
 * A source precondition failed before the Provider write. This is terminal and
 * never creates a message; an existing prepared receipt is closed in place.
 */
export function blockCodexWorkerSummaryReturn(
  userId: string,
  executionId: string,
  input: PrepareWorkerSummaryReturnInput & {
    errorCode: string;
    error: string;
    now?: number;
  },
): ReturnType<typeof getCodexWorkerRun> {
  assertSummaryReturnInput(input);
  if (
    input.errorCode.length > 80 ||
    !SUMMARY_ERROR_CODE.test(input.errorCode)
  ) {
    throw new RangeError("invalid summary return error code");
  }
  const now = input.now ?? Date.now();
  if (!Number.isSafeInteger(now) || now <= 0) {
    throw new RangeError("invalid summary return timestamp");
  }
  return inImmediateTransaction(() => {
    const row = db.prepare(
      `SELECT summary_return_json FROM delegation_runtime_runs
       WHERE user_id = ? AND execution_id = ? AND adapter_version = ?
         AND state = 'succeeded'`,
    ).get(userId, executionId, CODEX_WORKER_ADAPTER_VERSION) as
      | { summary_return_json: unknown }
      | undefined;
    if (!row) return null;
    const current = parseSummaryReturn(row.summary_return_json);
    if (current && current.state !== "prepared") {
      return getCodexWorkerRun(userId, executionId);
    }
    const receipt: CodexWorkerSummaryReturn = {
      version: 1,
      executionId,
      delegationId: input.delegationId,
      sourceHostId: input.sourceHostId,
      sourceSessionId: input.sourceSessionId,
      summaryDigest: input.summaryDigest,
      clientMessageId: input.clientMessageId,
      state: "blocked",
      preparedAt: current?.preparedAt ?? now,
      sendingAt: current?.sendingAt ?? null,
      acceptedAt: current?.acceptedAt ?? null,
      outcomeUnknownAt: current?.outcomeUnknownAt ?? null,
      blockedAt: now,
      ackMode: null,
      turnId: null,
      errorCode: input.errorCode,
      error: boundedSummaryError(input.error),
      updatedAt: now,
    };
    const result = db.prepare(
      `UPDATE delegation_runtime_runs
       SET summary_return_json = ?
       WHERE user_id = ? AND execution_id = ? AND adapter_version = ?
         AND state = 'succeeded'
         AND (summary_return_json IS NULL OR summary_return_json = ?)`,
    ).run(
      summaryReturnJson(receipt),
      userId,
      executionId,
      CODEX_WORKER_ADAPTER_VERSION,
      current ? String(row.summary_return_json) : "",
    );
    return Number(result.changes) === 1
      ? getCodexWorkerRun(userId, executionId)
      : getCodexWorkerRun(userId, executionId);
  });
}

/**
 * Gateway restart reconciliation for summary writes. A `sending` receipt may
 * have reached the Provider, so it becomes outcome_unknown and is not replayed.
 */
export function recoverCodexWorkerSummaryReturns(now = Date.now()): number {
  if (!Number.isSafeInteger(now) || now <= 0) {
    throw new RangeError("invalid summary return timestamp");
  }
  const rows = db.prepare(
    `SELECT user_id, execution_id, summary_return_json
     FROM delegation_runtime_runs
     WHERE summary_return_json IS NOT NULL`,
  ).all() as Array<Record<string, unknown>>;
  let recovered = 0;
  for (const row of rows) {
    const current = parseSummaryReturn(row.summary_return_json);
    if (!current || current.state !== "sending") continue;
    const next: CodexWorkerSummaryReturn = {
      ...current,
      state: "outcome_unknown",
      outcomeUnknownAt: now,
      errorCode: "summary_return_outcome_unknown",
      error:
        "Gateway restarted while the summary write was in flight; it was not replayed",
      updatedAt: now,
    };
    const result = db.prepare(
      `UPDATE delegation_runtime_runs
       SET summary_return_json = ?
       WHERE user_id = ? AND execution_id = ? AND adapter_version = ?
         AND summary_return_json = ?`,
    ).run(
      summaryReturnJson(next),
      String(row.user_id),
      String(row.execution_id),
      CODEX_WORKER_ADAPTER_VERSION,
      String(row.summary_return_json),
    );
    recovered += Number(result.changes);
  }
  return recovered;
}
