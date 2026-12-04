import type { ProviderId } from "../../contracts.js";
import {
  DELEGATION_RUNTIME_STATES,
  assertUsableProviderRuntimeCapabilities,
  canTransitionRuntime,
  DelegationRuntimeError,
  type DelegationRuntimeInsert,
  type DelegationRuntimeResult,
  type DelegationRuntimeRun,
  type DelegationRuntimeState,
  type DelegationRuntimeTransition,
  type ProviderRuntimeCapabilityEvidenceV1,
} from "../../delegationRuntime.js";
import {
  getHostRuntimeCapabilityEvidence,
  sameProviderRuntimeCapabilityEvidence,
} from "../hosts.js";
import { db, dbDiagnosticCode, inImmediateTransaction, logDbDiagnostic } from "../core.js";
import { assertDelegationRuntimeCapacity } from "./capacity.js";

function rowToDelegationRuntimeRun(row: Record<string, unknown>): DelegationRuntimeRun {
  let result: DelegationRuntimeResult | null = null;
  if (row.result_json != null) {
    try {
      const parsed = JSON.parse(String(row.result_json)) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        result = parsed as DelegationRuntimeResult;
      }
    } catch (error) {
      result = null;
      logDbDiagnostic("row_delegation_runtime_result", dbDiagnosticCode(error));
    }
  }
  let capabilityEvidence: ProviderRuntimeCapabilityEvidenceV1 | null = null;
  if (row.capability_evidence_json != null) {
    try {
      capabilityEvidence = assertUsableProviderRuntimeCapabilities(
        JSON.parse(String(row.capability_evidence_json)),
        {
          providerId: String(row.provider_id) as ProviderId,
          hostId: String(row.host_id),
        },
        { allowTestFixture: true, allowStale: true },
      );
    } catch (error) {
      capabilityEvidence = null;
      logDbDiagnostic("row_delegation_runtime_capabilities", dbDiagnosticCode(error));
    }
  }
  return {
    executionId: String(row.execution_id),
    userId: String(row.user_id),
    delegationId: String(row.delegation_id),
    providerId: String(row.provider_id) as ProviderId,
    hostId: String(row.host_id),
    workspaceId: String(row.workspace_id),
    state: String(row.state) as DelegationRuntimeState,
    revision: Number(row.revision),
    cancelEpoch: Number(row.cancel_epoch),
    nativeRunId: row.native_run_id == null ? null : String(row.native_run_id),
    adapterVersion: row.adapter_version == null ? null : String(row.adapter_version),
    capabilityEvidence,
    result,
    errorCode: row.error_code == null ? null : String(row.error_code),
    error: row.error == null ? null : String(row.error),
    startedAt: row.started_at == null ? null : Number(row.started_at),
    endedAt: row.ended_at == null ? null : Number(row.ended_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function getDelegationRuntimeRun(
  userId: string,
  executionId: string,
): DelegationRuntimeRun | null {
  const row = db
    .prepare(
      "SELECT * FROM delegation_runtime_runs WHERE user_id = ? AND execution_id = ?",
    )
    .get(userId, executionId) as Record<string, unknown> | undefined;
  return row ? rowToDelegationRuntimeRun(row) : null;
}

export function getLatestDelegationRuntimeRun(
  userId: string,
  delegationId: string,
): DelegationRuntimeRun | null {
  const row = db
    .prepare(
      "SELECT * FROM delegation_runtime_runs WHERE user_id = ? AND delegation_id = ? ORDER BY created_at DESC LIMIT 1",
    )
    .get(userId, delegationId) as Record<string, unknown> | undefined;
  return row ? rowToDelegationRuntimeRun(row) : null;
}

export function listDelegationRuntimeRuns(userId: string): DelegationRuntimeRun[] {
  const rows = db
    .prepare(
      "SELECT * FROM delegation_runtime_runs WHERE user_id = ? ORDER BY created_at DESC",
    )
    .all(userId) as Record<string, unknown>[];
  return rows.map(rowToDelegationRuntimeRun);
}

/**
 * Insert exactly one runtime execution. Only the reservation function may call
 * this after capability, intent, plan, and capacity checks have passed.
 */
function insertDelegationRuntimeRun(
  input: DelegationRuntimeInsert,
): DelegationRuntimeRun | null {
  const now = input.now ?? Date.now();
  const result = db.prepare(
    `INSERT INTO delegation_runtime_runs
       (execution_id, user_id, delegation_id, provider_id, host_id, workspace_id,
        state, revision, cancel_epoch, adapter_version, capability_evidence_json,
        created_at, updated_at)
     SELECT ?, ?, delegation.id, ?, delegation.target_host_id, delegation.target_workspace_id,
            'queued', 0, ?, ?, ?, ?, ?
     FROM delegations AS delegation
     JOIN hosts AS host
       ON host.id = delegation.target_host_id AND host.user_id = delegation.user_id
     JOIN workspaces AS workspace
       ON workspace.id = delegation.target_workspace_id
       AND workspace.user_id = delegation.user_id
       AND workspace.host_id = host.id
     WHERE delegation.id = ?
       AND delegation.user_id = ?
       AND delegation.target_provider = ?
       AND delegation.target_host_id = ?
       AND delegation.target_workspace_id = ?
       AND NOT EXISTS (
         SELECT 1 FROM delegation_runs AS legacy_run
         WHERE legacy_run.user_id = delegation.user_id
           AND legacy_run.delegation_id = delegation.id
       )
     ON CONFLICT DO NOTHING`,
  ).run(
    input.executionId,
    input.userId,
    input.providerId,
    input.cancelEpoch ?? 0,
    input.adapterVersion,
    input.capabilityEvidence ? JSON.stringify(input.capabilityEvidence) : null,
    now,
    now,
    input.delegationId,
    input.userId,
    input.providerId,
    input.hostId,
    input.workspaceId,
  );
  if (Number(result.changes) !== 1) return null;
  return getDelegationRuntimeRun(input.userId, input.executionId);
}

/**
 * Atomically reserve one fixed-capacity runtime slot and insert its queued row.
 * The transaction ends before any Provider RPC; the row itself reserves the
 * slot while the adapter start request is in flight.
 */
export function reserveDelegationRuntimeRun(
  input: DelegationRuntimeInsert,
): DelegationRuntimeRun | null {
  if (!input.capabilityEvidence) {
    throw new DelegationRuntimeError(
      409,
      "provider_adapter_unverified",
      "runtime capability evidence is required before reserving execution",
    );
  }
  return inImmediateTransaction(() => {
    const now = input.now ?? Date.now();
    const requestedEvidence = assertUsableProviderRuntimeCapabilities(
      input.capabilityEvidence,
      { providerId: input.providerId, hostId: input.hostId, now },
    );
    const currentEvidence = getHostRuntimeCapabilityEvidence(
      input.userId,
      input.hostId,
      input.providerId,
      now,
    );
    if (!currentEvidence || !sameProviderRuntimeCapabilityEvidence(currentEvidence, requestedEvidence)) {
      throw new DelegationRuntimeError(
        409,
        "provider_adapter_unverified",
        "Provider runtime capability evidence changed before execution reservation",
      );
    }
    const capabilityEvidence = assertUsableProviderRuntimeCapabilities(
      currentEvidence,
      { providerId: input.providerId, hostId: input.hostId, now },
    );
    const target = db.prepare(
      `SELECT delegation.target_host_id, delegation.target_workspace_id
       FROM delegations AS delegation
       JOIN delegation_dispatch_intents AS intent
         ON intent.user_id = delegation.user_id
         AND intent.delegation_id = delegation.id
         AND intent.status = 'confirmed'
       WHERE delegation.user_id = ? AND delegation.id = ?
         AND delegation.status = 'planned' AND delegation.expires_at > ?
         AND delegation.permission <> 'readonly'
         AND delegation.target_provider = ?
         AND delegation.target_host_id = ?
         AND delegation.target_workspace_id = ?`,
    ).get(
      input.userId,
      input.delegationId,
      now,
      input.providerId,
      input.hostId,
      input.workspaceId,
    ) as { target_host_id: string; target_workspace_id: string } | undefined;
    if (!target) return null;
    const existing = db.prepare(
      `SELECT 1 FROM delegation_runs WHERE delegation_id = ?
       UNION ALL
       SELECT 1 FROM delegation_runtime_runs WHERE delegation_id = ?
       LIMIT 1`,
    ).get(input.delegationId, input.delegationId);
    if (existing) return null;
    assertDelegationRuntimeCapacity(
      input.userId,
      target.target_host_id,
      target.target_workspace_id,
    );
    return insertDelegationRuntimeRun({ ...input, capabilityEvidence });
  });
}

/**
 * Compare-and-swap one runtime state transition. The caller must present the
 * revision and states it observed; if another writer already moved the row the
 * update changes nothing and returns null. A lost race is never retried here.
 */
export function transitionDelegationRuntimeRun(
  input: DelegationRuntimeTransition,
): DelegationRuntimeRun | null {
  if (input.expectedStates.length === 0) {
    throw new Error("expectedStates may not be empty");
  }
  for (const state of input.expectedStates) {
    if (!(DELEGATION_RUNTIME_STATES as readonly string[]).includes(state)) {
      throw new Error(`invalid expected runtime state: ${state}`);
    }
    if (!canTransitionRuntime(state, input.nextState)) {
      throw new Error(`invalid runtime transition: ${state} -> ${input.nextState}`);
    }
  }
  if (!(DELEGATION_RUNTIME_STATES as readonly string[]).includes(input.nextState)) {
    throw new Error(`invalid next runtime state: ${input.nextState}`);
  }

  const now = input.now ?? Date.now();
  const sets = ["state = ?", "revision = revision + 1", "updated_at = ?"];
  const values: (string | number | null)[] = [input.nextState, now];
  const patch = input.patch ?? {};
  if ("nativeRunId" in patch) {
    sets.push("native_run_id = ?");
    values.push(patch.nativeRunId ?? null);
  }
  if ("adapterVersion" in patch) {
    sets.push("adapter_version = ?");
    values.push(patch.adapterVersion ?? null);
  }
  if ("result" in patch) {
    sets.push("result_json = ?");
    values.push(patch.result ? JSON.stringify(patch.result) : null);
  }
  if ("errorCode" in patch) {
    sets.push("error_code = ?");
    values.push(patch.errorCode ?? null);
  }
  if ("error" in patch) {
    sets.push("error = ?");
    values.push(patch.error ?? null);
  }
  if ("cancelEpoch" in patch) {
    sets.push("cancel_epoch = ?");
    values.push(patch.cancelEpoch ?? 0);
  }
  if ("startedAt" in patch) {
    sets.push("started_at = ?");
    values.push(patch.startedAt ?? null);
  }
  if ("endedAt" in patch) {
    sets.push("ended_at = ?");
    values.push(patch.endedAt ?? null);
  }

  values.push(input.userId, input.executionId, input.expectedRevision);
  const statePlaceholders = input.expectedStates.map(() => "?").join(", ");
  const result = db.prepare(
    `UPDATE delegation_runtime_runs
     SET ${sets.join(", ")}
     WHERE user_id = ? AND execution_id = ? AND revision = ? AND state IN (${statePlaceholders})`,
  ).run(...values, ...input.expectedStates);
  if (Number(result.changes) !== 1) return null;
  return getDelegationRuntimeRun(input.userId, input.executionId);
}

/**
 * Gateway restart reconciliation. A runtime execution that has not reached an
 * explicit terminal state is unknown, not successful and not replayable.
 */
export function recoverAbandonedDelegationRuntimeRuns(now = Date.now()): number {
  const result = db.prepare(
    `UPDATE delegation_runtime_runs
     SET state = 'outcome_unknown',
         error_code = 'operation_outcome_unknown',
         error = 'Gateway restarted before the runtime execution reached a terminal state; it was not replayed',
         ended_at = ?, updated_at = ?, revision = revision + 1
     WHERE state IN ('queued', 'dispatching', 'running', 'cancel_requested')`,
  ).run(now, now);
  return Number(result.changes);
}
