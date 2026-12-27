import type { DatabaseSync } from "node:sqlite";

/**
 * ADR 0028 §1: Incremental usage ledger, UTC daily aggregation buckets,
 * native rate-limit / quota snapshots, and per-user pricing & budget settings.
 *
 * Idempotent: safe to call on every Gateway startup and in tests.
 */
export function ensureUsageSchema(database: DatabaseSync): void {
  database.exec(`
CREATE TABLE IF NOT EXISTS session_usage_ledger (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('codex', 'claude-code', 'agy', 'delegation')),
  session_id TEXT NOT NULL,
  host_name TEXT NOT NULL DEFAULT '',
  workspace_path TEXT,
  title TEXT NOT NULL DEFAULT '',
  model TEXT,
  turn_count INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  native_cost_usd REAL,
  estimated_cost_usd REAL,
  cost_source TEXT NOT NULL DEFAULT 'unpriced'
    CHECK (cost_source IN ('native', 'estimated', 'unpriced')),
  started_at INTEGER,
  last_activity_at INTEGER NOT NULL,
  source_mtime_ms INTEGER NOT NULL DEFAULT 0,
  source_size INTEGER NOT NULL DEFAULT 0,
  synced_at INTEGER NOT NULL,
  parser_version INTEGER NOT NULL DEFAULT 1,
  models_json TEXT NOT NULL DEFAULT '[]',
  model_usage_json TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (user_id, host_id, provider, session_id)
);

CREATE INDEX IF NOT EXISTS idx_session_usage_ledger_user_activity
  ON session_usage_ledger(user_id, last_activity_at DESC);
CREATE INDEX IF NOT EXISTS idx_session_usage_ledger_user_host
  ON session_usage_ledger(user_id, host_id, provider);
CREATE INDEX IF NOT EXISTS idx_session_usage_ledger_user_model
  ON session_usage_ledger(user_id, model);

CREATE TABLE IF NOT EXISTS usage_daily_buckets (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day_utc TEXT NOT NULL,
  host_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('codex', 'claude-code', 'agy', 'delegation')),
  model TEXT NOT NULL DEFAULT '',
  sessions_count INTEGER NOT NULL DEFAULT 0,
  turn_count INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  native_cost_usd REAL NOT NULL DEFAULT 0,
  estimated_cost_usd REAL NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, day_utc, host_id, provider, model)
);

CREATE INDEX IF NOT EXISTS idx_usage_daily_buckets_user_day
  ON usage_daily_buckets(user_id, day_utc);

CREATE TABLE IF NOT EXISTS provider_quota_snapshots (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('codex', 'claude-code', 'agy')),
  limit_id TEXT NOT NULL,
  limit_name TEXT,
  plan_type TEXT,
  primary_used_percent REAL,
  primary_window_minutes INTEGER,
  primary_resets_at INTEGER,
  secondary_used_percent REAL,
  secondary_window_minutes INTEGER,
  secondary_resets_at INTEGER,
  credits_has_credits INTEGER,
  credits_unlimited INTEGER,
  credits_balance REAL,
  spend_control_reached INTEGER,
  sampled_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, host_id, provider, limit_id)
);

CREATE INDEX IF NOT EXISTS idx_provider_quota_snapshots_user_sampled
  ON provider_quota_snapshots(user_id, provider, sampled_at DESC);

CREATE TABLE IF NOT EXISTS usage_user_settings (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  settings_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`);

  // Wave 10A idempotent column migrations for existing session_usage_ledger tables.
  const ledgerCols = new Set(
    (
      database.prepare("PRAGMA table_info(session_usage_ledger)").all() as Array<{
        name: string;
      }>
    ).map((col) => String(col.name)),
  );
  if (!ledgerCols.has("parser_version")) {
    database.exec(
      "ALTER TABLE session_usage_ledger ADD COLUMN parser_version INTEGER NOT NULL DEFAULT 1;",
    );
  }
  if (!ledgerCols.has("models_json")) {
    database.exec(
      "ALTER TABLE session_usage_ledger ADD COLUMN models_json TEXT NOT NULL DEFAULT '[]';",
    );
  }
  if (!ledgerCols.has("model_usage_json")) {
    database.exec(
      "ALTER TABLE session_usage_ledger ADD COLUMN model_usage_json TEXT NOT NULL DEFAULT '[]';",
    );
  }
}
