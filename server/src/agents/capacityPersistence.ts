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

export function persistAgentCapacityFenceAtomic(input: {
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
}): void {
  const now = Date.now();
  db.exec("BEGIN IMMEDIATE");
  try {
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
      input.ownership.currentInstanceId,
      JSON.stringify(input.ownership.retiredInstanceIds),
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
  listPersistedAgentCapacityRecoveryAudit();
}

export function persistHostProbeCapacityReservation(
  holdId: string,
  lane: HostProbeLane,
): void {
  db.prepare(
    `UPDATE agent_capacity_holds
     SET lane = ?, reserved = 1, updated_at = ?
     WHERE hold_id = ?`,
  ).run(lane, Date.now(), holdId);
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
  db.prepare("DELETE FROM agent_capacity_holds WHERE agent_id = ?").run(agentId);
  db.prepare("DELETE FROM agent_capacity_quarantine WHERE agent_id = ?").run(agentId);
  db.prepare("DELETE FROM agent_ownership_state WHERE agent_id = ?").run(agentId);
  db.prepare("DELETE FROM agent_capacity_recovery_audit WHERE agent_id = ?").run(agentId);
}
