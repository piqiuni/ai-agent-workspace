import crypto from "node:crypto";
import {
  getConversationState,
  getDelegation,
  getHost,
  listHostEvents,
} from "./db.js";
import { isHostDisabled } from "./hostDisabled.js";
import { observedConnectionFor } from "./hub.js";
import {
  injectSessionText,
  SessionInjectionError,
  type SessionInjectionRuntime,
} from "./sessionInjection.js";
import { fail } from "./delegationWorkerError.js";
import { redactRuntimeSecrets } from "./delegationRuntime.js";
import { redactAbsolutePaths } from "./probe.js";
import {
  blockCodexWorkerSummaryReturn,
  claimCodexWorkerSummaryReturn,
  finishCodexWorkerSummaryReturn,
  prepareCodexWorkerSummaryReturn,
} from "./delegationWorkerSummaryReturnStore.js";
import {
  getCodexWorkerRun,
  type CodexWorkerRun,
} from "./delegationWorkerStore.js";
import {
  type CodexWorkerSummaryReturn,
  type SummaryReturnAckMode,
} from "./delegationWorkerSummaryReturnContract.js";

export interface SummaryReturnRuntime {
  /** Test seam for deterministic transport fixtures. */
  connection?: SessionInjectionRuntime["connection"];
}

export interface SummaryReturnAttempt {
  duplicate: boolean;
  receipt: CodexWorkerSummaryReturn;
  mode: SummaryReturnAckMode | null;
  turnId: string | null;
}

interface SourceBinding {
  delegationId: string;
  sourceHostId: string;
  sourceSessionId: string;
  summaryDigest: string;
}

function digestSummary(summary: string): string {
  return `sha256:${crypto.createHash("sha256").update(summary, "utf8").digest("hex")}`;
}

function sourceBinding(
  userId: string,
  delegationId: string,
  executionId: string,
  run: CodexWorkerRun,
  summary: string,
): SourceBinding {
  if (run.state !== "succeeded") {
    fail(409, "worker_not_succeeded", "only a succeeded worker can return its summary");
  }
  const delegation = getDelegation(userId, delegationId);
  if (!delegation?.sourceHostId || !delegation.sourceSessionId) {
    fail(409, "source_session_missing", "this delegation has no bound source conversation");
  }
  return {
    delegationId,
    sourceHostId: delegation.sourceHostId,
    sourceSessionId: delegation.sourceSessionId,
    summaryDigest: digestSummary(summary),
  };
}

function existingAttempt(
  receipt: CodexWorkerSummaryReturn,
): SummaryReturnAttempt {
  return {
    duplicate: true,
    receipt,
    mode: receipt.ackMode,
    turnId: receipt.turnId,
  };
}

interface BlockedReason {
  errorCode: string;
  error: string;
}

/**
 * Prefer live connection state. If none is observed, a persisted failure is the
 * last known state; an old `online` event cannot prove reachability.
 */
function sourceBlockedReason(userId: string, binding: SourceBinding): BlockedReason | null {
  const host = getHost(userId, binding.sourceHostId);
  if (!host) {
    return { errorCode: "source_host_missing", error: "Source Host no longer exists" };
  }
  if (isHostDisabled(host.config)) {
    return { errorCode: "host_disabled", error: "Source Host is disabled" };
  }
  if (getConversationState(userId, binding.sourceSessionId)?.archived === true) {
    return {
      errorCode: "source_conversation_archived",
      error: "Source conversation is archived",
    };
  }
  const connection = observedConnectionFor(userId, host.id);
  if (connection) {
    const status = connection.state.status;
    if (status === "offline" || status === "auth-required") {
      return {
        errorCode: "source_host_offline",
        error:
          status === "auth-required"
            ? "Source Host requires authentication"
            : "Source Host is offline",
      };
    }
    return null;
  }
  const event = listHostEvents(userId, { hostId: host.id, limit: 1 })[0];
  if (event?.status === "offline" || event?.status === "auth-required") {
    return {
      errorCode: "source_host_offline",
      error:
        event.status === "auth-required"
          ? "Source Host requires authentication"
          : "Source Host is offline",
    };
  }
  return null;
}

function injectionFailure(error: unknown): {
  state: "blocked" | "outcome_unknown";
  errorCode: string;
  error: string;
} {
  const rawMessage =
    error instanceof Error && error.message
      ? error.message
      : "summary return failed";
  const message = redactRuntimeSecrets(redactAbsolutePaths(rawMessage) ?? "");
  if (error instanceof SessionInjectionError) {
    if (error.code === "session_input_conflict") {
      return {
        state: "blocked",
        errorCode: "source_input_owner_conflict",
        error: message,
      };
    }
    if (error.code === "host_disabled") {
      return { state: "blocked", errorCode: "host_disabled", error: message };
    }
    if (error.code === "not_found") {
      return { state: "blocked", errorCode: "source_host_missing", error: message };
    }
    if (error.code === "validation_failed") {
      return {
        state: "blocked",
        errorCode: "source_session_invalid",
        error: message,
      };
    }
  }
  if (/active writer|another channel|input control|another client/i.test(message)) {
    return {
      state: "blocked",
      errorCode: "source_input_owner_conflict",
      error: message,
    };
  }
  // A lost response may follow a successful Provider write. It is unknown and
  // must never be replayed automatically.
  return {
    state: "outcome_unknown",
    errorCode: "summary_return_outcome_unknown",
    error: message,
  };
}

/**
 * The single summary-return path for manual reinjection and continuous rounds.
 * The receipt is claimed before the Provider write and fixed for the run's life.
 */
export async function attemptWorkerSummaryReturn(
  userId: string,
  delegationId: string,
  executionId: string,
  runtime: SummaryReturnRuntime = {},
): Promise<SummaryReturnAttempt> {
  const run = getCodexWorkerRun(userId, executionId);
  if (!run || run.delegationId !== delegationId) {
    fail(404, "not_found", "worker run not found");
  }
  const summary = run.result?.summary?.trim();
  if (!summary) {
    fail(409, "summary_missing", "the worker produced no summary to return");
  }
  const binding = sourceBinding(userId, delegationId, executionId, run, summary);

  const existing = run.summaryReturn;
  if (existing && existing.state !== "prepared") {
    return existingAttempt(existing);
  }
  if (
    existing &&
    (existing.sourceHostId !== binding.sourceHostId ||
      existing.sourceSessionId !== binding.sourceSessionId ||
      existing.summaryDigest !== binding.summaryDigest)
  ) {
    fail(
      409,
      "summary_return_receipt_changed",
      "the worker source or bounded summary changed after the receipt was prepared",
    );
  }

  const blocked = sourceBlockedReason(userId, binding);
  if (blocked) {
    const completed = blockCodexWorkerSummaryReturn(userId, executionId, {
      ...binding,
      clientMessageId: existing?.clientMessageId ?? crypto.randomUUID(),
      errorCode: blocked.errorCode,
      error: blocked.error,
    });
    const receipt = completed?.summaryReturn;
    if (!receipt) fail(409, "summary_return_blocked", blocked.error);
    return {
      duplicate: false,
      receipt,
      mode: null,
      turnId: null,
    };
  }

  let prepared = run;
  if (!existing) {
    const next = prepareCodexWorkerSummaryReturn(userId, executionId, {
      ...binding,
      clientMessageId: crypto.randomUUID(),
    });
    if (!next?.summaryReturn) {
      fail(409, "summary_return_unavailable", "could not prepare the summary receipt");
    }
    prepared = next;
  }
  const receiptBeforeWrite = prepared.summaryReturn!;
  const claimed = claimCodexWorkerSummaryReturn(userId, executionId);
  if (!claimed?.summaryReturn) {
    const latest = getCodexWorkerRun(userId, executionId)?.summaryReturn;
    if (!latest) fail(409, "summary_return_unavailable", "could not claim the summary receipt");
    return existingAttempt(latest);
  }

  try {
    const result = await injectSessionText(
      userId,
      receiptBeforeWrite.sourceHostId,
      receiptBeforeWrite.sourceSessionId,
      summary,
      {
        ...(runtime.connection ? { connection: runtime.connection } : {}),
        clientMessageId: receiptBeforeWrite.clientMessageId,
      },
    );
    const completed = finishCodexWorkerSummaryReturn(userId, executionId, {
      state: "accepted",
      ackMode: result.mode,
      turnId: result.turnId,
    });
    const receipt = completed?.summaryReturn;
    if (!receipt) {
      fail(409, "summary_return_unavailable", "could not persist the accepted receipt");
    }
    return {
      duplicate: false,
      receipt,
      mode: result.mode,
      turnId: result.turnId,
    };
  } catch (error) {
    const failure = injectionFailure(error);
    const completed = finishCodexWorkerSummaryReturn(userId, executionId, {
      state: failure.state,
      errorCode: failure.errorCode,
      error: failure.error,
    });
    const receipt = completed?.summaryReturn;
    if (!receipt) {
      fail(409, "summary_return_unavailable", "could not persist the failed receipt");
    }
    return {
      duplicate: false,
      receipt,
      mode: null,
      turnId: null,
    };
  }
}
