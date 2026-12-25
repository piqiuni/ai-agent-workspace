import type { DatabaseSync } from "node:sqlite";
import { db as coreDb } from "../db/core.js";
import { inferSessionProvider, stripProviderPrefix } from "./transcriptReader.js";
import type { UnifiedSessionProvider } from "./transcriptReaderTypes.js";

export { backfillLegacyProvenance } from "./provenanceBackfill.js";

export type SessionOrigin = "sovrel" | "external" | "recap_self";

export type SessionSourceKind =
  | "cli"
  | "direct-model"
  | "delegation"
  | "schedule"
  | "side_chat"
  | "recap_self"
  | "external";

export const DIRECT_MODEL_HOST_ID = "direct-model";

export interface SessionProvenanceRecord {
  userId: string;
  identityKey: string;
  provider: string;
  hostId: string;
  nativeId: string;
  origin: SessionOrigin;
  sourceKind: SessionSourceKind;
  firstSeenAt: number;
  lastSovrelTouchAt: number | null;
  metadata: Record<string, unknown>;
}

export interface RecordProvenanceInput {
  userId: string;
  provider: string;
  hostId: string;
  nativeId: string;
  origin?: SessionOrigin;
  sourceKind?: SessionSourceKind;
  at?: number | null;
  metadata?: Record<string, unknown>;
}

export interface BackfillProvenanceSummary {
  scanned: number;
  inserted: number;
  updated: number;
  sources: Record<string, number>;
}

const VALID_ORIGINS = new Set<SessionOrigin>(["sovrel", "external", "recap_self"]);
const VALID_SOURCE_KINDS = new Set<SessionSourceKind>([
  "cli",
  "direct-model",
  "delegation",
  "schedule",
  "side_chat",
  "recap_self",
  "external",
]);

const KNOWN_PROVIDERS = new Set<string>(["codex", "claude-code", "agy", "paseo", "direct-model"]);
const MAX_METADATA_BYTES = 4096;

export function ensureProvenanceSchema(database: DatabaseSync = coreDb): void {
  database.exec(`
CREATE TABLE IF NOT EXISTS session_provenance (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  identity_key TEXT NOT NULL,
  provider TEXT NOT NULL,
  host_id TEXT NOT NULL,
  native_id TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('sovrel', 'external', 'recap_self')),
  source_kind TEXT NOT NULL CHECK (
    source_kind IN ('cli', 'direct-model', 'delegation', 'schedule', 'side_chat', 'recap_self', 'external')
  ),
  first_seen_at INTEGER NOT NULL,
  last_sovrel_touch_at INTEGER,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (user_id, identity_key)
);
CREATE INDEX IF NOT EXISTS idx_session_provenance_user_origin
  ON session_provenance(user_id, origin, last_sovrel_touch_at DESC);
CREATE INDEX IF NOT EXISTS idx_session_provenance_user_lookup
  ON session_provenance(user_id, host_id, provider, native_id);
`);
}

export function inferSessionProviderForProvenance(sessionId: string): string {
  return inferSessionProvider(sessionId);
}

export function normalizeProvenanceProvider(provider: string, sessionIdHint?: string): string {
  const clean = provider.trim().toLowerCase();
  if (KNOWN_PROVIDERS.has(clean)) return clean;
  if (clean === "claude") return "claude-code";
  if (sessionIdHint) return inferSessionProvider(sessionIdHint);
  return clean || "codex";
}

function normalizeNativeId(provider: string, nativeId: string): string {
  const trimmed = nativeId.trim();
  if (KNOWN_PROVIDERS.has(provider)) {
    return stripProviderPrefix(trimmed, provider as UnifiedSessionProvider);
  }
  return trimmed;
}

export function buildSessionIdentityKey(provider: string, hostId: string, nativeId: string): string {
  const normProvider = normalizeProvenanceProvider(provider, nativeId);
  const normHost = normProvider === "direct-model" ? (hostId.trim() || DIRECT_MODEL_HOST_ID) : hostId.trim();
  const normNative = normalizeNativeId(normProvider, nativeId);
  return `${normProvider}:${encodeURIComponent(normHost)}:${encodeURIComponent(normNative)}`;
}

function safeMetadata(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const entries: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!k || k.length > 64) continue;
    if (typeof v === "string") entries[k] = v.slice(0, 256);
    else if (typeof v === "number" && Number.isFinite(v)) entries[k] = v;
    else if (typeof v === "boolean" || v === null) entries[k] = v;
  }
  return JSON.stringify(entries).length <= MAX_METADATA_BYTES ? entries : {};
}

function parseMetadataJson(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || !raw) return {};
  try {
    return safeMetadata(JSON.parse(raw));
  } catch {
    return {};
  }
}

function rowToRecord(row: Record<string, unknown>): SessionProvenanceRecord {
  const originRaw = String(row.origin ?? "external");
  const kindRaw = String(row.source_kind ?? "external");
  return {
    userId: String(row.user_id),
    identityKey: String(row.identity_key),
    provider: String(row.provider),
    hostId: String(row.host_id),
    nativeId: String(row.native_id),
    origin: VALID_ORIGINS.has(originRaw as SessionOrigin) ? (originRaw as SessionOrigin) : "external",
    sourceKind: VALID_SOURCE_KINDS.has(kindRaw as SessionSourceKind)
      ? (kindRaw as SessionSourceKind)
      : "external",
    firstSeenAt: Number(row.first_seen_at ?? 0),
    lastSovrelTouchAt: row.last_sovrel_touch_at == null ? null : Number(row.last_sovrel_touch_at),
    metadata: parseMetadataJson(row.metadata_json),
  };
}

function resolveOriginPrecedence(
  existing: SessionProvenanceRecord | null,
  nextOrigin: SessionOrigin,
  nextKind: SessionSourceKind,
): { origin: SessionOrigin; sourceKind: SessionSourceKind } {
  // recap_self is sticky so recap generation can never fold itself back into future windows.
  if (existing?.origin === "recap_self" || nextOrigin === "recap_self" || nextKind === "recap_self") {
    return { origin: "recap_self", sourceKind: "recap_self" };
  }
  // side_chat stays classified as side_chat even after subsequent generic CLI touches.
  if (existing?.sourceKind === "side_chat" || nextKind === "side_chat") {
    return { origin: "sovrel", sourceKind: "side_chat" };
  }
  if (existing?.origin === "sovrel" && nextOrigin === "external") {
    return { origin: existing.origin, sourceKind: existing.sourceKind };
  }
  if (existing?.origin === "sovrel" && existing.sourceKind !== "cli" && nextKind === "cli") {
    return { origin: "sovrel", sourceKind: existing.sourceKind };
  }
  return { origin: nextOrigin, sourceKind: nextKind };
}

export function upsertProvenance(
  input: RecordProvenanceInput,
  database: DatabaseSync,
): { record: SessionProvenanceRecord; inserted: boolean; updated: boolean } {
  ensureProvenanceSchema(database);
  const provider = normalizeProvenanceProvider(input.provider, input.nativeId);
  const hostId = provider === "direct-model" ? (input.hostId.trim() || DIRECT_MODEL_HOST_ID) : input.hostId.trim();
  const nativeId = normalizeNativeId(provider, input.nativeId);
  if (!input.userId || !hostId || !nativeId) {
    throw new Error("Session provenance requires userId, hostId, and nativeId");
  }
  const identityKey = buildSessionIdentityKey(provider, hostId, nativeId);
  const hasExplicitAt = typeof input.at === "number" && Number.isFinite(input.at) && input.at > 0;
  const at = hasExplicitAt ? Math.round(input.at!) : Date.now();
  const requestedOrigin: SessionOrigin =
    input.origin && VALID_ORIGINS.has(input.origin) ? input.origin : "sovrel";
  const requestedKind: SessionSourceKind =
    input.sourceKind && VALID_SOURCE_KINDS.has(input.sourceKind)
      ? input.sourceKind
      : requestedOrigin === "recap_self"
        ? "recap_self"
        : requestedOrigin === "external"
          ? "external"
          : provider === "direct-model"
            ? "direct-model"
            : "cli";

  const existingRow = database
    .prepare("SELECT * FROM session_provenance WHERE user_id = ? AND identity_key = ?")
    .get(input.userId, identityKey) as Record<string, unknown> | undefined;
  const existing = existingRow ? rowToRecord(existingRow) : null;
  const merged = resolveOriginPrecedence(existing, requestedOrigin, requestedKind);
  const mergedMeta = safeMetadata({ ...(existing?.metadata ?? {}), ...safeMetadata(input.metadata) });
  const touchAt =
    merged.origin === "external"
      ? (existing?.lastSovrelTouchAt ?? null)
      : existing?.lastSovrelTouchAt != null
        ? hasExplicitAt
          ? Math.max(existing.lastSovrelTouchAt, at)
          : existing.lastSovrelTouchAt
        : at;

  if (!existing) {
    database
      .prepare(
        `INSERT INTO session_provenance (
           user_id, identity_key, provider, host_id, native_id,
           origin, source_kind, first_seen_at, last_sovrel_touch_at, metadata_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.userId, identityKey, provider, hostId, nativeId,
        merged.origin, merged.sourceKind, at, touchAt, JSON.stringify(mergedMeta),
      );
    return {
      record: {
        userId: input.userId, identityKey, provider, hostId, nativeId,
        origin: merged.origin, sourceKind: merged.sourceKind,
        firstSeenAt: at, lastSovrelTouchAt: touchAt, metadata: mergedMeta,
      },
      inserted: true,
      updated: false,
    };
  }

  const firstSeenAt = Math.min(existing.firstSeenAt, at);
  const nextMetaJson = JSON.stringify(mergedMeta);
  const changed =
    merged.origin !== existing.origin ||
    merged.sourceKind !== existing.sourceKind ||
    firstSeenAt !== existing.firstSeenAt ||
    touchAt !== existing.lastSovrelTouchAt ||
    nextMetaJson !== JSON.stringify(existing.metadata);

  if (changed) {
    database
      .prepare(
        `UPDATE session_provenance
         SET origin = ?, source_kind = ?, first_seen_at = ?, last_sovrel_touch_at = ?, metadata_json = ?
         WHERE user_id = ? AND identity_key = ?`,
      )
      .run(merged.origin, merged.sourceKind, firstSeenAt, touchAt, nextMetaJson, input.userId, identityKey);
  }
  return {
    record: {
      userId: input.userId, identityKey, provider: existing.provider, hostId: existing.hostId,
      nativeId: existing.nativeId, origin: merged.origin, sourceKind: merged.sourceKind,
      firstSeenAt, lastSovrelTouchAt: touchAt, metadata: mergedMeta,
    },
    inserted: false,
    updated: changed,
  };
}

export function recordSovrelSessionTouch(
  input: Omit<RecordProvenanceInput, "origin"> & { origin?: SessionOrigin },
  database: DatabaseSync = coreDb,
): SessionProvenanceRecord {
  const origin = input.origin === "recap_self" ? "recap_self" : input.origin === "external" ? "external" : "sovrel";
  return upsertProvenance({ ...input, origin }, database).record;
}

export function markRecapSelfSession(
  input: { userId: string; provider: string; hostId: string; nativeId: string; at?: number; metadata?: Record<string, unknown> },
  database: DatabaseSync = coreDb,
): SessionProvenanceRecord {
  return upsertProvenance({ ...input, origin: "recap_self", sourceKind: "recap_self" }, database).record;
}

export function getSessionProvenance(
  userId: string,
  lookup: { identityKey: string } | { provider: string; hostId: string; nativeId: string },
  database: DatabaseSync = coreDb,
): SessionProvenanceRecord | null {
  ensureProvenanceSchema(database);
  const identityKey =
    "identityKey" in lookup
      ? lookup.identityKey
      : buildSessionIdentityKey(lookup.provider, lookup.hostId, lookup.nativeId);
  const row = database
    .prepare("SELECT * FROM session_provenance WHERE user_id = ? AND identity_key = ?")
    .get(userId, identityKey) as Record<string, unknown> | undefined;
  return row ? rowToRecord(row) : null;
}

export function listSessionProvenance(
  userId: string,
  filters: { origin?: SessionOrigin; sourceKind?: SessionSourceKind; provider?: string; hostId?: string; limit?: number } = {},
  database: DatabaseSync = coreDb,
): SessionProvenanceRecord[] {
  ensureProvenanceSchema(database);
  const clauses = ["user_id = ?"];
  const params: Array<string | number> = [userId];
  if (filters.origin && VALID_ORIGINS.has(filters.origin)) {
    clauses.push("origin = ?");
    params.push(filters.origin);
  }
  if (filters.sourceKind && VALID_SOURCE_KINDS.has(filters.sourceKind)) {
    clauses.push("source_kind = ?");
    params.push(filters.sourceKind);
  }
  if (filters.provider) {
    clauses.push("provider = ?");
    params.push(normalizeProvenanceProvider(filters.provider));
  }
  if (filters.hostId) {
    clauses.push("host_id = ?");
    params.push(filters.hostId);
  }
  params.push(Math.min(Math.max(Math.trunc(filters.limit ?? 200), 1), 5000));
  const rows = database
    .prepare(
      `SELECT * FROM session_provenance
       WHERE ${clauses.join(" AND ")}
       ORDER BY COALESCE(last_sovrel_touch_at, first_seen_at) DESC, identity_key ASC
       LIMIT ?`,
    )
    .all(...params) as Array<Record<string, unknown>>;
  return rows.map(rowToRecord);
}

export interface ClassifyOriginInput {
  provider: string;
  hostId: string;
  nativeId: string;
  preloaded?: ReadonlyMap<string, SessionProvenanceRecord>;
  metadata?: Record<string, unknown>;
}

export function classifySessionOrigin(
  userId: string,
  input: ClassifyOriginInput,
  database: DatabaseSync = coreDb,
): { origin: SessionOrigin; sourceKind: SessionSourceKind; record: SessionProvenanceRecord | null } {
  const provider = normalizeProvenanceProvider(input.provider, input.nativeId);
  const hostId = provider === "direct-model" ? (input.hostId.trim() || DIRECT_MODEL_HOST_ID) : input.hostId.trim();
  const identityKey = buildSessionIdentityKey(provider, hostId, input.nativeId);
  let record = input.preloaded
    ? (input.preloaded.get(identityKey) ?? null)
    : getSessionProvenance(userId, { identityKey }, database);
  if (!record && provider === "direct-model") {
    const normNative = normalizeNativeId(provider, input.nativeId);
    if (input.preloaded) {
      for (const candidate of input.preloaded.values()) {
        if (candidate.provider === "direct-model" && candidate.nativeId === normNative) {
          record = candidate;
          break;
        }
      }
    } else {
      ensureProvenanceSchema(database);
      const row = database
        .prepare(
          `SELECT * FROM session_provenance
           WHERE user_id = ? AND provider = 'direct-model' AND native_id = ?
           ORDER BY CASE origin WHEN 'recap_self' THEN 0 ELSE 1 END, COALESCE(last_sovrel_touch_at, first_seen_at) DESC
           LIMIT 1`,
        )
        .get(userId, normNative) as Record<string, unknown> | undefined;
      if (row) record = rowToRecord(row);
    }
  }
  if (record) return { origin: record.origin, sourceKind: record.sourceKind, record };
  if (input.metadata?.recapSelf === true) return { origin: "recap_self", sourceKind: "recap_self", record: null };
  if (provider === "direct-model") return { origin: "sovrel", sourceKind: "direct-model", record: null };
  return { origin: "external", sourceKind: "external", record: null };
}
