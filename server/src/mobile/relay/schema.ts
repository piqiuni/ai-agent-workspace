import type { DatabaseSync } from "node:sqlite";

export function ensureMobileRelayCredentialSchema(database: DatabaseSync): void {
  database.exec(`
CREATE TABLE IF NOT EXISTS mobile_relay_routes (
  route_id TEXT PRIMARY KEY,
  gateway_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  gateway_seed_envelope TEXT NOT NULL,
  gateway_expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS mobile_relay_pending_credentials (
  intent_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  gateway_id TEXT NOT NULL,
  route_id TEXT NOT NULL,
  seed_envelope TEXT NOT NULL,
  bootstrap_digest TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  PRIMARY KEY (intent_id, route_id)
);
CREATE INDEX IF NOT EXISTS idx_mobile_relay_pending_route
  ON mobile_relay_pending_credentials(route_id, expires_at, revoked_at);

CREATE TABLE IF NOT EXISTS mobile_relay_credentials (
  device_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  gateway_id TEXT NOT NULL,
  route_id TEXT NOT NULL,
  seed_envelope TEXT NOT NULL,
  bootstrap_digest TEXT NOT NULL,
  short_epoch INTEGER NOT NULL CHECK (short_epoch >= 1),
  short_issued_at INTEGER NOT NULL,
  short_expires_at INTEGER NOT NULL,
  previous_short_epoch INTEGER,
  previous_short_expires_at INTEGER,
  recovery_epoch INTEGER NOT NULL CHECK (recovery_epoch >= 1),
  recovery_issued_at INTEGER NOT NULL,
  recovery_expires_at INTEGER NOT NULL,
  previous_recovery_epoch INTEGER,
  previous_recovery_expires_at INTEGER,
  revoked_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, route_id)
);
CREATE INDEX IF NOT EXISTS idx_mobile_relay_credentials_route
  ON mobile_relay_credentials(route_id, revoked_at);
CREATE INDEX IF NOT EXISTS idx_mobile_relay_credentials_user
  ON mobile_relay_credentials(user_id, device_id, revoked_at);

CREATE TABLE IF NOT EXISTS mobile_relay_refresh_operations (
  operation_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  route_id TEXT NOT NULL,
  descriptor_json TEXT NOT NULL,
  signature TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mobile_relay_refresh_identity
  ON mobile_relay_refresh_operations(user_id, device_id, route_id);
`);
}
