import type { DatabaseSync } from "node:sqlite";

import type { ProviderId } from "../contracts.js";
import { db, inImmediateTransaction, parseJsonSafe } from "./core.js";
import {
  PROFILE_SCHEMA_VERSION,
  type ProfileCanonicalContent,
  type ProfileReferenceFields,
  type ProfileSyncableFields,
  type ProfileUnknownField,
} from "../profileContract.js";

/**
 * ADR 0024 §1.3: Self-initializing persistence for ProfileV1 entities and
 * decoupled `profile_host_bindings`. Deleting a Host cascades only its binding
 * rows and never removes a Profile row.
 */

export interface ProfileRow {
  id: string;
  userId: string;
  schemaVersion: typeof PROFILE_SCHEMA_VERSION;
  providerId: ProviderId;
  displayName: string;
  revision: number;
  digest: string;
  syncable: ProfileSyncableFields;
  reference: ProfileReferenceFields;
  unknownFields: ProfileUnknownField[];
  createdAt: number;
  updatedAt: number;
}

export interface ProfileHostBindingRow {
  hostId: string;
  profileId: string;
  userId: string;
  boundRevision: number;
  boundAt: number;
  lastAppliedAt: number | null;
  lastApplyStatus: "applied" | "failed" | "skipped" | null;
  lastApplyDigest: string | null;
  lastApplyError: string | null;
}

export type UpdateProfileRowOutcome =
  | { outcome: "not_found" }
  | {
      outcome: "conflict";
      currentRevision: number;
      currentDigest: string;
      incomingDigest: string;
    }
  | { outcome: "unchanged"; row: ProfileRow; converged: boolean }
  | { outcome: "updated"; row: ProfileRow };

export function ensureProfilesSchema(database: DatabaseSync = db): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS profiles (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      schema_version TEXT NOT NULL DEFAULT 'profile-v1' CHECK (schema_version = 'profile-v1'),
      provider_id TEXT NOT NULL CHECK (provider_id IN ('codex', 'agy', 'claude-code')),
      display_name TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision >= 1),
      digest TEXT NOT NULL,
      syncable_json TEXT NOT NULL,
      reference_json TEXT NOT NULL,
      unknown_fields_json TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_profiles_user ON profiles(user_id, created_at);

    CREATE TABLE IF NOT EXISTS profile_host_bindings (
      host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
      profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      bound_revision INTEGER NOT NULL CHECK (bound_revision >= 1),
      bound_at INTEGER NOT NULL,
      PRIMARY KEY (host_id, profile_id)
    );
    CREATE INDEX IF NOT EXISTS idx_profile_host_bindings_profile
      ON profile_host_bindings(user_id, profile_id);
    CREATE INDEX IF NOT EXISTS idx_profile_host_bindings_host
      ON profile_host_bindings(user_id, host_id);
  `);
  const columns = database
    .prepare("PRAGMA table_info(profile_host_bindings)")
    .all() as Array<{ name: string }>;
  const names = new Set(columns.map((column) => column.name));
  if (!names.has("last_applied_at")) {
    database.exec("ALTER TABLE profile_host_bindings ADD COLUMN last_applied_at INTEGER");
  }
  if (!names.has("last_apply_status")) {
    database.exec("ALTER TABLE profile_host_bindings ADD COLUMN last_apply_status TEXT");
  }
  if (!names.has("last_apply_digest")) {
    database.exec("ALTER TABLE profile_host_bindings ADD COLUMN last_apply_digest TEXT");
  }
  if (!names.has("last_apply_error")) {
    database.exec("ALTER TABLE profile_host_bindings ADD COLUMN last_apply_error TEXT");
  }
}

function hydrateProfileRow(raw: Record<string, unknown>): ProfileRow {
  const syncable = parseJsonSafe<ProfileSyncableFields>(raw.syncable_json);
  const reference = parseJsonSafe<ProfileReferenceFields>(raw.reference_json);
  const unknownFields = parseJsonSafe<ProfileUnknownField[]>(raw.unknown_fields_json);
  return {
    id: String(raw.id),
    userId: String(raw.user_id),
    schemaVersion: PROFILE_SCHEMA_VERSION,
    providerId: String(raw.provider_id) as ProviderId,
    displayName: String(raw.display_name),
    revision: Number(raw.revision),
    digest: String(raw.digest),
    syncable: syncable && typeof syncable === "object" && !Array.isArray(syncable) ? syncable : {},
    reference:
      reference && typeof reference === "object" && !Array.isArray(reference) ? reference : {},
    unknownFields: Array.isArray(unknownFields) ? unknownFields : [],
    createdAt: Number(raw.created_at),
    updatedAt: Number(raw.updated_at),
  };
}

function hydrateBindingRow(raw: Record<string, unknown>): ProfileHostBindingRow {
  return {
    hostId: String(raw.host_id),
    profileId: String(raw.profile_id),
    userId: String(raw.user_id),
    boundRevision: Number(raw.bound_revision),
    boundAt: Number(raw.bound_at),
    lastAppliedAt:
      raw.last_applied_at === null || raw.last_applied_at === undefined
        ? null
        : Number(raw.last_applied_at),
    lastApplyStatus:
      raw.last_apply_status === "applied" ||
      raw.last_apply_status === "failed" ||
      raw.last_apply_status === "skipped"
        ? (raw.last_apply_status as ProfileHostBindingRow["lastApplyStatus"])
        : null,
    lastApplyDigest:
      typeof raw.last_apply_digest === "string" && raw.last_apply_digest
        ? raw.last_apply_digest
        : null,
    lastApplyError:
      typeof raw.last_apply_error === "string" && raw.last_apply_error
        ? raw.last_apply_error
        : null,
  };
}

export function profileExistsForUser(userId: string, profileId: string): boolean {
  ensureProfilesSchema(db);
  const row = db
    .prepare("SELECT 1 AS present FROM profiles WHERE id = ? AND user_id = ?")
    .get(profileId, userId) as { present: number } | undefined;
  return row !== undefined;
}

export function listProfileRows(userId: string): ProfileRow[] {
  ensureProfilesSchema(db);
  const rows = db
    .prepare(
      `SELECT * FROM profiles
       WHERE user_id = ?
       ORDER BY created_at ASC, id ASC`,
    )
    .all(userId) as Record<string, unknown>[];
  return rows.map(hydrateProfileRow);
}

export function getProfileRow(userId: string, profileId: string): ProfileRow | null {
  ensureProfilesSchema(db);
  const row = db
    .prepare("SELECT * FROM profiles WHERE id = ? AND user_id = ?")
    .get(profileId, userId) as Record<string, unknown> | undefined;
  return row ? hydrateProfileRow(row) : null;
}

export function insertProfileRow(input: {
  id: string;
  userId: string;
  content: ProfileCanonicalContent;
  digest: string;
  now: number;
}): ProfileRow {
  ensureProfilesSchema(db);
  return inImmediateTransaction(() => {
    db.prepare(
      `INSERT INTO profiles (
        id, user_id, schema_version, provider_id, display_name,
        revision, digest, syncable_json, reference_json, unknown_fields_json,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.id,
      input.userId,
      PROFILE_SCHEMA_VERSION,
      input.content.providerId,
      input.content.displayName,
      input.digest,
      JSON.stringify(input.content.syncable),
      JSON.stringify(input.content.reference),
      JSON.stringify(input.content.unknownFields),
      input.now,
      input.now,
    );
    const created = db
      .prepare("SELECT * FROM profiles WHERE id = ? AND user_id = ?")
      .get(input.id, input.userId) as Record<string, unknown> | undefined;
    if (!created) throw new Error("inserted profile could not be read back");
    return hydrateProfileRow(created);
  });
}

export function updateProfileRowTransactional(input: {
  userId: string;
  profileId: string;
  expectedRevision: number;
  expectedDigest?: string;
  content: ProfileCanonicalContent;
  incomingDigest: string;
  now: number;
}): UpdateProfileRowOutcome {
  ensureProfilesSchema(db);
  return inImmediateTransaction(() => {
    const raw = db
      .prepare("SELECT * FROM profiles WHERE id = ? AND user_id = ?")
      .get(input.profileId, input.userId) as Record<string, unknown> | undefined;
    if (!raw) return { outcome: "not_found" };

    const current = hydrateProfileRow(raw);

    if (input.expectedRevision === current.revision) {
      if (input.expectedDigest !== undefined && input.expectedDigest !== current.digest) {
        return {
          outcome: "conflict",
          currentRevision: current.revision,
          currentDigest: current.digest,
          incomingDigest: input.incomingDigest,
        };
      }
      if (input.incomingDigest === current.digest) {
        return { outcome: "unchanged", row: current, converged: false };
      }
      const nextRevision = current.revision + 1;
      const updated = db
        .prepare(
          `UPDATE profiles
           SET provider_id = ?, display_name = ?, revision = ?, digest = ?,
               syncable_json = ?, reference_json = ?, unknown_fields_json = ?,
               updated_at = ?
           WHERE id = ? AND user_id = ? AND revision = ?`,
        )
        .run(
          input.content.providerId,
          input.content.displayName,
          nextRevision,
          input.incomingDigest,
          JSON.stringify(input.content.syncable),
          JSON.stringify(input.content.reference),
          JSON.stringify(input.content.unknownFields),
          input.now,
          input.profileId,
          input.userId,
          current.revision,
        );
      if (Number(updated.changes) !== 1) {
        throw new Error("profile row changed during transactional revision update");
      }
      const reread = db
        .prepare("SELECT * FROM profiles WHERE id = ? AND user_id = ?")
        .get(input.profileId, input.userId) as Record<string, unknown> | undefined;
      if (!reread) throw new Error("updated profile could not be read back");
      return { outcome: "updated", row: hydrateProfileRow(reread) };
    }

    if (input.incomingDigest === current.digest) {
      return { outcome: "unchanged", row: current, converged: true };
    }

    return {
      outcome: "conflict",
      currentRevision: current.revision,
      currentDigest: current.digest,
      incomingDigest: input.incomingDigest,
    };
  });
}

export function deleteProfileRow(userId: string, profileId: string): boolean {
  ensureProfilesSchema(db);
  return inImmediateTransaction(() => {
    const result = db
      .prepare("DELETE FROM profiles WHERE id = ? AND user_id = ?")
      .run(profileId, userId);
    return Number(result.changes) > 0;
  });
}

export function listBindingsForProfile(
  userId: string,
  profileId: string,
): ProfileHostBindingRow[] {
  ensureProfilesSchema(db);
  const rows = db
    .prepare(
      `SELECT * FROM profile_host_bindings
       WHERE user_id = ? AND profile_id = ?
       ORDER BY bound_at ASC, host_id ASC`,
    )
    .all(userId, profileId) as Record<string, unknown>[];
  return rows.map(hydrateBindingRow);
}

export function listBindingsForUser(userId: string): ProfileHostBindingRow[] {
  ensureProfilesSchema(db);
  const rows = db
    .prepare(
      `SELECT * FROM profile_host_bindings
       WHERE user_id = ?
       ORDER BY bound_at ASC, host_id ASC`,
    )
    .all(userId) as Record<string, unknown>[];
  return rows.map(hydrateBindingRow);
}

export type UpsertBindingOutcome =
  | { outcome: "profile_not_found" }
  | { outcome: "host_not_found" }
  | { outcome: "bound"; binding: ProfileHostBindingRow; profile: ProfileRow };

export function upsertProfileHostBindingTransactional(input: {
  userId: string;
  profileId: string;
  hostId: string;
  now: number;
}): UpsertBindingOutcome {
  ensureProfilesSchema(db);
  return inImmediateTransaction(() => {
    const profileRaw = db
      .prepare("SELECT * FROM profiles WHERE id = ? AND user_id = ?")
      .get(input.profileId, input.userId) as Record<string, unknown> | undefined;
    if (!profileRaw) return { outcome: "profile_not_found" };
    const profile = hydrateProfileRow(profileRaw);

    const hostExists = db
      .prepare("SELECT id FROM hosts WHERE id = ? AND user_id = ?")
      .get(input.hostId, input.userId) as { id: string } | undefined;
    if (!hostExists) return { outcome: "host_not_found" };

    db.prepare(
      `INSERT INTO profile_host_bindings (host_id, profile_id, user_id, bound_revision, bound_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(host_id, profile_id) DO UPDATE SET
         bound_revision = excluded.bound_revision,
         bound_at = excluded.bound_at
       WHERE profile_host_bindings.user_id = excluded.user_id`,
    ).run(input.hostId, input.profileId, input.userId, profile.revision, input.now);

    const bindingRaw = db
      .prepare(
        `SELECT * FROM profile_host_bindings
         WHERE user_id = ? AND profile_id = ? AND host_id = ?`,
      )
      .get(input.userId, input.profileId, input.hostId) as Record<string, unknown> | undefined;
    if (!bindingRaw) throw new Error("upserted profile host binding could not be read back");
    return {
      outcome: "bound",
      binding: hydrateBindingRow(bindingRaw),
      profile,
    };
  });
}

export type RecordProfileApplyOutcome =
  | { outcome: "profile_not_found" }
  | { outcome: "host_not_found" }
  | { outcome: "recorded"; binding: ProfileHostBindingRow };

/**
 * Records the latest explicit Runtime Profile application for one Host. The
 * applied digest is the Profile digest, never a native config file digest.
 */
export function recordProfileApplyTransactional(input: {
  userId: string;
  profileId: string;
  hostId: string;
  revision: number;
  digest: string;
  status: "applied" | "failed" | "skipped";
  error?: string | null;
  now: number;
}): RecordProfileApplyOutcome {
  ensureProfilesSchema(db);
  return inImmediateTransaction(() => {
    const profileRaw = db
      .prepare("SELECT * FROM profiles WHERE id = ? AND user_id = ?")
      .get(input.profileId, input.userId) as Record<string, unknown> | undefined;
    if (!profileRaw) return { outcome: "profile_not_found" };
    const hostExists = db
      .prepare("SELECT id FROM hosts WHERE id = ? AND user_id = ?")
      .get(input.hostId, input.userId) as { id: string } | undefined;
    if (!hostExists) return { outcome: "host_not_found" };

    db.prepare(
      `INSERT INTO profile_host_bindings (
        host_id, profile_id, user_id, bound_revision, bound_at,
        last_applied_at, last_apply_status, last_apply_digest, last_apply_error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(host_id, profile_id) DO UPDATE SET
        bound_revision = excluded.bound_revision,
        bound_at = profile_host_bindings.bound_at,
        last_applied_at = excluded.last_applied_at,
        last_apply_status = excluded.last_apply_status,
        last_apply_digest = excluded.last_apply_digest,
        last_apply_error = excluded.last_apply_error
      WHERE profile_host_bindings.user_id = excluded.user_id`,
    ).run(
      input.hostId,
      input.profileId,
      input.userId,
      input.revision,
      input.now,
      input.now,
      input.status,
      input.digest,
      input.error?.slice(0, 500) ?? null,
    );

    const bindingRaw = db
      .prepare(
        `SELECT * FROM profile_host_bindings
         WHERE user_id = ? AND profile_id = ? AND host_id = ?`,
      )
      .get(input.userId, input.profileId, input.hostId) as Record<string, unknown> | undefined;
    if (!bindingRaw) throw new Error("recorded profile apply binding could not be read back");
    return { outcome: "recorded", binding: hydrateBindingRow(bindingRaw) };
  });
}

export type DeleteBindingOutcome =
  | { outcome: "profile_not_found" }
  | { outcome: "binding_not_found" }
  | { outcome: "unbound"; profile: ProfileRow };

export function deleteProfileHostBindingTransactional(input: {
  userId: string;
  profileId: string;
  hostId: string;
}): DeleteBindingOutcome {
  ensureProfilesSchema(db);
  return inImmediateTransaction(() => {
    const profileRaw = db
      .prepare("SELECT * FROM profiles WHERE id = ? AND user_id = ?")
      .get(input.profileId, input.userId) as Record<string, unknown> | undefined;
    if (!profileRaw) return { outcome: "profile_not_found" };

    const result = db
      .prepare(
        `DELETE FROM profile_host_bindings
         WHERE user_id = ? AND profile_id = ? AND host_id = ?`,
      )
      .run(input.userId, input.profileId, input.hostId);
    if (Number(result.changes) === 0) return { outcome: "binding_not_found" };

    return { outcome: "unbound", profile: hydrateProfileRow(profileRaw) };
  });
}
