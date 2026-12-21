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

function parseJsonStringArray(raw: unknown): string[] {
  try {
    const parsed = JSON.parse(String(raw ?? "[]")) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === "string")
      : [];
  } catch {
    return [];
  }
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
    retiredInstanceIds: parseJsonStringArray(row.retired_instance_ids_json),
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
  const holdRows = db
    .prepare(
      `SELECT hold_id, agent_id
       FROM agent_capacity_holds
       WHERE released_at IS NULL`,
    )
    .all() as Array<Record<string, unknown>>;
  const holdsByAgent = new Map<string, string[]>();
  for (const row of holdRows) {
    const agentId = String(row.agent_id);
    const holds = holdsByAgent.get(agentId) ?? [];
    holds.push(String(row.hold_id));
    holdsByAgent.set(agentId, holds);
  }
  return quarantineRows.map((row) => {
    const agentId = String(row.agent_id);
    return {
      agentId,
      id: String(row.quarantine_id),
      instanceId: row.instance_id == null ? null : String(row.instance_id),
      reason: String(row.reason),
      handles: parseJsonStringArray(row.handles_json),
      holdIds: holdsByAgent.get(agentId) ?? [],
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
      `SELECT hold_id, lane
       FROM agent_capacity_holds
       WHERE reserved = 1 AND lane IS NOT NULL AND released_at IS NULL`,
    )
    .all() as Array<Record<string, unknown>>;
  return rows
    .map((row) => ({ holdId: String(row.hold_id), lane: String(row.lane) }))
    .filter(
      (row): row is { holdId: string; lane: HostProbeLane } =>
        row.lane === "telemetry" ||
        row.lane === "provider-cli" ||
        row.lane === "usage-quota",
    );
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
    handles: parseJsonStringArray(row.handles_json),
    releasedHolds: parseJsonStringArray(row.released_holds_json),
    at: Number(row.at) || 0,
  }));
}

export function deletePersistedAgentStateForTests(agentId: string): void {
  db.prepare("DELETE FROM agent_capacity_holds WHERE agent_id = ?").run(agentId);
  db.prepare("DELETE FROM agent_capacity_quarantine WHERE agent_id = ?").run(agentId);
  db.prepare("DELETE FROM agent_ownership_state WHERE agent_id = ?").run(agentId);
  db.prepare("DELETE FROM agent_capacity_recovery_audit WHERE agent_id = ?").run(agentId);
}
