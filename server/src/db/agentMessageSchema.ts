import type { DatabaseSync } from "node:sqlite";

/**
 * Durable identities and event envelopes shared by #738, #739, and #740.
 * Prompt text is deliberately not stored here; only its keyed request digest is
 * retained for idempotency.
 */
export function ensureAgentMessageSchema(database: DatabaseSync): void {
  database.exec(`
CREATE TABLE IF NOT EXISTS agent_message_generations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  provider_id TEXT NOT NULL,
  provider_instance_id TEXT NOT NULL DEFAULT 'default',
  session_id TEXT NOT NULL,
  host_updated_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  retired_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_message_generation_active
  ON agent_message_generations(
    user_id, host_id, provider_id, provider_instance_id, session_id
  )
  WHERE retired_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_agent_message_generation_user_time
  ON agent_message_generations(user_id, created_at DESC, id);
CREATE TABLE IF NOT EXISTS agent_messages (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  provider_id TEXT NOT NULL,
  provider_instance_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  native_id TEXT NOT NULL DEFAULT '',
  cwd TEXT,
  agent_generation TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('queue', 'steer', 'interrupt')),
  receipt_state TEXT NOT NULL CHECK (receipt_state IN (
    'accepted', 'queued', 'dispatched', 'delivered',
    'steered', 'interrupted', 'outcome_unknown'
  )),
  settlement_state TEXT CHECK (
    settlement_state IS NULL OR settlement_state IN (
      'completed', 'failed', 'canceled', 'outcome_unknown'
    )
  ),
  connection_epoch TEXT,
  baseline_turn_id TEXT,
  turn_id TEXT,
  accepted_at INTEGER NOT NULL,
  queued_at INTEGER,
  dispatched_at INTEGER,
  delivered_at INTEGER,
  steered_at INTEGER,
  interrupted_at INTEGER,
  outcome_unknown_at INTEGER,
  settled_at INTEGER,
  final_activity_json TEXT,
  final_activity_truncated INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  error_message TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, message_id)
);
CREATE INDEX IF NOT EXISTS idx_agent_messages_user_time
  ON agent_messages(user_id, created_at DESC, message_id DESC);
CREATE INDEX IF NOT EXISTS idx_agent_messages_host_time
  ON agent_messages(user_id, host_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_messages_session_turn
  ON agent_messages(user_id, host_id, session_id, turn_id);
CREATE TABLE IF NOT EXISTS agent_message_events (
  user_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  event_id TEXT NOT NULL UNIQUE,
  host_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  provider_instance_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  turn_id TEXT,
  agent_generation TEXT NOT NULL,
  connection_epoch TEXT,
  type TEXT NOT NULL,
  receipt_state TEXT NOT NULL,
  settlement_state TEXT,
  observed_at_client_ms INTEGER NOT NULL,
  final_activity_json TEXT,
  data_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (user_id, message_id, sequence),
  FOREIGN KEY (user_id, message_id)
    REFERENCES agent_messages(user_id, message_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_agent_message_events_message
  ON agent_message_events(user_id, message_id, sequence);
`);
}
