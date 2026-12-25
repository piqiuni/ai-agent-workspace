import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { HostConfig, HostRow } from "../db.js";
import type { RecapCollectorDeps } from "../recap/collector.js";
import { stripRecapMarkers } from "../recap/markdown.js";
import {
  DEFAULT_RECAP_SETTINGS,
  getRecapSettings,
  type RecapDocumentRecord,
  type RecapMicroSummary,
  type RecapPeriodKind,
  type RecapSettings,
} from "../recap/store.js";
import { validateCutoverHour, validateDateKey, validateTimeZone } from "../recap/timeWindow.js";
import { DEFAULT_RECAP_SCOPE, RecapDomainError } from "../recap/types.js";
import { redactSensitiveText } from "../sessions/redaction.js";
import type { UnifiedTranscriptReader } from "../sessions/transcriptReaderTypes.js";
import { MentionRequestError, type MentionCitation, type MentionTextItem } from "../mentions.js";
import type { MentionSnapshotStore } from "./store.js";

export type AggregateMentionKind = "host" | "date" | "recap";
export type AggregatePeriodKind = RecapPeriodKind | "yearly";

export const MAX_AGGREGATE_CHARS = 12_000;
export const MAX_HOST_SESSIONS = 12;
export const MAX_HOST_SNIPPET_READS = 4;
export const MAX_HOST_SNIPPET_CHARS = 480;
export const MAX_DATE_SESSIONS = 12;
export const MAX_DATE_MEETINGS = 6;
export const RECENT_DATE_CANDIDATES = 7;
export const DEFAULT_CANDIDATE_LIMIT = 40;
export const MAX_CANDIDATE_LIMIT = 80;

const CONTEXT_TAG_RE = /<\/?conversation-context\b[^>]*>/gi;
const WEEKLY_KEY_RE = /^(\d{4})-[Ww](0[1-9]|[1-4]\d|5[0-3])$/;
const MONTHLY_KEY_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
export const YEARLY_KEY_RE = /^\d{4}$/;
const SAFE_PERIOD_KEY_RE = /^[A-Za-z0-9._-]+$/;
const VALID_RECAP_KINDS = new Set<AggregatePeriodKind>([
  "daily", "weekly", "monthly", "yearly", "custom",
]);

export interface AggregateCitationMeta {
  kind: AggregateMentionKind;
  ref: string;
  token: string;
  label: string;
  periodKind?: AggregatePeriodKind;
  periodKey?: string;
  timeZone?: string;
  cutoverHour?: number;
  sourceKind?: "host_sessions" | "saved_recap" | "collected_window";
  sourceCount?: number;
  approximate?: boolean;
}

export interface AggregateMentionCitation extends MentionCitation {
  aggregate: AggregateCitationMeta;
}

export interface AggregateMentionCandidate {
  key: string;
  kind: AggregateMentionKind;
  ref: string;
  token: string;
  label: string;
  detail: string;
  hostId?: string;
  hostName?: string;
  periodKind?: AggregatePeriodKind;
  periodKey?: string;
  status?: string;
  revision?: number;
  hasSavedRecap?: boolean;
  timeZone?: string;
  updatedAt?: number | null;
}

export interface AggregateMentionListResult {
  candidates: AggregateMentionCandidate[];
  timeZone: string;
  cutoverHour: number;
  todayDateKey: string;
}

export interface ResolveAggregateMentionInput {
  kind: AggregateMentionKind;
  ref: string;
  timeZone?: string;
  cutoverHour?: number;
}

export interface AggregateResolverDeps {
  database?: DatabaseSync;
  store?: MentionSnapshotStore;
  reader?: UnifiedTranscriptReader;
  listHosts?: (userId: string) => HostRow[];
  isHostDisabled?: (config: HostConfig) => boolean;
  collectorDeps?: RecapCollectorDeps;
  maxChars?: number;
  now?: () => number;
}

export function scrubAggregateText(value: unknown, maxChars = 0): string {
  if (typeof value !== "string") return "";
  return redactSensitiveText(value, maxChars).replace(CONTEXT_TAG_RE, "[escaped-conversation-context-tag]");
}

export function hasSqliteTable(database: DatabaseSync, tableName: string): boolean {
  return Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1").get(tableName));
}

export function clipAggregateText(raw: string, maxChars: number): { text: string; truncated: boolean } {
  const limit = Math.max(256, Math.trunc(maxChars));
  if (raw.length <= limit) return { text: raw, truncated: false };
  const suffix = "\n… truncated";
  return { text: `${raw.slice(0, Math.max(0, limit - suffix.length)).trimEnd()}${suffix}`, truncated: true };
}

export function loadUserRecapSettingsSafe(userId: string, database: DatabaseSync): RecapSettings {
  if (!hasSqliteTable(database, "recap_settings")) {
    return { ...DEFAULT_RECAP_SETTINGS, scope: { ...DEFAULT_RECAP_SCOPE } };
  }
  return getRecapSettings(userId, database);
}

export function resolveTimePrefs(
  settings: RecapSettings,
  input: Pick<ResolveAggregateMentionInput, "timeZone" | "cutoverHour">,
): { timeZone: string; cutoverHour: number } {
  try {
    return {
      timeZone: input.timeZone !== undefined ? validateTimeZone(input.timeZone) : settings.timeZone,
      cutoverHour: input.cutoverHour !== undefined ? validateCutoverHour(input.cutoverHour) : settings.cutoverHour,
    };
  } catch (error) {
    if (error instanceof RecapDomainError) throw new MentionRequestError(error.message, 400, "validation_failed");
    throw error;
  }
}

export function shiftDateKey(dateKey: string, deltaDays: number): string {
  return new Date(Date.parse(`${dateKey}T00:00:00Z`) + deltaDays * 86_400_000).toISOString().slice(0, 10);
}

export function loadMicroSummaries(
  userId: string,
  database: DatabaseSync,
  hostId?: string,
): Array<{ record: RecapMicroSummary; periodKey: string; updatedAt: number }> {
  if (!hasSqliteTable(database, "recap_micro_summaries")) return [];
  const rows = database
    .prepare(
      `SELECT period_key, summary_json, updated_at FROM recap_micro_summaries
       WHERE user_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 200`,
    )
    .all(userId) as Array<Record<string, unknown>>;
  const seen = new Set<string>();
  const out: Array<{ record: RecapMicroSummary; periodKey: string; updatedAt: number }> = [];
  for (const row of rows) {
    if (typeof row.summary_json !== "string") continue;
    let parsed: RecapMicroSummary;
    try { parsed = JSON.parse(row.summary_json) as RecapMicroSummary; } catch { continue; }
    if (!parsed || typeof parsed.identityKey !== "string") continue;
    if (hostId && parsed.hostId !== hostId) continue;
    if (seen.has(parsed.identityKey)) continue;
    seen.add(parsed.identityKey);
    out.push({ record: parsed, periodKey: String(row.period_key ?? ""), updatedAt: Number(row.updated_at ?? 0) });
  }
  return out;
}

export function validateRefToken(raw: unknown, label: string): string {
  if (typeof raw !== "string") throw new MentionRequestError(`${label} ref must be a string`, 400, "validation_failed");
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 200 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new MentionRequestError(`${label} ref is invalid`, 400, "validation_failed");
  }
  return trimmed;
}

function assertValidDailyDate(value: string): void {
  try { validateDateKey(value); } catch (error) {
    if (error instanceof RecapDomainError) throw new MentionRequestError(error.message, 400, "validation_failed");
    throw error;
  }
}

export function parseRecapRef(rawRef: string): {
  explicitKind: AggregatePeriodKind | null;
  periodKey: string;
  searchKinds: RecapPeriodKind[];
  canonicalToken: string;
} {
  const stripped = rawRef.replace(/^@?recap:/i, "").trim();
  if (!stripped || stripped.includes("..") || stripped.includes("/") || stripped.includes("\\")) {
    throw new MentionRequestError("Invalid recap reference", 400, "validation_failed");
  }
  const colonIdx = stripped.indexOf(":");
  if (colonIdx > 0) {
    const rawKind = stripped.slice(0, colonIdx).toLowerCase() as AggregatePeriodKind;
    const rawKey = stripped.slice(colonIdx + 1).trim();
    if (!VALID_RECAP_KINDS.has(rawKind) || !rawKey || rawKey.length > 64 || !SAFE_PERIOD_KEY_RE.test(rawKey)) {
      throw new MentionRequestError("Invalid recap period specifier", 400, "validation_failed");
    }
    const weekly = WEEKLY_KEY_RE.exec(rawKey);
    const normalizedKey = rawKind === "weekly" && weekly ? `${weekly[1]}-W${weekly[2]}` : rawKey;
    if (rawKind === "daily") assertValidDailyDate(normalizedKey);
    // `recap_documents` CHECK constraint currently stores yearly under 'custom' until migrated.
    const searchKinds: RecapPeriodKind[] =
      rawKind === "yearly" ? (["yearly", "custom"] as RecapPeriodKind[]) : [rawKind];
    return { explicitKind: rawKind, periodKey: normalizedKey, searchKinds, canonicalToken: `@recap:${rawKind}:${normalizedKey}` };
  }
  if (stripped.length > 64 || !SAFE_PERIOD_KEY_RE.test(stripped)) {
    throw new MentionRequestError("Invalid recap period key", 400, "validation_failed");
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(stripped)) {
    assertValidDailyDate(stripped);
    return { explicitKind: null, periodKey: stripped, searchKinds: ["daily", "custom"], canonicalToken: `@recap:${stripped}` };
  }
  const weeklyMatch = WEEKLY_KEY_RE.exec(stripped);
  if (weeklyMatch) {
    const normalizedKey = `${weeklyMatch[1]}-W${weeklyMatch[2]}`;
    return { explicitKind: null, periodKey: normalizedKey, searchKinds: ["weekly", "custom"], canonicalToken: `@recap:${normalizedKey}` };
  }
  if (MONTHLY_KEY_RE.test(stripped)) {
    return { explicitKind: null, periodKey: stripped, searchKinds: ["monthly", "custom"], canonicalToken: `@recap:${stripped}` };
  }
  if (YEARLY_KEY_RE.test(stripped)) {
    return { explicitKind: null, periodKey: stripped, searchKinds: ["yearly" as RecapPeriodKind, "custom"], canonicalToken: `@recap:${stripped}` };
  }
  return { explicitKind: null, periodKey: stripped, searchKinds: ["custom", "daily", "weekly", "monthly"], canonicalToken: `@recap:${stripped}` };
}

export function recapDocDisplayToken(doc: Pick<RecapDocumentRecord, "periodKind" | "periodKey">): string {
  if (doc.periodKind === "daily" || doc.periodKind === "weekly" || doc.periodKind === "monthly" || YEARLY_KEY_RE.test(doc.periodKey)) {
    return `@recap:${doc.periodKey}`;
  }
  return `@recap:${doc.periodKind}:${doc.periodKey}`;
}

export function formatRecapBody(doc: RecapDocumentRecord, maxChars: number): {
  text: string;
  truncated: boolean;
  items: MentionTextItem[];
} {
  const hosts = doc.coverage.hostCoverage.length
    ? doc.coverage.hostCoverage.map((h) => `${scrubAggregateText(h.hostName || h.hostId, 60)} (${h.status}, ${h.sessionCount})`).join(", ")
    : "none recorded";
  const lines = [
    `# Recap ${scrubAggregateText(doc.periodKey, 64)} (${doc.periodKind})`,
    `Window: ${doc.coverage.windowStartIso || "n/a"} to ${doc.coverage.windowEndIso || "n/a"} (${doc.timeZone}, cutover ${doc.cutoverHour}:00)`,
    `Status: ${doc.status} | Revision: #${doc.revision} | Executor: ${scrubAggregateText(doc.executor.provider, 40)}`,
    `Hosts: ${hosts}`,
  ];
  const generated = scrubAggregateText(stripRecapMarkers(doc.generatedMarkdown).trim());
  const notes = scrubAggregateText(stripRecapMarkers(doc.notesMarkdown).trim());
  if (generated) lines.push("", generated);
  if (notes) lines.push("", "## Personal Notes", "", notes);
  const clipped = clipAggregateText(lines.join("\n"), maxChars);
  return {
    text: clipped.text,
    truncated: clipped.truncated,
    items: [{ turnId: `recap:${doc.periodKind}:${doc.periodKey}`, itemId: `rev-${doc.revision}`, type: "agentMessage", text: clipped.text }],
  };
}

export function buildAggregateCitation(input: {
  nowMs: number;
  hostId: string;
  hostName: string;
  nativeId: string;
  identityKey: string;
  href: string;
  title: string;
  preview: string | null;
  updatedAt: number | null;
  text: string;
  truncated: boolean;
  items: MentionTextItem[];
  aggregate: AggregateCitationMeta;
}): AggregateMentionCitation {
  return {
    snapshotId: crypto.randomUUID(),
    readOnly: true,
    snapshotState: "live",
    capturedAt: input.nowMs,
    frozenAt: null,
    identity: { providerId: "direct-model", hostId: input.hostId, nativeId: input.nativeId },
    identityKey: input.identityKey,
    source: {
      providerId: "direct-model",
      hostId: input.hostId,
      hostName: scrubAggregateText(input.hostName, 120),
      nativeId: input.nativeId,
      href: input.href,
    },
    summary: {
      title: scrubAggregateText(input.title, 240),
      preview: input.preview ? scrubAggregateText(input.preview, 240) : null,
      workspaceId: null,
      updatedAt: input.updatedAt,
      status: "ready",
    },
    turns: [],
    items: input.items,
    text: input.text,
    truncated: input.truncated,
    omittedItemIds: [],
    aggregate: input.aggregate,
  };
}
