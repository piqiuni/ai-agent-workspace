import type { DatabaseSync } from "node:sqlite";
import { db as coreDb } from "../db/core.js";
import { syncRecapToMirror, validateMirrorRoot } from "./mirror.js";
import type {
  MirrorPeriodKind,
  MirrorRootValidationResult,
  MirrorSyncResult,
  RecapMirrorConfig,
} from "./mirrorTypes.js";
import type { RecapDocumentRecord, RecapPeriodKind } from "./store.js";
import { RecapDomainError } from "./types.js";

export function ensureRecapMirrorSchema(database: DatabaseSync = coreDb): void {
  database.exec(`
CREATE TABLE IF NOT EXISTS recap_mirror_settings (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  root_dir TEXT,
  updated_at INTEGER NOT NULL
);
`);
}

export function getRecapMirrorConfig(
  userId: string,
  database: DatabaseSync = coreDb,
): RecapMirrorConfig {
  ensureRecapMirrorSchema(database);
  const row = database
    .prepare("SELECT enabled, root_dir, updated_at FROM recap_mirror_settings WHERE user_id = ?")
    .get(userId) as { enabled?: number; root_dir?: string | null; updated_at?: number } | undefined;
  if (!row) return { enabled: false, rootDir: null, updatedAt: null };
  return {
    enabled: Number(row.enabled) === 1,
    rootDir: row.root_dir ?? null,
    updatedAt: row.updated_at ?? null,
  };
}

export function saveRecapMirrorConfig(
  userId: string,
  raw: unknown,
  database: DatabaseSync = coreDb,
  now = Date.now(),
): { config: RecapMirrorConfig; validation: MirrorRootValidationResult | null } {
  ensureRecapMirrorSchema(database);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new RecapDomainError("validation_failed", "mirror config must be an object", 400);
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.enabled !== "boolean") {
    throw new RecapDomainError("validation_failed", "enabled must be a boolean", 400);
  }
  const rawRoot = obj.rootDir === undefined || obj.rootDir === null || obj.rootDir === "" ? null : obj.rootDir;
  if (rawRoot !== null && typeof rawRoot !== "string") {
    throw new RecapDomainError("validation_failed", "rootDir must be a string or null", 400);
  }
  const trimmedRoot = rawRoot ? rawRoot.trim() : null;
  let validation: MirrorRootValidationResult | null = null;
  let persistedRoot: string | null = trimmedRoot;

  if (obj.enabled && !trimmedRoot) {
    throw new RecapDomainError("invalid_mirror_root", "Mirror root directory is required when enabled", 400);
  }
  if (trimmedRoot) {
    validation = validateMirrorRoot(trimmedRoot);
    if (!validation.valid) {
      throw new RecapDomainError(validation.code, validation.error, 400);
    }
    persistedRoot = validation.rootDir;
  }

  database
    .prepare(
      `INSERT INTO recap_mirror_settings (user_id, enabled, root_dir, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         enabled = excluded.enabled,
         root_dir = excluded.root_dir,
         updated_at = excluded.updated_at`,
    )
    .run(userId, obj.enabled ? 1 : 0, persistedRoot, now);

  return {
    config: { enabled: obj.enabled, rootDir: persistedRoot, updatedAt: now },
    validation,
  };
}

export function isMirrorablePeriodKind(kind: RecapPeriodKind): kind is MirrorPeriodKind {
  return kind === "daily" || kind === "weekly" || kind === "monthly" || kind === "yearly";
}

/** Non-fatal auto-mirror hook called after a Recap document is saved or generated. */
export function tryAutoMirrorDocument(
  userId: string,
  doc: RecapDocumentRecord,
  database: DatabaseSync = coreDb,
): MirrorSyncResult | null {
  try {
    const config = getRecapMirrorConfig(userId, database);
    if (!config.enabled || !config.rootDir || !isMirrorablePeriodKind(doc.periodKind)) return null;
    return syncRecapToMirror(config.rootDir, {
      periodKind: doc.periodKind,
      periodKey: doc.periodKey,
      fullMarkdown: doc.fullMarkdown,
      generatedMarkdown: doc.generatedMarkdown,
      notesMarkdown: doc.notesMarkdown,
    });
  } catch (error) {
    return {
      status: "error",
      code: error instanceof RecapDomainError ? error.code : "mirror_write_failed",
      periodKind: isMirrorablePeriodKind(doc.periodKind) ? doc.periodKind : "daily",
      periodKey: doc.periodKey,
      error: error instanceof Error ? error.message : "Auto-mirror failed",
    };
  }
}
