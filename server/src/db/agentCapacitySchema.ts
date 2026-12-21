import type { DatabaseSync } from "node:sqlite";

export function ensureAgentCapacitySchema(database: DatabaseSync): void {
  database.exec(`
CREATE TABLE IF NOT EXISTS agent_ownership_state (
  agent_id TEXT PRIMARY KEY,
  current_instance_id TEXT,
  retired_instance_ids_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_capacity_quarantine (
  agent_id TEXT PRIMARY KEY,
  quarantine_id TEXT NOT NULL,
  instance_id TEXT,
  reason TEXT NOT NULL,
  handles_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_capacity_holds (
  hold_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  quarantine_id TEXT NOT NULL,
  process_handle TEXT,
  lane TEXT,
  reserved INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  released_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_agent_capacity_holds_active
  ON agent_capacity_holds(reserved, lane);
CREATE TABLE IF NOT EXISTS agent_capacity_fence_pending (
  agent_id TEXT NOT NULL,
  hold_id TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_capacity_fence_pending_agent
  ON agent_capacity_fence_pending(agent_id, created_at);
CREATE TABLE IF NOT EXISTS agent_capacity_recovery_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  reason TEXT NOT NULL,
  evidence TEXT NOT NULL,
  handles_json TEXT NOT NULL,
  released_holds_json TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_capacity_recovery_agent
  ON agent_capacity_recovery_audit(agent_id, at);
`);
}
