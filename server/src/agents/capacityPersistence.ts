import { db } from "../db/core.js";
import type { HostProbeLane } from "../hostProbeScheduler.js";

export interface PersistedAgentOwnership {
  agentId: string;
  currentInstanceId: string | null;
  retiredInstanceIds: string[];
  updatedAt: number;
}

export interface PersistedAgentCapacityQuarantine {
  agentId: string;
  id: string;
  instanceId: string | null;
  reason: string;
  handles: string[];
  holdIds: string[];
  holdHandles: Record<string, string>;
  at: number;
}

export interface PersistedAgentCapacityRecoveryAudit {
  agentId: string;
  actor: string;
  reason: string;
  evidence: string;
  handles: string[];
  releasedHolds: string[];
  at: number;
}

export interface AgentCapacityFenceInput {
  ownership: {
    agentId: string;
    currentInstanceId: string | null;
    retiredInstanceIds: string[];
  };
  quarantine: {
    agentId: string;
    id: string;
    instanceId: string | null;
    reason: string;
    handles: string[];
    at: number;
  };
  holdId: string;
  processHandle: string | null;
  lane: HostProbeLane | null;
}

export class CapacityFencePersistenceError extends Error {
  readonly code = "agent_capacity_fence_persistence_failed";
  readonly capacityHoldId?: string;

  constructor(
    message: string,
    readonly detail?: unknown,
    capacityHoldId?: string,
  ) {
    const suffix = detail instanceof Error && detail.message ? `: ${detail.message}` : "";
    super(`${message}${suffix}`);
    this.name = "CapacityFencePersistenceError";
    this.capacityHoldId = capacityHoldId;
  }
}

export function isCapacityFencePersistenceError(
  error: unknown,
): error is CapacityFencePersistenceError {
  return (
    error instanceof CapacityFencePersistenceError ||
    (Boolean(error) &&
      typeof error === "object" &&
      (error as { code?: unknown }).code === "agent_capacity_fence_persistence_failed")
  );
}

function parseJsonStringArray(raw: unknown, field: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    throw new Error(`malformed persisted Agent security state: ${field}`);
  }
  if (!Array.isArray(parsed) || parsed.some((value) => typeof value !== "string")) {
    throw new Error(`malformed persisted Agent security state: ${field}`);
  }
  return parsed as string[];
}

function parseAgentCapacityFenceInput(raw: unknown): AgentCapacityFenceInput {
  const malformed = () =>
    new Error("malformed persisted Agent security state: pending_fence_payload_json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    throw malformed();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw malformed();
  const value = parsed as Record<string, unknown>;
  const ownership = value.ownership as Record<string, unknown> | undefined;
  const quarantine = value.quarantine as Record<string, unknown> | undefined;
  if (
    !ownership ||
    typeof ownership !== "object" ||
    Array.isArray(ownership) ||
    !quarantine ||
    typeof quarantine !== "object" ||
    Array.isArray(quarantine)
  ) {
    throw malformed();
  }
  const stringArray = (item: unknown): item is string[] =>
    Array.isArray(item) && item.every((entry) => typeof entry === "string");
  const nullableString = (item: unknown): item is string | null =>
    item === null || typeof item === "string";
  if (
    typeof ownership.agentId !== "string" ||
    !ownership.agentId ||
    !nullableString(ownership.currentInstanceId) ||
    !stringArray(ownership.retiredInstanceIds) ||
    typeof quarantine.agentId !== "string" ||
    quarantine.agentId !== ownership.agentId ||
    typeof quarantine.id !== "string" ||
    !quarantine.id ||
    !nullableString(quarantine.instanceId) ||
    typeof quarantine.reason !== "string" ||
    !stringArray(quarantine.handles) ||
    typeof quarantine.at !== "number" ||
    !Number.isFinite(quarantine.at) ||
    typeof value.holdId !== "string" ||
    !value.holdId.startsWith(`${quarantine.id}:`) ||
    !nullableString(value.processHandle) ||
    (value.lane !== null &&
      value.lane !== "telemetry" &&
      value.lane !== "provider-cli" &&
      value.lane !== "usage-quota")
  ) {
    throw malformed();
  }
  return {
    ownership: {
      agentId: ownership.agentId,
      currentInstanceId: ownership.currentInstanceId,
      retiredInstanceIds: ownership.retiredInstanceIds,
    },
    quarantine: {
      agentId: quarantine.agentId,
      id: quarantine.id,
      instanceId: quarantine.instanceId,
      reason: quarantine.reason,
      handles: quarantine.handles,
      at: quarantine.at,
    },
    holdId: value.holdId,
    processHandle: value.processHandle,
    lane: value.lane,
  };
}

interface ParsedPersistedCapacityHold {
  holdId: string;
  agentId: string;
  quarantineId: string;
  processHandle: string;
  lane: HostProbeLane | null;
  reserved: 0 | 1;
  releasedAt: number | null;
}

function parsePersistedCapacityHold(
  row: Record<string, unknown>,
): ParsedPersistedCapacityHold {
  const reserved = row.reserved;
  if (reserved !== 0 && reserved !== 1) {
    throw new Error("malformed persisted Agent capacity reservation flag");
  }
  let lane: HostProbeLane | null = null;
  if (row.lane != null) {
    if (
      row.lane !== "telemetry" &&
      row.lane !== "provider-cli" &&
      row.lane !== "usage-quota"
    ) {
      throw new Error("malformed persisted Agent capacity reservation lane");
    }
    lane = row.lane;
  }
  const releasedAt = row.released_at == null ? null : Number(row.released_at);
  if (releasedAt !== null && !Number.isFinite(releasedAt)) {
    throw new Error("malformed persisted Agent capacity release timestamp");
  }
  if (reserved === 1 && (releasedAt !== null || lane === null)) {
    throw new Error("malformed persisted Agent capacity hold");
  }
  if (reserved === 0 && releasedAt === null && lane !== null) {
    throw new Error("malformed persisted Agent capacity hold");
  }
  return {
    holdId: String(row.hold_id),
    agentId: String(row.agent_id),
    quarantineId: String(row.quarantine_id),
    processHandle: row.process_handle == null ? "unknown" : String(row.process_handle),
    lane,
    reserved: reserved as 0 | 1,
    releasedAt,
  };
}

export function loadPersistedAgentOwnership(): PersistedAgentOwnership[] {
  const rows = db
    .prepare(
      `SELECT agent_id, current_instance_id, retired_instance_ids_json, updated_at
       FROM agent_ownership_state`,
    )
    .all() as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    agentId: String(row.agent_id),
    currentInstanceId:
      row.current_instance_id == null ? null : String(row.current_instance_id),
    retiredInstanceIds: parseJsonStringArray(
      row.retired_instance_ids_json,
      "retired_instance_ids_json",
    ),
    updatedAt: Number(row.updated_at) || 0,
  }));
}

export function persistAgentOwnership(
  agentId: string,
  currentInstanceId: string | null,
  retiredInstanceIds: Iterable<string>,
): void {
  db.prepare(
    `INSERT INTO agent_ownership_state(
       agent_id, current_instance_id, retired_instance_ids_json, updated_at
     ) VALUES (?, ?, ?, ?)
     ON CONFLICT(agent_id) DO UPDATE SET
       current_instance_id = excluded.current_instance_id,
       retired_instance_ids_json = excluded.retired_instance_ids_json,
       updated_at = excluded.updated_at`,
  ).run(
    agentId,
    currentInstanceId,
    JSON.stringify([...retiredInstanceIds]),
    Date.now(),
  );
}

export function loadPersistedCapacityQuarantines(): PersistedAgentCapacityQuarantine[] {
  const quarantineRows = db
    .prepare(
      `SELECT agent_id, quarantine_id, instance_id, reason, handles_json, created_at
       FROM agent_capacity_quarantine`,
    )
    .all() as Array<Record<string, unknown>>;
  const quarantineIds = new Map(
    quarantineRows.map((row) => [String(row.agent_id), String(row.quarantine_id)]),
  );
  const holdRows = db
    .prepare(
      `SELECT hold_id, agent_id, quarantine_id, process_handle, lane, reserved, released_at
       FROM agent_capacity_holds`,
    )
    .all() as Array<Record<string, unknown>>;
  const holdsByAgent = new Map<string, string[]>();
  const holdHandlesByAgent = new Map<string, Record<string, string>>();
  for (const raw of holdRows) {
    const hold = parsePersistedCapacityHold(raw);
    if (hold.releasedAt !== null) continue;
    if (quarantineIds.get(hold.agentId) !== hold.quarantineId) {
      throw new Error("orphaned persisted Agent capacity hold");
    }
    const agentId = hold.agentId;
    const holds = holdsByAgent.get(agentId) ?? [];
    holds.push(hold.holdId);
    holdsByAgent.set(agentId, holds);
    const handles = holdHandlesByAgent.get(agentId) ?? {};
    handles[hold.holdId] = hold.processHandle;
    holdHandlesByAgent.set(agentId, handles);
  }
  return quarantineRows.map((row) => {
    const agentId = String(row.agent_id);
    return {
      agentId,
      id: String(row.quarantine_id),
      instanceId: row.instance_id == null ? null : String(row.instance_id),
      reason: String(row.reason),
      handles: parseJsonStringArray(row.handles_json, "handles_json"),
      holdIds: holdsByAgent.get(agentId) ?? [],
      holdHandles: holdHandlesByAgent.get(agentId) ?? {},
      at: Number(row.created_at) || Date.now(),
    };
  });
}

export function persistCapacityQuarantine(
  agentId: string,
  record: {
    id: string;
    instanceId: string | null;
    reason: string;
    handles: Iterable<string>;
    at: number;
  },
): void {
  db.prepare(
    `INSERT INTO agent_capacity_quarantine(
       agent_id, quarantine_id, instance_id, reason, handles_json, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(agent_id) DO UPDATE SET
       quarantine_id = excluded.quarantine_id,
       instance_id = excluded.instance_id,
       reason = excluded.reason,
       handles_json = excluded.handles_json,
       updated_at = excluded.updated_at`,
  ).run(
    agentId,
    record.id,
    record.instanceId,
    record.reason,
    JSON.stringify([...record.handles]),
    record.at,
    Date.now(),
  );
}

export function persistCapacityHold(
  agentId: string,
  quarantineId: string,
  holdId: string,
  processHandle: string | null,
): void {
  const now = Date.now();
  db.prepare(
    `INSERT INTO agent_capacity_holds(
       hold_id, agent_id, quarantine_id, process_handle, reserved, created_at, updated_at
     ) VALUES (?, ?, ?, ?, 0, ?, ?)
     ON CONFLICT(hold_id) DO UPDATE SET
       process_handle = COALESCE(excluded.process_handle, agent_capacity_holds.process_handle),
       updated_at = excluded.updated_at`,
  ).run(holdId, agentId, quarantineId, processHandle, now, now);
}

export function persistAgentCapacityFenceJournaled(input: AgentCapacityFenceInput): void {
  try {
    db.prepare(
      `INSERT INTO agent_capacity_fence_pending(agent_id, hold_id, payload_json, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(hold_id) DO UPDATE SET
         agent_id = excluded.agent_id,
         payload_json = excluded.payload_json,
         created_at = excluded.created_at`,
    ).run(
      input.ownership.agentId,
      input.holdId,
      JSON.stringify(input),
      Date.now(),
    );
    persistAgentCapacityFenceAtomic(input);
  } catch (error) {
    throw new CapacityFencePersistenceError(
      "durable capacity fence persist failed",
      error,
      input.holdId,
    );
  }
}

export function loadPendingAgentCapacityFences(): AgentCapacityFenceInput[] {
  const rows = db
    .prepare(
      `SELECT agent_id, hold_id, payload_json
       FROM agent_capacity_fence_pending
       ORDER BY created_at ASC, hold_id ASC`,
    )
    .all() as Array<Record<string, unknown>>;
  return rows.map((row) => {
    const input = parseAgentCapacityFenceInput(row.payload_json);
    if (
      String(row.agent_id) !== input.ownership.agentId ||
      String(row.hold_id) !== input.holdId
    ) {
      throw new Error("malformed persisted Agent security state: pending_fence_index");
    }
    return input;
  });
}

export function reconcilePendingAgentCapacityFences(): number {
  const pending = loadPendingAgentCapacityFences();
  let reconciled = 0;
  for (const input of pending) {
    try {
      persistAgentCapacityFenceAtomic(input);
      reconciled += 1;
    } catch (error) {
      throw new CapacityFencePersistenceError(
        "pending durable capacity fence commit failed",
        error,
        input.holdId,
      );
    }
  }
  return reconciled;
}

export function persistAgentCapacityFenceAtomic(input: AgentCapacityFenceInput): void {
  const now = Date.now();
  db.exec("BEGIN IMMEDIATE");
  try {
    const existingOwnership = db
      .prepare(
        `SELECT current_instance_id, retired_instance_ids_json
         FROM agent_ownership_state
         WHERE agent_id = ?`,
      )
      .get(input.ownership.agentId) as
      | { current_instance_id: string | null; retired_instance_ids_json: string }
      | undefined;
    const retiredInstanceIds = new Set(input.ownership.retiredInstanceIds);
    let currentInstanceId = input.ownership.currentInstanceId;
    if (existingOwnership) {
      for (const instanceId of parseJsonStringArray(
        existingOwnership.retired_instance_ids_json,
        "retired_instance_ids_json",
      )) {
        retiredInstanceIds.add(instanceId);
      }
      const existingCurrent =
        existingOwnership.current_instance_id == null
          ? null
          : String(existingOwnership.current_instance_id);
      if (existingCurrent && !retiredInstanceIds.has(existingCurrent)) {
        currentInstanceId = existingCurrent;
      }
    }
    if (currentInstanceId && retiredInstanceIds.has(currentInstanceId)) {
      currentInstanceId = null;
    }
    db.prepare(
      `INSERT INTO agent_ownership_state(
         agent_id, current_instance_id, retired_instance_ids_json, updated_at
       ) VALUES (?, ?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET
         current_instance_id = excluded.current_instance_id,
         retired_instance_ids_json = excluded.retired_instance_ids_json,
         updated_at = excluded.updated_at`,
    ).run(
      input.ownership.agentId,
      currentInstanceId,
      JSON.stringify([...retiredInstanceIds]),
      now,
    );
    db.prepare(
      `INSERT INTO agent_capacity_quarantine(
         agent_id, quarantine_id, instance_id, reason, handles_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET
         quarantine_id = excluded.quarantine_id,
         instance_id = excluded.instance_id,
         reason = excluded.reason,
         handles_json = excluded.handles_json,
         updated_at = excluded.updated_at`,
    ).run(
      input.quarantine.agentId,
      input.quarantine.id,
      input.quarantine.instanceId,
      input.quarantine.reason,
      JSON.stringify(input.quarantine.handles),
      input.quarantine.at,
      now,
    );
    db.prepare(
      `INSERT INTO agent_capacity_holds(
         hold_id, agent_id, quarantine_id, process_handle, lane, reserved,
         created_at, updated_at, released_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT(hold_id) DO UPDATE SET
         agent_id = excluded.agent_id,
         quarantine_id = excluded.quarantine_id,
         process_handle = excluded.process_handle,
         lane = excluded.lane,
         reserved = excluded.reserved,
         updated_at = excluded.updated_at,
         released_at = NULL`,
    ).run(
      input.holdId,
      input.quarantine.agentId,
      input.quarantine.id,
      input.processHandle,
      input.lane,
      input.lane ? 1 : 0,
      now,
      now,
    );
    db.prepare("DELETE FROM agent_capacity_fence_pending WHERE hold_id = ?").run(input.holdId);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function validatePersistedAgentSecurityState(): void {
  loadPersistedAgentOwnership();
  loadPersistedCapacityQuarantines();
  loadReservedHostProbeCapacity();
  loadPendingAgentCapacityFences();
  listPersistedAgentCapacityRecoveryAudit();
}

export function persistHostProbeCapacityReservation(
  holdId: string,
  lane: HostProbeLane,
): void {
  const result = db
    .prepare(
      `UPDATE agent_capacity_holds
       SET lane = ?, reserved = 1, updated_at = ?
       WHERE hold_id = ?`,
    )
    .run(lane, Date.now(), holdId);
  if (Number(result.changes) !== 1) {
    throw new CapacityFencePersistenceError(
      "cannot reserve a missing persisted Agent capacity hold",
      undefined,
      holdId,
    );
  }
}

export function markPersistedCapacityHoldReleased(holdId: string): void {
  const now = Date.now();
  db.prepare(
    `UPDATE agent_capacity_holds
     SET reserved = 0, released_at = ?, updated_at = ?
     WHERE hold_id = ?`,
  ).run(now, now, holdId);
}

export function loadReservedHostProbeCapacity(): Array<{
  holdId: string;
  lane: HostProbeLane;
}> {
  const rows = db
    .prepare(
      `SELECT hold_id, agent_id, quarantine_id, process_handle, lane, reserved, released_at
       FROM agent_capacity_holds`,
    )
    .all() as Array<Record<string, unknown>>;
  return rows
    .map(parsePersistedCapacityHold)
    .filter(
      (hold): hold is ParsedPersistedCapacityHold & { lane: HostProbeLane } =>
        hold.reserved === 1 && hold.lane !== null,
    )
    .map((hold) => ({ holdId: hold.holdId, lane: hold.lane }));
}

export function persistAgentCapacityRecovery(
  recovery: PersistedAgentCapacityRecoveryAudit & { quarantineId: string },
): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      `INSERT INTO agent_capacity_recovery_audit(
         agent_id, actor, reason, evidence, handles_json, released_holds_json, at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      recovery.agentId,
      recovery.actor,
      recovery.reason,
      recovery.evidence,
      JSON.stringify(recovery.handles),
      JSON.stringify(recovery.releasedHolds),
      recovery.at,
    );
    const now = recovery.at;
    for (const holdId of recovery.releasedHolds) {
      db.prepare(
        `UPDATE agent_capacity_holds
         SET reserved = 0, released_at = ?, updated_at = ?
         WHERE hold_id = ?`,
      ).run(now, now, holdId);
    }
    db.prepare("DELETE FROM agent_capacity_fence_pending WHERE agent_id = ?").run(
      recovery.agentId,
    );
    db.prepare("DELETE FROM agent_capacity_quarantine WHERE agent_id = ?").run(
      recovery.agentId,
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function listPersistedAgentCapacityRecoveryAudit(
  agentId?: string,
): PersistedAgentCapacityRecoveryAudit[] {
  const statement = agentId
    ? db.prepare(
        `SELECT agent_id, actor, reason, evidence, handles_json,
                released_holds_json, at
         FROM agent_capacity_recovery_audit
         WHERE agent_id = ?
         ORDER BY id ASC`,
      )
    : db.prepare(
        `SELECT agent_id, actor, reason, evidence, handles_json,
                released_holds_json, at
         FROM agent_capacity_recovery_audit
         ORDER BY id ASC`,
      );
  const rows = (agentId ? statement.all(agentId) : statement.all()) as Array<
    Record<string, unknown>
  >;
  return rows.map((row) => ({
    agentId: String(row.agent_id),
    actor: String(row.actor),
    reason: String(row.reason),
    evidence: String(row.evidence),
    handles: parseJsonStringArray(row.handles_json, "audit_handles_json"),
    releasedHolds: parseJsonStringArray(
      row.released_holds_json,
      "audit_released_holds_json",
    ),
    at: Number(row.at) || 0,
  }));
}

export function deletePersistedAgentStateForTests(agentId: string): void {
  db.prepare("DELETE FROM agent_capacity_fence_pending WHERE agent_id = ?").run(agentId);
  db.prepare("DELETE FROM agent_capacity_holds WHERE agent_id = ?").run(agentId);
  db.prepare("DELETE FROM agent_capacity_quarantine WHERE agent_id = ?").run(agentId);
  db.prepare("DELETE FROM agent_ownership_state WHERE agent_id = ?").run(agentId);
  db.prepare("DELETE FROM agent_capacity_recovery_audit WHERE agent_id = ?").run(agentId);
}
