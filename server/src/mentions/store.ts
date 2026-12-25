import type { DatabaseSync } from "node:sqlite";
import { db as coreDb } from "../db/core.js";
import type { MentionCitation } from "../mentions.js";

export const MAX_MENTION_SNAPSHOTS_PER_USER = 200;
export const DEFAULT_MENTION_SNAPSHOT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface MentionSnapshotStoreOptions {
  ttlMs?: number;
  maxPerUser?: number;
  now?: () => number;
}

export interface MentionSnapshotStore {
  remember(userId: string, citation: MentionCitation): void;
  getOwned(userId: string, snapshotId: string): MentionCitation | null;
  listOwned(userId: string): MentionCitation[];
  getFrozenByIdentity(userId: string, identityKey: string): MentionCitation | null;
  pruneExpired(): number;
}

const initializedDatabases = new WeakSet<DatabaseSync>();

export function ensureMentionSnapshotSchema(database: DatabaseSync): void {
  if (initializedDatabases.has(database)) return;
  database.exec(`
CREATE TABLE IF NOT EXISTS mention_citation_snapshots (
  snapshot_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  identity_key TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  native_id TEXT NOT NULL,
  citation_json TEXT NOT NULL,
  captured_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mention_snapshots_user_captured
  ON mention_citation_snapshots(user_id, captured_at DESC);
CREATE INDEX IF NOT EXISTS idx_mention_snapshots_user_identity
  ON mention_citation_snapshots(user_id, identity_key, captured_at DESC);
CREATE INDEX IF NOT EXISTS idx_mention_snapshots_expires
  ON mention_citation_snapshots(expires_at);
`);
  initializedDatabases.add(database);
}

function parseCitationRow(raw: unknown): MentionCitation | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<MentionCitation>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.snapshotId !== "string" ||
      typeof parsed.identityKey !== "string" ||
      typeof parsed.text !== "string" ||
      !parsed.source ||
      !parsed.summary ||
      !Array.isArray(parsed.items)
    ) {
      return null;
    }
    return parsed as MentionCitation;
  } catch {
    return null;
  }
}

function normalizeId(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Create a SQLite-backed, user-scoped mention citation snapshot store with
 * bounded per-user retention and TTL expiry.
 */
export function createMentionSnapshotStore(
  database: DatabaseSync = coreDb,
  options: MentionSnapshotStoreOptions = {},
): MentionSnapshotStore {
  const ttlMs = Math.max(1, Math.trunc(options.ttlMs ?? DEFAULT_MENTION_SNAPSHOT_TTL_MS));
  const maxPerUser = Math.max(1, Math.trunc(options.maxPerUser ?? MAX_MENTION_SNAPSHOTS_PER_USER));
  const now = options.now ?? (() => Date.now());

  const ensureReady = () => ensureMentionSnapshotSchema(database);

  const pruneUserCap = (userId: string) => {
    database
      .prepare(
        `DELETE FROM mention_citation_snapshots
         WHERE user_id = ?
           AND snapshot_id NOT IN (
             SELECT snapshot_id
             FROM mention_citation_snapshots
             WHERE user_id = ?
             ORDER BY captured_at DESC, updated_at DESC, rowid DESC
             LIMIT ?
           )`,
      )
      .run(userId, userId, maxPerUser);
  };

  const pruneExpired = (): number => {
    ensureReady();
    const result = database
      .prepare("DELETE FROM mention_citation_snapshots WHERE expires_at <= ?")
      .run(now());
    return Number(result.changes ?? 0);
  };

  return {
    remember(userId: string, citation: MentionCitation): void {
      const owner = normalizeId(userId);
      const snapshotId = normalizeId(citation.snapshotId);
      if (!owner || !snapshotId) return;
      ensureReady();
      const ts = now();
      const capturedAt =
        typeof citation.capturedAt === "number" && Number.isFinite(citation.capturedAt)
          ? Math.trunc(citation.capturedAt)
          : ts;
      const expiresAt = capturedAt + ttlMs;
      const serialized = JSON.stringify(citation);

      // Never overwrite a snapshot row belonging to a different user.
      const existingOwner = database
        .prepare("SELECT user_id FROM mention_citation_snapshots WHERE snapshot_id = ? LIMIT 1")
        .get(snapshotId) as { user_id?: unknown } | undefined;
      if (existingOwner && String(existingOwner.user_id) !== owner) {
        return;
      }

      database
        .prepare(
          `INSERT INTO mention_citation_snapshots (
            snapshot_id, user_id, identity_key, provider_id, host_id, native_id,
            citation_json, captured_at, expires_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(snapshot_id) DO UPDATE SET
            identity_key = excluded.identity_key,
            provider_id = excluded.provider_id,
            host_id = excluded.host_id,
            native_id = excluded.native_id,
            citation_json = excluded.citation_json,
            captured_at = excluded.captured_at,
            expires_at = excluded.expires_at,
            updated_at = excluded.updated_at
          WHERE mention_citation_snapshots.user_id = excluded.user_id`,
        )
        .run(
          snapshotId,
          owner,
          citation.identityKey,
          citation.source.providerId,
          citation.source.hostId,
          citation.source.nativeId,
          serialized,
          capturedAt,
          expiresAt,
          ts,
        );

      database
        .prepare("DELETE FROM mention_citation_snapshots WHERE expires_at <= ?")
        .run(ts);
      pruneUserCap(owner);
    },

    getOwned(userId: string, snapshotId: string): MentionCitation | null {
      const owner = normalizeId(userId);
      const id = normalizeId(snapshotId);
      if (!owner || !id) return null;
      ensureReady();
      const row = database
        .prepare(
          `SELECT citation_json, expires_at
           FROM mention_citation_snapshots
           WHERE snapshot_id = ? AND user_id = ?
           LIMIT 1`,
        )
        .get(id, owner) as { citation_json?: unknown; expires_at?: unknown } | undefined;
      if (!row) return null;
      if (Number(row.expires_at ?? 0) <= now()) {
        database
          .prepare("DELETE FROM mention_citation_snapshots WHERE snapshot_id = ? AND user_id = ?")
          .run(id, owner);
        return null;
      }
      return parseCitationRow(row.citation_json);
    },

    listOwned(userId: string): MentionCitation[] {
      const owner = normalizeId(userId);
      if (!owner) return [];
      ensureReady();
      const ts = now();
      const rows = database
        .prepare(
          `SELECT citation_json
           FROM mention_citation_snapshots
           WHERE user_id = ? AND expires_at > ?
           ORDER BY captured_at DESC, updated_at DESC, rowid DESC
           LIMIT ?`,
        )
        .all(owner, ts, maxPerUser) as Array<{ citation_json?: unknown }>;
      const result: MentionCitation[] = [];
      for (const row of rows) {
        const parsed = parseCitationRow(row.citation_json);
        if (parsed) result.push(parsed);
      }
      return result;
    },

    getFrozenByIdentity(userId: string, identityKey: string): MentionCitation | null {
      const owner = normalizeId(userId);
      const key = normalizeId(identityKey);
      if (!owner || !key) return null;
      ensureReady();
      const ts = now();
      const row = database
        .prepare(
          `SELECT citation_json
           FROM mention_citation_snapshots
           WHERE user_id = ? AND identity_key = ? AND expires_at > ?
           ORDER BY captured_at DESC, updated_at DESC, rowid DESC
           LIMIT 1`,
        )
        .get(owner, key, ts) as { citation_json?: unknown } | undefined;
      if (!row) return null;
      const parsed = parseCitationRow(row.citation_json);
      if (!parsed) return null;
      return {
        ...parsed,
        snapshotState: "frozen",
        frozenAt: ts,
      };
    },

    pruneExpired,
  };
}

let defaultStore: MentionSnapshotStore | null = null;

/** Default process-wide SQLite mention snapshot store backed by core hub.db. */
export function defaultMentionSnapshotStore(): MentionSnapshotStore {
  if (!defaultStore) {
    defaultStore = createMentionSnapshotStore(coreDb);
  }
  return defaultStore;
}

/**
 * Reset the cached store wrapper (tests can reopen hub.db via
 * `createMentionSnapshotStore(new DatabaseSync(dbPath))` to verify persistence).
 */
export function resetDefaultMentionSnapshotStoreForTest(): void {
  defaultStore = null;
}
