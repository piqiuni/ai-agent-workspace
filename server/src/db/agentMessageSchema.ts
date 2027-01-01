import type { DatabaseSync } from "node:sqlite";

const AGENT_MESSAGE_EVENTS_TABLE = `
CREATE TABLE IF NOT EXISTS agent_message_events (
  user_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  event_id TEXT NOT NULL,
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
)`;

function quotedIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function hasGlobalEventIdUniqueIndex(database: DatabaseSync): boolean {
  const indexes = database.prepare(
    "PRAGMA index_list(agent_message_events)",
  ).all() as Array<{ name?: unknown; unique?: unknown }>;
  for (const index of indexes) {
    if (Number(index.unique) !== 1 || typeof index.name !== "string") continue;
    const columns = database.prepare(
      `PRAGMA index_info(${quotedIdentifier(index.name)})`,
    ).all() as Array<{ name?: unknown }>;
    if (columns.length === 1 && columns[0]?.name === "event_id") return true;
  }
  return false;
}

function rebuildEventsForUserScopedEventIds(database: DatabaseSync): void {
  if (!hasGlobalEventIdUniqueIndex(database)) return;
  database.exec("BEGIN IMMEDIATE");
  try {
    database.exec("DROP TABLE IF EXISTS agent_message_events_scope_rebuild");
    database.exec(
      AGENT_MESSAGE_EVENTS_TABLE
        .replace("agent_message_events", "agent_message_events_scope_rebuild")
        .replace(
          /agent_message_events_scope_rebuild\s*\(/,
          "agent_message_events_scope_rebuild (",
        ),
    );
    database.exec(`
      INSERT INTO agent_message_events_scope_rebuild (
        user_id, message_id, sequence, event_id, host_id, provider_id,
        provider_instance_id, session_id, turn_id, agent_generation,
        connection_epoch, type, receipt_state, settlement_state,
        observed_at_client_ms, final_activity_json, data_json
      )
      SELECT
        user_id, message_id, sequence, event_id, host_id, provider_id,
        provider_instance_id, session_id, turn_id, agent_generation,
        connection_epoch, type, receipt_state, settlement_state,
        observed_at_client_ms, final_activity_json, data_json
      FROM agent_message_events
    `);
    database.exec("DROP TABLE agent_message_events");
    database.exec(
      "ALTER TABLE agent_message_events_scope_rebuild RENAME TO agent_message_events",
    );
    database.exec("COMMIT");
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      /* preserve the original migration error */
    }
    throw error;
  }
}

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
  client_user_message_id TEXT NOT NULL DEFAULT '',
  native_id TEXT NOT NULL DEFAULT '',
  cwd TEXT,
  agent_generation TEXT NOT NULL,
  target_host_updated_at INTEGER NOT NULL DEFAULT 0,
  dispatch_lease_token TEXT,
  dispatch_lease_at INTEGER,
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
${AGENT_MESSAGE_EVENTS_TABLE};
`);

  const messageColumns = new Set(
    (database.prepare("PRAGMA table_info(agent_messages)").all() as Array<{ name?: unknown }>)
      .map((row) => String(row.name ?? "")),
  );
  if (!messageColumns.has("client_user_message_id")) {
    database.exec(
      "ALTER TABLE agent_messages ADD COLUMN client_user_message_id TEXT NOT NULL DEFAULT ''",
    );
  }
  database.exec(`
    UPDATE agent_messages
    SET client_user_message_id = message_id
    WHERE client_user_message_id = '';
  `);
  if (!messageColumns.has("target_host_updated_at")) {
    database.exec(
      "ALTER TABLE agent_messages ADD COLUMN target_host_updated_at INTEGER NOT NULL DEFAULT 0",
    );
  }
  if (!messageColumns.has("dispatch_lease_token")) {
    database.exec(
      "ALTER TABLE agent_messages ADD COLUMN dispatch_lease_token TEXT",
    );
  }
  if (!messageColumns.has("dispatch_lease_at")) {
    database.exec(
      "ALTER TABLE agent_messages ADD COLUMN dispatch_lease_at INTEGER",
    );
  }

  rebuildEventsForUserScopedEventIds(database);
  database.exec(`
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_messages_client_input
  ON agent_messages(user_id, client_user_message_id)
  WHERE client_user_message_id <> '';
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_message_events_user_event
  ON agent_message_events(user_id, event_id);
CREATE INDEX IF NOT EXISTS idx_agent_message_events_message
  ON agent_message_events(user_id, message_id, sequence);
`);
}
