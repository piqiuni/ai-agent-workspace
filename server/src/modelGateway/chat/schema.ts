import type { DatabaseSync } from "node:sqlite";

export function ensureModelGatewayChatSchema(database: DatabaseSync): void {
  database.exec(`
CREATE TABLE IF NOT EXISTS model_gateway_assistants (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  default_endpoint_id TEXT,
  default_model_id TEXT,
  system_prompt TEXT NOT NULL DEFAULT '',
  temperature REAL,
  max_output_tokens INTEGER,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, id),
  CHECK ((default_endpoint_id IS NULL) = (default_model_id IS NULL))
);

CREATE TABLE IF NOT EXISTS model_gateway_chats (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  title TEXT NOT NULL,
  assistant_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS idx_model_gateway_chats_user_updated
  ON model_gateway_chats(user_id, updated_at DESC, id ASC);

CREATE TABLE IF NOT EXISTS model_gateway_messages (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL,
  attempt_id TEXT,
  operation_id TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, id),
  FOREIGN KEY (user_id, chat_id)
    REFERENCES model_gateway_chats(user_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_model_gateway_messages_chat_order
  ON model_gateway_messages(user_id, chat_id, created_at ASC, id ASC);

CREATE TABLE IF NOT EXISTS model_gateway_attempts (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  user_message_id TEXT NOT NULL,
  assistant_message_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  assistant_snapshot_json TEXT NOT NULL,
  endpoint_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  endpoint_revision INTEGER NOT NULL,
  credential_revision INTEGER,
  state TEXT NOT NULL
    CHECK (state IN (
      'queued', 'in_flight', 'completed', 'failed_before_dispatch',
      'failed_upstream', 'canceled', 'outcome_unknown'
    )),
  finish_reason TEXT,
  error_code TEXT,
  error_phase TEXT,
  usage_json TEXT,
  cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK (cancel_requested IN (0, 1)),
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  settled_at INTEGER,
  PRIMARY KEY (user_id, id),
  UNIQUE (user_id, operation_id),
  FOREIGN KEY (user_id, chat_id)
    REFERENCES model_gateway_chats(user_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_model_gateway_attempts_chat_created
  ON model_gateway_attempts(user_id, chat_id, created_at ASC, id ASC);
CREATE INDEX IF NOT EXISTS idx_model_gateway_attempts_active
  ON model_gateway_attempts(user_id, chat_id, state);

CREATE TABLE IF NOT EXISTS model_gateway_attempt_events (
  user_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  event_type TEXT NOT NULL
    CHECK (event_type IN ('text_delta', 'reasoning_delta', 'usage', 'attempt_end')),
  data_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, attempt_id, seq),
  FOREIGN KEY (user_id, attempt_id)
    REFERENCES model_gateway_attempts(user_id, id) ON DELETE CASCADE
);
`);
}
