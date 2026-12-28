import type { DatabaseSync } from "node:sqlite";

/**
 * Self-contained ModelEndpoint and credential schema for ADR 0040.
 * The shared database bootstrap will call this module in the integration issue;
 * this domain does not modify existing CLI profile, Provider, or usage tables.
 */
export function ensureModelGatewaySchema(database: DatabaseSync): void {
  database.exec(`
CREATE TABLE IF NOT EXISTS model_gateway_endpoints (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id TEXT NOT NULL UNIQUE,
  schema_version TEXT NOT NULL
    CHECK (schema_version = 'model-endpoint-v1'),
  display_name TEXT NOT NULL,
  protocol TEXT NOT NULL
    CHECK (protocol IN (
      'openai-compatible-chat',
      'openai-responses',
      'anthropic-messages',
      'gemini-generate-content'
    )),
  base_url TEXT NOT NULL,
  network_class TEXT NOT NULL
    CHECK (network_class IN ('public-https', 'owner-private', 'loopback')),
  auth_mode TEXT NOT NULL
    CHECK (auth_mode IN ('bearer', 'anthropic-api-key', 'gemini-api-key', 'none')),
  enabled INTEGER NOT NULL DEFAULT 0
    CHECK (enabled IN (0, 1)),
  revision INTEGER NOT NULL
    CHECK (revision >= 1),
  credential_revision INTEGER,
  provider_account_id TEXT,
  models_json TEXT NOT NULL DEFAULT '[]',
  timeouts_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, id),
  CHECK (credential_revision IS NULL OR credential_revision >= 1)
);

CREATE INDEX IF NOT EXISTS idx_model_gateway_endpoints_user_updated
  ON model_gateway_endpoints(user_id, updated_at DESC, id ASC);

CREATE TABLE IF NOT EXISTS model_gateway_credentials (
  user_id TEXT NOT NULL,
  endpoint_id TEXT NOT NULL,
  revision INTEGER NOT NULL
    CHECK (revision >= 1),
  envelope TEXT NOT NULL,
  hint TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, endpoint_id),
  FOREIGN KEY (user_id, endpoint_id)
    REFERENCES model_gateway_endpoints(user_id, id)
    ON DELETE CASCADE
);
`);

  const columns = database
    .prepare("PRAGMA table_info(model_gateway_endpoints)")
    .all() as Array<{ name?: string }>;
  if (!columns.some((col) => col.name === "provider_account_id")) {
    database.exec("ALTER TABLE model_gateway_endpoints ADD COLUMN provider_account_id TEXT;");
  }
}
