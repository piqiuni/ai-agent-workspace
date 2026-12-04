import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { PROVIDER_IDS } from "../contracts.js";
import { db, dbDiagnosticCode, logDbDiagnostic } from "./core.js";
import {
  SECRET_BUNDLE_PAYLOAD_ALG,
  SECRET_BUNDLE_WRAP_ALG,
  type SecretBundleRecipientWrap,
} from "../secretBundleCrypto.js";
import {
  canonicalPairingScopeJson,
  parseDevicePublicBundle,
  type PairingScopeEntry,
  type PairingScopeType,
} from "../deviceTranscript.js";

/**
 * Self-initializing zero-knowledge SQLite storage for ADR 0024 SecretBundle v1.
 *
 * Stores ONLY ciphertext, nonces, auth tags, per-device X25519 wrapped CEKs,
 * signed manifest metadata, and 24-hour replay nonces. Plaintext secrets, CEKs,
 * KEKs, and device private keys never exist in this schema.
 */

export type SecretBundleAuditAction =
  | "secret_bundle_create"
  | "secret_bundle_fetch"
  | "secret_bundle_rekey"
  | "secret_bundle_rejected";

export type SecretBundleAuditResult = "created" | "fetched" | "rekeyed" | "rejected";

export interface SecretBundleRow {
  id: string;
  userId: string;
  scopeType: PairingScopeType;
  scopeId: string;
  currentRevision: number;
  currentKeyEpoch: number;
  createdByDeviceId: string;
  createdAt: number;
  updatedAt: number;
}

export interface SecretBundleRevisionRow {
  bundleId: string;
  revision: number;
  keyEpoch: number;
  payloadAlg: typeof SECRET_BUNDLE_PAYLOAD_ALG;
  payloadNonce: string;
  ciphertext: string;
  payloadAuthTag: string;
  aadSha256: string;
  ciphertextSha256: string;
  recipientsDigest: string;
  senderDeviceId: string;
  senderKeyFingerprint: string;
  manifestNonce: string;
  manifestIssuedAt: number;
  manifestTranscriptHash: string;
  manifestSignature: string;
  createdAt: number;
}

export interface SecretBundleWrappedKeyRow extends SecretBundleRecipientWrap {
  bundleId: string;
  revision: number;
  createdAt: number;
}

export interface DeviceRecord {
  id: string;
  userId: string;
  keyFingerprint: string;
  status: string;
}

export interface ActiveDeviceKeyRecord {
  ed25519PublicKey: string;
  keyFingerprint: string;
  keyEpoch: number;
}

export interface RevisionMetadataRow {
  senderDeviceId: string;
  senderKeyFingerprint: string;
  aadSha256: string;
  ciphertextSha256: string;
  recipientsDigest: string;
  manifestTranscriptHash: string;
}

const REQUIRED_AUDIT_TOKENS = [
  "'secret_bundle_create'",
  "'secret_bundle_fetch'",
  "'secret_bundle_rekey'",
  "'secret_bundle_rejected'",
  "'created'",
  "'fetched'",
  "'rekeyed'",
  "'rejected'",
];

function deviceAuditNeedsUpgrade(database: DatabaseSync): boolean {
  const row = database
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'device_audit'")
    .get() as { sql: string | null } | undefined;
  if (!row?.sql) return false;
  return !REQUIRED_AUDIT_TOKENS.every((token) => row.sql!.includes(token));
}

function upgradeDeviceAuditConstraintLossless(database: DatabaseSync): void {
  database.exec("PRAGMA foreign_keys = OFF");
  try {
    database.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE device_audit_secret_bundle_v2 (
        id TEXT PRIMARY KEY,
        actor_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        device_id TEXT NOT NULL,
        request_id TEXT,
        action TEXT NOT NULL CHECK (action IN (
          'approve', 'deny', 'revoke',
          'secret_bundle_create', 'secret_bundle_fetch', 'secret_bundle_rekey', 'secret_bundle_rejected'
        )),
        scope_json TEXT NOT NULL,
        result TEXT NOT NULL CHECK (result IN (
          'approved', 'denied', 'revoked',
          'created', 'fetched', 'rekeyed', 'rejected'
        )),
        at INTEGER NOT NULL
      );
      INSERT INTO device_audit_secret_bundle_v2
        (id, actor_user_id, device_id, request_id, action, scope_json, result, at)
      SELECT id, actor_user_id, device_id, request_id, action, scope_json, result, at
      FROM device_audit;
      DROP TABLE device_audit;
      ALTER TABLE device_audit_secret_bundle_v2 RENAME TO device_audit;
      CREATE INDEX IF NOT EXISTS idx_device_audit_device
        ON device_audit(device_id, at);
      CREATE INDEX IF NOT EXISTS idx_device_audit_actor
        ON device_audit(actor_user_id, at);
      COMMIT;
    `);
  } catch (cause) {
    try {
      database.exec("ROLLBACK");
    } catch (rollbackError) {
      logDbDiagnostic("secret_bundle_audit_migration_rollback", dbDiagnosticCode(rollbackError));
    }
    throw cause;
  } finally {
    database.exec("PRAGMA foreign_keys = ON");
  }
}

/**
 * Idempotently initializes SecretBundle tables/indexes and losslessly upgrades
 * legacy `device_audit` CHECK constraints without deleting historical rows.
 * Must be called outside any open transaction.
 */
export function ensureSecretBundleSchema(database: DatabaseSync = db): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS secret_bundles (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      scope_type TEXT NOT NULL CHECK (scope_type IN ('profile', 'provider', 'host')),
      scope_id TEXT NOT NULL,
      current_revision INTEGER NOT NULL CHECK (current_revision >= 1),
      current_key_epoch INTEGER NOT NULL CHECK (current_key_epoch >= 1),
      created_by_device_id TEXT NOT NULL REFERENCES devices(id),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_secret_bundles_user_scope
      ON secret_bundles(user_id, scope_type, scope_id, updated_at);

    CREATE TABLE IF NOT EXISTS secret_bundle_revisions (
      bundle_id TEXT NOT NULL REFERENCES secret_bundles(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL CHECK (revision >= 1),
      key_epoch INTEGER NOT NULL CHECK (key_epoch >= 1),
      payload_alg TEXT NOT NULL CHECK (payload_alg = 'AES-256-GCM'),
      payload_nonce TEXT NOT NULL,
      ciphertext TEXT NOT NULL,
      payload_auth_tag TEXT NOT NULL,
      aad_sha256 TEXT NOT NULL,
      ciphertext_sha256 TEXT NOT NULL,
      recipients_digest TEXT NOT NULL,
      sender_device_id TEXT NOT NULL REFERENCES devices(id),
      sender_key_fingerprint TEXT NOT NULL,
      manifest_nonce TEXT NOT NULL,
      manifest_issued_at INTEGER NOT NULL,
      manifest_transcript_hash TEXT NOT NULL,
      manifest_signature TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (bundle_id, revision)
    );
    CREATE INDEX IF NOT EXISTS idx_secret_bundle_revisions_bundle
      ON secret_bundle_revisions(bundle_id, revision DESC);

    CREATE TABLE IF NOT EXISTS secret_bundle_wrapped_keys (
      bundle_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      recipient_device_id TEXT NOT NULL REFERENCES devices(id),
      recipient_key_epoch INTEGER NOT NULL CHECK (recipient_key_epoch >= 1),
      wrap_alg TEXT NOT NULL CHECK (wrap_alg = 'X25519-HKDF-SHA256-AES-256-GCM'),
      ephemeral_public_key TEXT NOT NULL,
      wrap_nonce TEXT NOT NULL,
      wrapped_cek TEXT NOT NULL,
      wrap_auth_tag TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (bundle_id, revision, recipient_device_id),
      FOREIGN KEY (bundle_id, revision)
        REFERENCES secret_bundle_revisions(bundle_id, revision)
        ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_secret_bundle_wrapped_keys_recipient
      ON secret_bundle_wrapped_keys(recipient_device_id, bundle_id, revision);

    CREATE TABLE IF NOT EXISTS secret_bundle_nonces (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('manifest', 'fetch')),
      device_id TEXT NOT NULL,
      nonce TEXT NOT NULL,
      transcript_hash TEXT NOT NULL,
      recorded_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_secret_bundle_nonces_nonce
      ON secret_bundle_nonces(nonce, recorded_at);
    CREATE INDEX IF NOT EXISTS idx_secret_bundle_nonces_transcript
      ON secret_bundle_nonces(transcript_hash, recorded_at);
    CREATE INDEX IF NOT EXISTS idx_secret_bundle_nonces_recorded
      ON secret_bundle_nonces(recorded_at);
  `);

  if (deviceAuditNeedsUpgrade(database)) {
    upgradeDeviceAuditConstraintLossless(database);
  }
}

export function rowToSecretBundle(row: Record<string, unknown>): SecretBundleRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    scopeType: String(row.scope_type) as PairingScopeType,
    scopeId: String(row.scope_id),
    currentRevision: Number(row.current_revision),
    currentKeyEpoch: Number(row.current_key_epoch),
    createdByDeviceId: String(row.created_by_device_id),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function rowToSecretBundleRevision(row: Record<string, unknown>): SecretBundleRevisionRow {
  return {
    bundleId: String(row.bundle_id),
    revision: Number(row.revision),
    keyEpoch: Number(row.key_epoch),
    payloadAlg: SECRET_BUNDLE_PAYLOAD_ALG,
    payloadNonce: String(row.payload_nonce),
    ciphertext: String(row.ciphertext),
    payloadAuthTag: String(row.payload_auth_tag),
    aadSha256: String(row.aad_sha256),
    ciphertextSha256: String(row.ciphertext_sha256),
    recipientsDigest: String(row.recipients_digest),
    senderDeviceId: String(row.sender_device_id),
    senderKeyFingerprint: String(row.sender_key_fingerprint),
    manifestNonce: String(row.manifest_nonce),
    manifestIssuedAt: Number(row.manifest_issued_at),
    manifestTranscriptHash: String(row.manifest_transcript_hash),
    manifestSignature: String(row.manifest_signature),
    createdAt: Number(row.created_at),
  };
}

export function rowToSecretBundleWrappedKey(row: Record<string, unknown>): SecretBundleWrappedKeyRow {
  return {
    bundleId: String(row.bundle_id),
    revision: Number(row.revision),
    recipientDeviceId: String(row.recipient_device_id),
    recipientKeyEpoch: Number(row.recipient_key_epoch),
    wrapAlg: SECRET_BUNDLE_WRAP_ALG,
    ephemeralPublicKey: String(row.ephemeral_public_key),
    wrapNonce: String(row.wrap_nonce),
    wrappedCek: String(row.wrapped_cek),
    wrapAuthTag: String(row.wrap_auth_tag),
    createdAt: Number(row.created_at),
  };
}

export function readDeviceRecord(database: DatabaseSync, deviceId: string): DeviceRecord | null {
  const row = database
    .prepare("SELECT id, user_id, key_fingerprint, status FROM devices WHERE id = ?")
    .get(deviceId) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    id: String(row.id),
    userId: String(row.user_id),
    keyFingerprint: String(row.key_fingerprint),
    status: String(row.status),
  };
}

export function readActiveDeviceKey(
  database: DatabaseSync,
  deviceId: string,
): ActiveDeviceKeyRecord | null {
  const row = database
    .prepare(
      `SELECT public_key, key_fingerprint, key_epoch
       FROM device_keys
       WHERE device_id = ? AND revoked_at IS NULL
       ORDER BY key_epoch DESC, created_at DESC LIMIT 1`,
    )
    .get(deviceId) as Record<string, unknown> | undefined;
  if (!row) return null;
  try {
    const parsed = parseDevicePublicBundle(JSON.parse(String(row.public_key)));
    if (!parsed) return null;
    return {
      ed25519PublicKey: parsed.ed25519PublicKey,
      keyFingerprint: String(row.key_fingerprint),
      keyEpoch: Number(row.key_epoch),
    };
  } catch {
    return null;
  }
}

export function readDeviceEd25519KeyByFingerprint(
  database: DatabaseSync,
  deviceId: string,
  keyFingerprint: string,
): string | null {
  const row = database
    .prepare(
      `SELECT public_key FROM device_keys
       WHERE device_id = ? AND key_fingerprint = ? LIMIT 1`,
    )
    .get(deviceId, keyFingerprint) as { public_key?: unknown } | undefined;
  if (!row) return null;
  try {
    const parsed = parseDevicePublicBundle(JSON.parse(String(row.public_key)));
    return parsed ? parsed.ed25519PublicKey : null;
  } catch {
    return null;
  }
}

export function hasActiveDeviceGrant(
  database: DatabaseSync,
  deviceId: string,
  userId: string,
  scopeType: PairingScopeType,
  scopeId: string,
): boolean {
  return (
    database
      .prepare(
        `SELECT 1 FROM device_grants
         WHERE device_id = ? AND user_id = ? AND scope_type = ? AND scope_id = ?
           AND revoked_at IS NULL
         LIMIT 1`,
      )
      .get(deviceId, userId, scopeType, scopeId) !== undefined
  );
}

export function scopeObjectExistsForOwner(
  database: DatabaseSync,
  userId: string,
  scopeType: PairingScopeType,
  scopeId: string,
): boolean {
  if (scopeType === "provider") {
    return (PROVIDER_IDS as readonly string[]).includes(scopeId);
  }
  if (scopeType === "host") {
    return (
      database
        .prepare("SELECT 1 FROM hosts WHERE id = ? AND user_id = ? LIMIT 1")
        .get(scopeId, userId) !== undefined
    );
  }
  const hasProfiles = database
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'profiles' LIMIT 1")
    .get();
  if (!hasProfiles) return false;
  return (
    database
      .prepare("SELECT 1 FROM profiles WHERE id = ? AND user_id = ? LIMIT 1")
      .get(scopeId, userId) !== undefined
  );
}

export function hasReplayNonceOrTranscript(
  database: DatabaseSync,
  cutoffMs: number,
  nonce: string,
  transcriptHash: string,
): boolean {
  return (
    database
      .prepare(
        `SELECT 1 FROM secret_bundle_nonces
         WHERE recorded_at >= ? AND (nonce = ? OR transcript_hash = ?)
         LIMIT 1`,
      )
      .get(cutoffMs, nonce, transcriptHash) !== undefined
  );
}

export function recordReplayNonce(
  database: DatabaseSync,
  input: {
    kind: "manifest" | "fetch";
    deviceId: string;
    nonce: string;
    transcriptHash: string;
    recordedAt: number;
  },
): void {
  database
    .prepare(
      `INSERT INTO secret_bundle_nonces
       (id, kind, device_id, nonce, transcript_hash, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      crypto.randomUUID(),
      input.kind,
      input.deviceId,
      input.nonce,
      input.transcriptHash,
      input.recordedAt,
    );
}

/**
 * Appends a redacted SecretBundle audit entry to `device_audit`.
 * Never accepts or writes plaintext, ciphertext, wrappedKey, nonce, or signature.
 */
export function appendSecretBundleAudit(
  database: DatabaseSync,
  input: {
    actorUserId: string;
    deviceId: string;
    requestId: string | null;
    action: SecretBundleAuditAction;
    scope: readonly PairingScopeEntry[];
    result: SecretBundleAuditResult;
    at: number;
  },
): void {
  database
    .prepare(
      `INSERT INTO device_audit
       (id, actor_user_id, device_id, request_id, action, scope_json, result, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      crypto.randomUUID(),
      input.actorUserId,
      input.deviceId,
      input.requestId,
      input.action,
      canonicalPairingScopeJson(input.scope),
      input.result,
      input.at,
    );
}

export function insertSecretBundleHeader(
  database: DatabaseSync,
  input: {
    bundleId: string;
    userId: string;
    scopeType: PairingScopeType;
    scopeId: string;
    revision: number;
    keyEpoch: number;
    createdByDeviceId: string;
    now: number;
  },
): void {
  database
    .prepare(
      `INSERT INTO secret_bundles
       (id, user_id, scope_type, scope_id, current_revision, current_key_epoch,
        created_by_device_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.bundleId,
      input.userId,
      input.scopeType,
      input.scopeId,
      input.revision,
      input.keyEpoch,
      input.createdByDeviceId,
      input.now,
      input.now,
    );
}

export function advanceSecretBundleHeader(
  database: DatabaseSync,
  input: {
    bundleId: string;
    userId: string;
    expectedRevision: number;
    revision: number;
    keyEpoch: number;
    now: number;
  },
): void {
  const updated = database
    .prepare(
      `UPDATE secret_bundles
       SET current_revision = ?, current_key_epoch = ?, updated_at = ?
       WHERE id = ? AND user_id = ? AND current_revision = ?`,
    )
    .run(
      input.revision,
      input.keyEpoch,
      input.now,
      input.bundleId,
      input.userId,
      input.expectedRevision,
    );
  if (Number(updated.changes) !== 1) {
    throw new Error("secret bundle revision changed concurrently");
  }
}

export function insertSecretBundleRevisionAndWraps(
  database: DatabaseSync,
  input: {
    bundleId: string;
    revision: number;
    keyEpoch: number;
    payloadAlg: typeof SECRET_BUNDLE_PAYLOAD_ALG;
    payloadNonce: string;
    ciphertext: string;
    payloadAuthTag: string;
    aadSha256: string;
    ciphertextSha256: string;
    recipientsDigest: string;
    senderDeviceId: string;
    senderKeyFingerprint: string;
    manifestNonce: string;
    manifestIssuedAt: number;
    manifestTranscriptHash: string;
    manifestSignature: string;
    recipients: readonly SecretBundleRecipientWrap[];
    createdAt: number;
  },
): void {
  database
    .prepare(
      `INSERT INTO secret_bundle_revisions
       (bundle_id, revision, key_epoch, payload_alg, payload_nonce, ciphertext, payload_auth_tag,
        aad_sha256, ciphertext_sha256, recipients_digest, sender_device_id, sender_key_fingerprint,
        manifest_nonce, manifest_issued_at, manifest_transcript_hash, manifest_signature, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.bundleId,
      input.revision,
      input.keyEpoch,
      input.payloadAlg,
      input.payloadNonce,
      input.ciphertext,
      input.payloadAuthTag,
      input.aadSha256,
      input.ciphertextSha256,
      input.recipientsDigest,
      input.senderDeviceId,
      input.senderKeyFingerprint,
      input.manifestNonce,
      input.manifestIssuedAt,
      input.manifestTranscriptHash,
      input.manifestSignature,
      input.createdAt,
    );

  const insertWrap = database.prepare(
    `INSERT INTO secret_bundle_wrapped_keys
     (bundle_id, revision, recipient_device_id, recipient_key_epoch, wrap_alg,
      ephemeral_public_key, wrap_nonce, wrapped_cek, wrap_auth_tag, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const wrap of input.recipients) {
    insertWrap.run(
      input.bundleId,
      input.revision,
      wrap.recipientDeviceId,
      wrap.recipientKeyEpoch,
      wrap.wrapAlg,
      wrap.ephemeralPublicKey,
      wrap.wrapNonce,
      wrap.wrappedCek,
      wrap.wrapAuthTag,
      input.createdAt,
    );
  }
}

export function getSecretBundleById(
  database: DatabaseSync,
  bundleId: string,
): SecretBundleRow | null {
  const row = database.prepare("SELECT * FROM secret_bundles WHERE id = ?").get(bundleId) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToSecretBundle(row) : null;
}

export function getSecretBundleRevision(
  database: DatabaseSync,
  bundleId: string,
  revision: number,
): SecretBundleRevisionRow | null {
  const row = database
    .prepare("SELECT * FROM secret_bundle_revisions WHERE bundle_id = ? AND revision = ?")
    .get(bundleId, revision) as Record<string, unknown> | undefined;
  return row ? rowToSecretBundleRevision(row) : null;
}

export function readRevisionMetadata(
  database: DatabaseSync,
  bundleId: string,
  revision: number,
): RevisionMetadataRow {
  const row = database
    .prepare(
      `SELECT sender_device_id, sender_key_fingerprint, aad_sha256, ciphertext_sha256,
              recipients_digest, manifest_transcript_hash
       FROM secret_bundle_revisions
       WHERE bundle_id = ? AND revision = ?`,
    )
    .get(bundleId, revision) as Record<string, unknown> | undefined;
  if (!row) throw new Error("secret bundle revision metadata is missing");
  return {
    senderDeviceId: String(row.sender_device_id),
    senderKeyFingerprint: String(row.sender_key_fingerprint),
    aadSha256: String(row.aad_sha256),
    ciphertextSha256: String(row.ciphertext_sha256),
    recipientsDigest: String(row.recipients_digest),
    manifestTranscriptHash: String(row.manifest_transcript_hash),
  };
}

export function getRecipientWrappedKey(
  database: DatabaseSync,
  bundleId: string,
  revision: number,
  recipientDeviceId: string,
): SecretBundleWrappedKeyRow | null {
  const row = database
    .prepare(
      `SELECT * FROM secret_bundle_wrapped_keys
       WHERE bundle_id = ? AND revision = ? AND recipient_device_id = ?`,
    )
    .get(bundleId, revision, recipientDeviceId) as Record<string, unknown> | undefined;
  return row ? rowToSecretBundleWrappedKey(row) : null;
}

export function listRevisionRecipientsMeta(
  database: DatabaseSync,
  bundleId: string,
  revision: number,
): Array<{
  recipientDeviceId: string;
  recipientKeyEpoch: number;
  wrapAlg: typeof SECRET_BUNDLE_WRAP_ALG;
}> {
  const rows = database
    .prepare(
      `SELECT recipient_device_id, recipient_key_epoch, wrap_alg
       FROM secret_bundle_wrapped_keys
       WHERE bundle_id = ? AND revision = ?
       ORDER BY recipient_device_id ASC`,
    )
    .all(bundleId, revision) as Record<string, unknown>[];
  return rows.map((row) => ({
    recipientDeviceId: String(row.recipient_device_id),
    recipientKeyEpoch: Number(row.recipient_key_epoch),
    wrapAlg: SECRET_BUNDLE_WRAP_ALG,
  }));
}

export function listSecretBundleRows(
  database: DatabaseSync,
  userId: string,
  limit: number,
  filter?: { scopeType?: PairingScopeType; scopeId?: string },
): SecretBundleRow[] {
  const clauses = ["user_id = ?"];
  const params: Array<string | number> = [userId];
  if (filter?.scopeType) {
    clauses.push("scope_type = ?");
    params.push(filter.scopeType);
  }
  if (filter?.scopeId) {
    clauses.push("scope_id = ?");
    params.push(filter.scopeId);
  }
  params.push(limit);
  const rows = database
    .prepare(
      `SELECT * FROM secret_bundles
       WHERE ${clauses.join(" AND ")}
       ORDER BY updated_at DESC, id ASC
       LIMIT ?`,
    )
    .all(...params) as Record<string, unknown>[];
  return rows.map(rowToSecretBundle);
}
