import type { DatabaseSync } from "node:sqlite";
import type { WorkspaceRow } from "../db.js";
import { buildSessionIdentityKey } from "../sessions/provenance.js";
import { pathBasenameLabel, redactSensitiveText } from "../sessions/redaction.js";
import type {
  UnifiedSessionSummary,
  UnifiedTranscriptReadResult,
  UnifiedTranscriptTurn,
} from "../sessions/transcriptReaderTypes.js";
import type {
  CollectedRecapMeeting,
  CollectedRecapSession,
  CollectedRecapTurn,
  RecapTimeWindow,
} from "./types.js";

const MAX_MEETING_EXCERPT_CHARS = 1200;

function normalizePathForMatch(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export function matchWorkspaceId(
  workspacesByHost: ReadonlyMap<string, WorkspaceRow[]>,
  hostId: string,
  cwd: string | null,
): string | null {
  if (!cwd) return null;
  const rows = workspacesByHost.get(hostId);
  if (!rows || rows.length === 0) return null;
  const target = normalizePathForMatch(cwd);
  let best: { id: string; len: number } | null = null;
  for (const ws of rows) {
    const wsPath = normalizePathForMatch(ws.cwd);
    if (!wsPath) continue;
    if (target === wsPath || target.startsWith(`${wsPath}/`)) {
      if (!best || wsPath.length > best.len) best = { id: ws.id, len: wsPath.length };
    }
  }
  return best?.id ?? null;
}

export function isOfflineMessage(message: string): boolean {
  return /not connected|offline|unreachable|closed before open|econnrefused|timed?\s*out/i.test(message);
}

function hasSqliteTable(database: DatabaseSync, tableName: string): boolean {
  const row = database
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName);
  return Boolean(row);
}

function toCompactTurns(turns: readonly UnifiedTranscriptTurn[]): CollectedRecapTurn[] {
  return turns.map((turn) => ({
    id: turn.id,
    startedAt: turn.startedAt,
    completedAt: turn.completedAt,
    timestampApproximate: turn.timestampApproximate,
    items: turn.items.map((item) => ({
      ...(item.role ? { role: item.role } : {}),
      type: item.type,
      ...(item.text !== undefined ? { text: item.text } : {}),
      ...(item.name !== undefined ? { name: item.name } : {}),
      ...(item.status !== undefined ? { status: item.status } : {}),
    })),
  }));
}

export function sliceTurnsForWindow(
  turns: readonly UnifiedTranscriptTurn[],
  updatedAt: number | null,
  window: RecapTimeWindow,
): { matched: UnifiedTranscriptTurn[]; includeSession: boolean; approximate: boolean } {
  const inWindow = (ts: number | null): boolean =>
    ts !== null && ts >= window.windowStartMs && ts < window.windowEndMs;

  const matched = turns.filter((turn) => inWindow(turn.startedAt ?? turn.completedAt));
  if (matched.length > 0) {
    return {
      matched,
      includeSession: true,
      approximate: matched.some((turn) => turn.timestampApproximate),
    };
  }
  // If a session has no turn timestamps that landed cleanly (e.g. empty turns),
  // fall back to session updatedAt inside the target window and mark approximate.
  const hasExplicitTurnTs = turns.some(
    (turn) => !turn.timestampApproximate && (turn.startedAt !== null || turn.completedAt !== null),
  );
  if (!hasExplicitTurnTs && inWindow(updatedAt)) {
    return { matched: [...turns], includeSession: true, approximate: true };
  }
  return { matched: [], includeSession: false, approximate: false };
}

export function collectMeetingsInWindow(
  database: DatabaseSync,
  userId: string,
  window: RecapTimeWindow,
  limit: number,
): CollectedRecapMeeting[] {
  if (!hasSqliteTable(database, "meetings")) return [];
  const hasSegments = hasSqliteTable(database, "meeting_segments");
  const rows = database
    .prepare(
      `SELECT id, title, status, source_kind, duration_ms, analysis_json, created_at, updated_at
       FROM meetings
       WHERE user_id = ?
         AND ((updated_at >= ? AND updated_at < ?) OR (created_at >= ? AND created_at < ?))
       ORDER BY updated_at DESC, id ASC
       LIMIT ?`,
    )
    .all(
      userId,
      window.windowStartMs,
      window.windowEndMs,
      window.windowStartMs,
      window.windowEndMs,
      limit,
    ) as Array<Record<string, unknown>>;

  return rows.map((row) => {
    const id = String(row.id);
    let summaryText: string | null = null;
    if (typeof row.analysis_json === "string" && row.analysis_json) {
      try {
        const parsed = JSON.parse(row.analysis_json) as { summary?: unknown };
        if (typeof parsed.summary === "string" && parsed.summary.trim()) {
          summaryText = redactSensitiveText(parsed.summary.trim(), 800);
        }
      } catch {
        /* ignore malformed historical analysis JSON */
      }
    }

    let segmentCount = 0;
    let transcriptExcerpt: string | null = null;
    if (hasSegments) {
      const countRow = database
        .prepare("SELECT COUNT(*) AS count FROM meeting_segments WHERE user_id = ? AND meeting_id = ?")
        .get(userId, id) as { count?: number } | undefined;
      segmentCount = Number(countRow?.count ?? 0);
      if (segmentCount > 0) {
        const segRows = database
          .prepare(
            `SELECT speaker_id, text FROM meeting_segments
             WHERE user_id = ? AND meeting_id = ?
             ORDER BY seq ASC
             LIMIT 40`,
          )
          .all(userId, id) as Array<{ speaker_id?: string; text?: string }>;
        const joined = segRows
          .map((seg) => `${String(seg.speaker_id ?? "speaker")}: ${String(seg.text ?? "").trim()}`)
          .filter((line) => line.length > 0)
          .join("\n");
        if (joined) transcriptExcerpt = redactSensitiveText(joined, MAX_MEETING_EXCERPT_CHARS);
      }
    }

    return {
      id,
      title: redactSensitiveText(String(row.title ?? ""), 200),
      status: String(row.status ?? "draft"),
      sourceKind: String(row.source_kind ?? "upload"),
      durationMs: Math.max(0, Number(row.duration_ms ?? 0)),
      segmentCount,
      createdAt: Number(row.created_at ?? 0),
      updatedAt: Number(row.updated_at ?? 0),
      summaryText,
      transcriptExcerpt,
    };
  });
}

export function buildCollectedSession(
  summary: UnifiedSessionSummary,
  readResult: UnifiedTranscriptReadResult,
  hostName: string,
  origin: "sovrel" | "external" | "recap_self",
  sourceKind: CollectedRecapSession["sourceKind"],
  workspaceId: string | null,
  sliced: { matched: UnifiedTranscriptTurn[]; approximate: boolean },
): CollectedRecapSession {
  return {
    identityKey: buildSessionIdentityKey(summary.provider, summary.hostId, summary.nativeId),
    sessionId: readResult.sessionId,
    nativeId: readResult.nativeId,
    hostId: summary.hostId,
    hostName,
    provider: readResult.provider,
    backend: readResult.backend,
    origin,
    sourceKind,
    title: redactSensitiveText(readResult.title, 200),
    preview: readResult.preview ? redactSensitiveText(readResult.preview, 300) : null,
    cwdLabel: pathBasenameLabel(summary.cwd ?? readResult.cwd),
    workspaceId,
    updatedAt: readResult.updatedAt ?? summary.updatedAt,
    turnCount: sliced.matched.length,
    totalTurnsInSession: readResult.turns.length,
    timestampApproximate: sliced.approximate,
    turns: toCompactTurns(sliced.matched),
  };
}
