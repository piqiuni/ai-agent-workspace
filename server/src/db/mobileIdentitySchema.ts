import type { DatabaseSync } from "node:sqlite";

/**
 * Independent persistence for ADR 0039 mobile device identity and grants.
 * Existing ADR 0016 device_grants remain restricted to SecretBundle use.
 */
export function ensureMobileIdentitySchema(database: DatabaseSync): void {
  database.exec(`
CREATE TABLE IF NOT EXISTS mobile_pairing_intents (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  code_hash TEXT NOT NULL UNIQUE,
  gateway_id TEXT NOT NULL,
  gateway_display_name TEXT NOT NULL,
  gateway_public_bundle_json TEXT NOT NULL,
  gateway_fingerprint TEXT NOT NULL,
  routes_json TEXT NOT NULL,
  requested_grants_json TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  status TEXT NOT NULL
    CHECK (status IN ('pending', 'redeemed', 'denied', 'expired', 'burned')),
  redeemed_at INTEGER,
  burned_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_mobile_pairing_intents_user_status
  ON mobile_pairing_intents(user_id, status, expires_at);

CREATE TABLE IF NOT EXISTS mobile_pairing_requests (
  id TEXT PRIMARY KEY,
  intent_id TEXT NOT NULL REFERENCES mobile_pairing_intents(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  device_public_bundle_json TEXT NOT NULL,
  device_key_fingerprint TEXT NOT NULL,
  display_label TEXT NOT NULL,
  platform TEXT CHECK (platform IS NULL OR platform IN ('ios', 'android')),
  requested_grants_json TEXT NOT NULL,
  transcript_hash TEXT NOT NULL UNIQUE,
  nonce TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL
    CHECK (status IN ('pending_owner_confirmation', 'approved', 'denied', 'expired', 'burned')),
  submitted_at INTEGER NOT NULL,
  decided_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_mobile_pairing_requests_user_status
  ON mobile_pairing_requests(user_id, status, submitted_at);
CREATE INDEX IF NOT EXISTS idx_mobile_pairing_requests_device
  ON mobile_pairing_requests(device_id, submitted_at);

CREATE TABLE IF NOT EXISTS mobile_devices (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  public_bundle_json TEXT NOT NULL,
  key_fingerprint TEXT NOT NULL,
  display_label TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_mobile_devices_user
  ON mobile_devices(user_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mobile_devices_active_fingerprint
  ON mobile_devices(user_id, key_fingerprint)
  WHERE status = 'active';

CREATE TABLE IF NOT EXISTS mobile_device_grants (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES mobile_devices(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  capability TEXT NOT NULL,
  resource_kind TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  constraints_json TEXT NOT NULL,
  grant_revision INTEGER NOT NULL CHECK (grant_revision >= 1),
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_mobile_device_grants_device
  ON mobile_device_grants(device_id, capability, revoked_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mobile_device_grants_active
  ON mobile_device_grants(
    device_id, capability, resource_kind, resource_id, constraints_json
  )
  WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS mobile_device_audit (
  id TEXT PRIMARY KEY,
  actor_user_id TEXT NOT NULL,
  device_id TEXT,
  request_id TEXT,
  action TEXT NOT NULL CHECK (action IN (
    'pairing_intent_create',
    'pairing_request_redeem',
    'pairing_request_deny',
    'pairing_request_expire',
    'device_approve',
    'device_revoke'
  )),
  summary_json TEXT NOT NULL,
  result TEXT NOT NULL,
  at INTEGER NOT NULL,
  operation_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_mobile_device_audit_user
  ON mobile_device_audit(actor_user_id, at);
CREATE INDEX IF NOT EXISTS idx_mobile_device_audit_device
  ON mobile_device_audit(device_id, at);

CREATE TRIGGER IF NOT EXISTS mobile_device_audit_no_update
BEFORE UPDATE ON mobile_device_audit
BEGIN
  SELECT RAISE(ABORT, 'mobile_device_audit is append-only');
END;

CREATE TRIGGER IF NOT EXISTS mobile_device_audit_no_delete
BEFORE DELETE ON mobile_device_audit
BEGIN
  SELECT RAISE(ABORT, 'mobile_device_audit is append-only');
END;
`);
}
