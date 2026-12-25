import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { db, inImmediateTransaction } from "../db/core.js";
import { env } from "../env.js";
import { apiKeyHintOf, encryptMeetingApiKey } from "./crypto.js";
import {
  isMeetingProviderId,
  MAX_MEETING_NOTE_CHARS,
  MAX_MEETING_TITLE_CHARS,
  MAX_SPEAKER_LABEL_CHARS,
  MEETING_DEFAULT_BASE_URLS,
  MEETING_DEFAULT_MODELS,
  MEETING_PROVIDERS,
  MeetingError,
  type MeetingAnalysis,
  type MeetingDetailPublic,
  type MeetingProviderId,
  type MeetingProviderSettingsPublic,
  type MeetingProviderSettingsStored,
  type MeetingReceivedChunk,
  type MeetingSegment,
  type MeetingSourceKind,
  type MeetingSpeaker,
  type MeetingsSettingsPublic,
  type MeetingsSettingsStored,
  type MeetingStatus,
  type MeetingSummaryPublic,
  type MeetingUploadSession,
  type MeetingUploadStatus,
  type MeetingUploadStatusPublic,
} from "./types.js";

const VALID_STATUSES = new Set<MeetingStatus>([
  "draft",
  "uploading",
  "ready",
  "transcribing",
  "transcribed",
  "analyzed",
  "error",
]);

export function ensureMeetingsSchema(database: DatabaseSync = db): void {
  database.exec(`
CREATE TABLE IF NOT EXISTS meetings_settings (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  active_provider TEXT NOT NULL DEFAULT 'deepgram',
  language TEXT NOT NULL DEFAULT 'auto',
  providers_json TEXT NOT NULL DEFAULT '{}',
  local_cli_path TEXT NOT NULL DEFAULT '',
  local_model_path TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS meetings (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (
    status IN ('draft', 'uploading', 'ready', 'transcribing', 'transcribed', 'analyzed', 'error')
  ),
  source_kind TEXT NOT NULL DEFAULT 'upload' CHECK (source_kind IN ('upload', 'mic')),
  consent_acknowledged_at INTEGER,
  consent_note TEXT NOT NULL DEFAULT '',
  mime_type TEXT,
  filename TEXT,
  audio_rel_path TEXT,
  audio_bytes INTEGER NOT NULL DEFAULT 0,
  audio_sha256 TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  language TEXT NOT NULL DEFAULT 'auto',
  provider TEXT,
  error_code TEXT,
  error_message TEXT,
  speakers_json TEXT NOT NULL DEFAULT '[]',
  analysis_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_meetings_user_time
  ON meetings(user_id, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS meeting_segments (
  id TEXT PRIMARY KEY,
  meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  speaker_id TEXT NOT NULL,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  text TEXT NOT NULL,
  confidence REAL
);

CREATE INDEX IF NOT EXISTS idx_meeting_segments_meeting_seq
  ON meeting_segments(meeting_id, seq ASC);

CREATE TABLE IF NOT EXISTS meeting_upload_sessions (
  id TEXT PRIMARY KEY,
  meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  total_bytes INTEGER NOT NULL,
  chunk_size_bytes INTEGER NOT NULL,
  total_chunks INTEGER NOT NULL,
  expected_sha256 TEXT,
  received_chunks_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'aborted')),
  staging_rel_dir TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_meeting_uploads_meeting
  ON meeting_upload_sessions(meeting_id, updated_at DESC);
`);
}

export function safeSegment(raw: string, fallback = "item"): string {
  const cleaned = String(raw ?? "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
  if (!cleaned || cleaned === "." || cleaned === "..") return fallback;
  return cleaned;
}

export function sanitizeAudioFilename(raw: unknown): string {
  const base = path.basename(String(raw ?? "").replace(/\\/g, "/"));
  const cleaned = base
    .replace(/[^A-Za-z0-9._\u4e00-\u9fff-]+/g, "-")
    .replace(/^\.+/, "")
    .replace(/-+/g, "-")
    .slice(0, 96);
  return cleaned || "meeting-audio";
}

export function assertPathWithinRoot(rootDir: string, candidatePath: string): string {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedRoot, resolvedCandidate);
  if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new MeetingError(403, "invalid_storage_path", "Meeting storage path escaped root boundary");
  }
  return resolvedCandidate;
}

export function meetingsBaseDir(dataDir = env.dataDir): string {
  return path.resolve(dataDir, "meetings");
}

export function userMeetingsDir(userId: string, dataDir = env.dataDir): string {
  const base = meetingsBaseDir(dataDir);
  return assertPathWithinRoot(base, path.join(base, safeSegment(userId, "user")));
}

export function meetingDiskDir(userId: string, meetingId: string, dataDir = env.dataDir): string {
  const userRoot = userMeetingsDir(userId, dataDir);
  return assertPathWithinRoot(userRoot, path.join(userRoot, safeSegment(meetingId, "meeting")));
}

export function ensureMeetingDiskDir(userId: string, meetingId: string, dataDir = env.dataDir): string {
  const base = meetingsBaseDir(dataDir);
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const dir = meetingDiskDir(userId, meetingId, dataDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const realBase = fs.realpathSync(base);
  const realDir = fs.realpathSync(dir);
  return assertPathWithinRoot(realBase, realDir);
}

export function resolveMeetingStorageFile(
  userId: string,
  relPath: string,
  dataDir = env.dataDir,
): string {
  const userRoot = userMeetingsDir(userId, dataDir);
  const target = assertPathWithinRoot(userRoot, path.join(userRoot, relPath));
  if (fs.existsSync(target)) {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new MeetingError(403, "invalid_storage_path", "Meeting audio target must be a regular file");
    }
    const realRoot = fs.realpathSync(userRoot);
    const realTarget = fs.realpathSync(target);
    assertPathWithinRoot(realRoot, realTarget);
    return realTarget;
  }
  return target;
}

function cleanSingleLine(raw: unknown, maxLen: number, label: string, fallback = ""): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (trimmed.length > maxLen || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new MeetingError(400, "validation_failed", `${label} contains invalid characters`);
  }
  return trimmed;
}

function defaultProvidersStored(): Record<MeetingProviderId, MeetingProviderSettingsStored> {
  return {
    deepgram: {
      apiBaseUrl: MEETING_DEFAULT_BASE_URLS.deepgram,
      model: MEETING_DEFAULT_MODELS.deepgram,
      apiKeyEnc: null,
      apiKeyHint: null,
    },
    "openai-diarize": {
      apiBaseUrl: MEETING_DEFAULT_BASE_URLS["openai-diarize"],
      model: MEETING_DEFAULT_MODELS["openai-diarize"],
      apiKeyEnc: null,
      apiKeyHint: null,
    },
    "gemini-audio": {
      apiBaseUrl: MEETING_DEFAULT_BASE_URLS["gemini-audio"],
      model: MEETING_DEFAULT_MODELS["gemini-audio"],
      apiKeyEnc: null,
      apiKeyHint: null,
    },
    "local-cli": {
      apiBaseUrl: "",
      model: "",
      apiKeyEnc: null,
      apiKeyHint: null,
    },
  };
}

export function getMeetingsSettingsStored(userId: string): MeetingsSettingsStored {
  ensureMeetingsSchema();
  const row = db
    .prepare(
      `SELECT active_provider, language, providers_json, local_cli_path, local_model_path, updated_at
       FROM meetings_settings WHERE user_id = ?`,
    )
    .get(userId) as Record<string, unknown> | undefined;

  const providers = defaultProvidersStored();
  if (!row) {
    return {
      activeProvider: "deepgram",
      language: "auto",
      providers,
      localCliPath: "",
      localModelPath: "",
      updatedAt: null,
    };
  }
  try {
    const parsed = JSON.parse(String(row.providers_json ?? "{}")) as Partial<
      Record<MeetingProviderId, Partial<MeetingProviderSettingsStored>>
    >;
    for (const id of MEETING_PROVIDERS) {
      const entry = parsed[id];
      if (!entry || typeof entry !== "object") continue;
      providers[id] = {
        apiBaseUrl:
          typeof entry.apiBaseUrl === "string"
            ? entry.apiBaseUrl.trim()
            : MEETING_DEFAULT_BASE_URLS[id],
        model:
          typeof entry.model === "string"
            ? entry.model.trim()
            : MEETING_DEFAULT_MODELS[id],
        apiKeyEnc: typeof entry.apiKeyEnc === "string" && entry.apiKeyEnc ? entry.apiKeyEnc : null,
        apiKeyHint: typeof entry.apiKeyHint === "string" && entry.apiKeyHint ? entry.apiKeyHint : null,
      };
    }
  } catch {
    /* keep defaults */
  }
  return {
    activeProvider: isMeetingProviderId(row.active_provider) ? row.active_provider : "deepgram",
    language: typeof row.language === "string" && row.language.trim() ? row.language.trim() : "auto",
    providers,
    localCliPath: typeof row.local_cli_path === "string" ? row.local_cli_path : "",
    localModelPath: typeof row.local_model_path === "string" ? row.local_model_path : "",
    updatedAt: typeof row.updated_at === "number" ? row.updated_at : null,
  };
}

export function toPublicMeetingsSettings(stored: MeetingsSettingsStored): MeetingsSettingsPublic {
  const providers = {} as Record<MeetingProviderId, MeetingProviderSettingsPublic>;
  for (const id of MEETING_PROVIDERS) {
    const entry = stored.providers[id];
    providers[id] = {
      provider: id,
      apiBaseUrl: entry.apiBaseUrl,
      model: entry.model,
      apiKeyConfigured: Boolean(entry.apiKeyEnc),
      apiKeyHint: entry.apiKeyHint,
    };
  }
  return {
    activeProvider: stored.activeProvider,
    language: stored.language,
    providers,
    localCliPath: stored.localCliPath,
    localModelPath: stored.localModelPath,
    autoDownloadDisabled: true,
    updatedAt: stored.updatedAt,
  };
}

export function saveMeetingsSettings(
  userId: string,
  settings: MeetingsSettingsStored,
): MeetingsSettingsPublic {
  ensureMeetingsSchema();
  const updatedAt = Date.now();
  db.prepare(
    `INSERT INTO meetings_settings
       (user_id, active_provider, language, providers_json, local_cli_path, local_model_path, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       active_provider = excluded.active_provider,
       language = excluded.language,
       providers_json = excluded.providers_json,
       local_cli_path = excluded.local_cli_path,
       local_model_path = excluded.local_model_path,
       updated_at = excluded.updated_at`,
  ).run(
    userId,
    settings.activeProvider,
    settings.language,
    JSON.stringify(settings.providers),
    settings.localCliPath,
    settings.localModelPath,
    updatedAt,
  );
  return toPublicMeetingsSettings({ ...settings, updatedAt });
}

export function applyMeetingApiKeyUpdate(
  current: MeetingProviderSettingsStored,
  input: { apiKey?: unknown; clearApiKey?: unknown },
  masterSecret?: Buffer,
): MeetingProviderSettingsStored {
  if (input.clearApiKey === true) {
    return { ...current, apiKeyEnc: null, apiKeyHint: null };
  }
  if (typeof input.apiKey === "string" && input.apiKey.trim().length > 0) {
    const cleaned = cleanSingleLine(input.apiKey, 512, "apiKey");
    return {
      ...current,
      apiKeyEnc: encryptMeetingApiKey(cleaned, masterSecret),
      apiKeyHint: apiKeyHintOf(cleaned),
    };
  }
  return current;
}

export interface MeetingRowInternal {
  summary: MeetingSummaryPublic;
  audioRelPath: string | null;
  speakers: MeetingSpeaker[];
  analysis: MeetingAnalysis | null;
}

function parseJsonField<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapMeetingRow(row: Record<string, unknown>, segmentCount: number): MeetingRowInternal {
  const id = String(row.id ?? "");
  const audioRelPath = typeof row.audio_rel_path === "string" && row.audio_rel_path ? row.audio_rel_path : null;
  const speakers = parseJsonField<MeetingSpeaker[]>(row.speakers_json, []);
  const analysis = parseJsonField<MeetingAnalysis | null>(row.analysis_json, null);
  const statusRaw = String(row.status ?? "draft") as MeetingStatus;
  const providerRaw = row.provider;
  const consentAt = typeof row.consent_acknowledged_at === "number" ? row.consent_acknowledged_at : null;

  return {
    audioRelPath,
    speakers,
    analysis,
    summary: {
      id,
      title: String(row.title ?? ""),
      status: VALID_STATUSES.has(statusRaw) ? statusRaw : "draft",
      sourceKind: row.source_kind === "mic" ? "mic" : "upload",
      consentAcknowledged: consentAt !== null && consentAt > 0,
      consentAcknowledgedAt: consentAt,
      consentNote: String(row.consent_note ?? ""),
      mimeType: typeof row.mime_type === "string" ? row.mime_type : null,
      filename: typeof row.filename === "string" ? row.filename : null,
      audioBytes: Number(row.audio_bytes ?? 0),
      audioSha256: typeof row.audio_sha256 === "string" ? row.audio_sha256 : null,
      hasAudio: Boolean(audioRelPath),
      audioUrl: audioRelPath ? `/api/meetings/${encodeURIComponent(id)}/audio` : null,
      durationMs: Number(row.duration_ms ?? 0),
      language: String(row.language ?? "auto"),
      provider: isMeetingProviderId(providerRaw) ? providerRaw : null,
      errorCode: typeof row.error_code === "string" ? row.error_code : null,
      errorMessage: typeof row.error_message === "string" ? row.error_message : null,
      speakerCount: speakers.length,
      segmentCount,
      hasAnalysis: analysis !== null,
      createdAt: Number(row.created_at ?? 0),
      updatedAt: Number(row.updated_at ?? 0),
    },
  };
}

export function createMeeting(
  userId: string,
  input: {
    title?: unknown;
    sourceKind?: unknown;
    language?: unknown;
    consentAcknowledged?: unknown;
    consentNote?: unknown;
  },
): MeetingDetailPublic {
  ensureMeetingsSchema();
  const now = Date.now();
  const id = `mtg_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const title = cleanSingleLine(input.title, MAX_MEETING_TITLE_CHARS, "title") || "Untitled Meeting";
  const sourceKind: MeetingSourceKind = input.sourceKind === "mic" ? "mic" : "upload";
  const language = cleanSingleLine(input.language, 32, "language", "auto") || "auto";
  const consentNote = cleanSingleLine(input.consentNote, MAX_MEETING_NOTE_CHARS, "consentNote", "");
  const consentAcknowledgedAt = input.consentAcknowledged === true ? now : null;

  db.prepare(
    `INSERT INTO meetings
       (id, user_id, title, status, source_kind, consent_acknowledged_at, consent_note, language, created_at, updated_at)
     VALUES (?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?)`,
  ).run(id, userId, title, sourceKind, consentAcknowledgedAt, consentNote, language, now, now);

  return getMeetingDetail(userId, id)!;
}

export function getMeetingInternal(userId: string, meetingId: string): MeetingRowInternal | null {
  ensureMeetingsSchema();
  const row = db
    .prepare(
      `SELECT m.*, (SELECT COUNT(*) FROM meeting_segments s WHERE s.meeting_id = m.id) AS segment_count
       FROM meetings m
       WHERE m.user_id = ? AND m.id = ?`,
    )
    .get(userId, meetingId) as Record<string, unknown> | undefined;
  if (!row) return null;
  return mapMeetingRow(row, Number(row.segment_count ?? 0));
}

export function listMeetingSummaries(userId: string): MeetingSummaryPublic[] {
  ensureMeetingsSchema();
  const rows = db
    .prepare(
      `SELECT m.*, (SELECT COUNT(*) FROM meeting_segments s WHERE s.meeting_id = m.id) AS segment_count
       FROM meetings m
       WHERE m.user_id = ?
       ORDER BY m.created_at DESC, m.id DESC
       LIMIT 200`,
    )
    .all(userId) as Array<Record<string, unknown>>;
  return rows.map((row) => mapMeetingRow(row, Number(row.segment_count ?? 0)).summary);
}

export function listMeetingSegments(userId: string, meetingId: string): MeetingSegment[] {
  ensureMeetingsSchema();
  const rows = db
    .prepare(
      `SELECT id, seq, speaker_id, start_ms, end_ms, text, confidence
       FROM meeting_segments
       WHERE user_id = ? AND meeting_id = ?
       ORDER BY seq ASC`,
    )
    .all(userId, meetingId) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    id: String(row.id ?? ""),
    seq: Number(row.seq ?? 0),
    speakerId: String(row.speaker_id ?? "speaker_0"),
    startMs: Number(row.start_ms ?? 0),
    endMs: Number(row.end_ms ?? 0),
    text: String(row.text ?? ""),
    confidence: typeof row.confidence === "number" ? row.confidence : null,
  }));
}

export function toUploadStatusPublic(session: MeetingUploadSession): MeetingUploadStatusPublic {
  const receivedSet = new Set(session.receivedChunks.map((c) => c.index));
  const receivedChunks = [...receivedSet].sort((a, b) => a - b);
  const missingChunks: number[] = [];
  for (let i = 0; i < session.totalChunks; i += 1) {
    if (!receivedSet.has(i)) missingChunks.push(i);
  }
  const bytesReceived = session.receivedChunks.reduce((acc, c) => acc + c.bytes, 0);
  return {
    uploadId: session.id,
    meetingId: session.meetingId,
    filename: session.filename,
    mimeType: session.mimeType,
    totalBytes: session.totalBytes,
    chunkSizeBytes: session.chunkSizeBytes,
    totalChunks: session.totalChunks,
    bytesReceived,
    receivedChunks,
    missingChunks,
    status: session.status,
  };
}

export function mapUploadRow(row: Record<string, unknown>): MeetingUploadSession {
  const statusRaw = String(row.status ?? "active");
  const status: MeetingUploadStatus =
    statusRaw === "completed" || statusRaw === "aborted" ? statusRaw : "active";
  return {
    id: String(row.id ?? ""),
    meetingId: String(row.meeting_id ?? ""),
    userId: String(row.user_id ?? ""),
    filename: String(row.filename ?? ""),
    mimeType: String(row.mime_type ?? ""),
    totalBytes: Number(row.total_bytes ?? 0),
    chunkSizeBytes: Number(row.chunk_size_bytes ?? 0),
    totalChunks: Number(row.total_chunks ?? 0),
    expectedSha256: typeof row.expected_sha256 === "string" ? row.expected_sha256 : null,
    receivedChunks: parseJsonField<MeetingReceivedChunk[]>(row.received_chunks_json, []),
    status,
    stagingRelDir: String(row.staging_rel_dir ?? ""),
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
  };
}

export function getActiveUploadForMeeting(
  userId: string,
  meetingId: string,
): MeetingUploadSession | null {
  ensureMeetingsSchema();
  const row = db
    .prepare(
      `SELECT * FROM meeting_upload_sessions
       WHERE user_id = ? AND meeting_id = ? AND status = 'active'
       ORDER BY updated_at DESC LIMIT 1`,
    )
    .get(userId, meetingId) as Record<string, unknown> | undefined;
  return row ? mapUploadRow(row) : null;
}

export function getMeetingDetail(userId: string, meetingId: string): MeetingDetailPublic | null {
  const internal = getMeetingInternal(userId, meetingId);
  if (!internal) return null;
  const segments = listMeetingSegments(userId, meetingId);
  const activeUpload = getActiveUploadForMeeting(userId, meetingId);
  return {
    ...internal.summary,
    speakers: internal.speakers,
    segments,
    analysis: internal.analysis,
    activeUpload: activeUpload ? toUploadStatusPublic(activeUpload) : null,
  };
}

export function updateMeetingMeta(
  userId: string,
  meetingId: string,
  patch: {
    title?: unknown;
    language?: unknown;
    consentAcknowledged?: unknown;
    consentNote?: unknown;
  },
): MeetingDetailPublic {
  const existing = getMeetingInternal(userId, meetingId);
  if (!existing) throw new MeetingError(404, "meeting_not_found", "Meeting not found");
  const title =
    patch.title !== undefined
      ? cleanSingleLine(patch.title, MAX_MEETING_TITLE_CHARS, "title") || existing.summary.title
      : existing.summary.title;
  const language =
    patch.language !== undefined
      ? cleanSingleLine(patch.language, 32, "language", existing.summary.language) || "auto"
      : existing.summary.language;
  const consentNote =
    patch.consentNote !== undefined
      ? cleanSingleLine(patch.consentNote, MAX_MEETING_NOTE_CHARS, "consentNote", "")
      : existing.summary.consentNote;
  const consentAt =
    patch.consentAcknowledged === true
      ? (existing.summary.consentAcknowledgedAt ?? Date.now())
      : patch.consentAcknowledged === false
        ? null
        : existing.summary.consentAcknowledgedAt;

  db.prepare(
    `UPDATE meetings
     SET title = ?, language = ?, consent_acknowledged_at = ?, consent_note = ?, updated_at = ?
     WHERE user_id = ? AND id = ?`,
  ).run(title, language, consentAt, consentNote, Date.now(), userId, meetingId);

  return getMeetingDetail(userId, meetingId)!;
}

export function setMeetingStatus(
  userId: string,
  meetingId: string,
  patch: {
    status: MeetingStatus;
    provider?: MeetingProviderId | null;
    errorCode?: string | null;
    errorMessage?: string | null;
    durationMs?: number;
  },
): void {
  db.prepare(
    `UPDATE meetings
     SET status = ?,
         provider = COALESCE(?, provider),
         error_code = ?,
         error_message = ?,
         duration_ms = COALESCE(?, duration_ms),
         updated_at = ?
     WHERE user_id = ? AND id = ?`,
  ).run(
    patch.status,
    patch.provider ?? null,
    patch.errorCode ?? null,
    patch.errorMessage ?? null,
    patch.durationMs ?? null,
    Date.now(),
    userId,
    meetingId,
  );
}

export function saveMeetingTranscript(
  userId: string,
  meetingId: string,
  data: {
    provider: MeetingProviderId;
    durationMs: number;
    speakers: MeetingSpeaker[];
    segments: MeetingSegment[];
  },
): MeetingDetailPublic {
  const existing = getMeetingInternal(userId, meetingId);
  if (!existing) throw new MeetingError(404, "meeting_not_found", "Meeting not found");
  const now = Date.now();
  inImmediateTransaction(() => {
    db.prepare(`DELETE FROM meeting_segments WHERE user_id = ? AND meeting_id = ?`).run(userId, meetingId);
    const insertSeg = db.prepare(
      `INSERT INTO meeting_segments
         (id, meeting_id, user_id, seq, speaker_id, start_ms, end_ms, text, confidence)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const seg of data.segments) {
      insertSeg.run(
        seg.id,
        meetingId,
        userId,
        seg.seq,
        seg.speakerId,
        Math.max(0, Math.round(seg.startMs)),
        Math.max(0, Math.round(seg.endMs)),
        seg.text,
        seg.confidence,
      );
    }
    db.prepare(
      `UPDATE meetings
       SET status = 'transcribed',
           provider = ?,
           duration_ms = ?,
           speakers_json = ?,
           analysis_json = NULL,
           error_code = NULL,
           error_message = NULL,
           updated_at = ?
       WHERE user_id = ? AND id = ?`,
    ).run(data.provider, Math.max(0, Math.round(data.durationMs)), JSON.stringify(data.speakers), now, userId, meetingId);
  });
  return getMeetingDetail(userId, meetingId)!;
}

export function renameMeetingSpeaker(
  userId: string,
  meetingId: string,
  speakerId: string,
  rawLabel: unknown,
): MeetingDetailPublic {
  const existing = getMeetingInternal(userId, meetingId);
  if (!existing) throw new MeetingError(404, "meeting_not_found", "Meeting not found");
  const label = cleanSingleLine(rawLabel, MAX_SPEAKER_LABEL_CHARS, "label");
  if (!label) {
    throw new MeetingError(400, "invalid_speaker_label", "Speaker label cannot be empty");
  }
  const idx = existing.speakers.findIndex((s) => s.id === speakerId);
  if (idx < 0) {
    throw new MeetingError(404, "speaker_not_found", "Speaker not found");
  }
  const speakers = existing.speakers.map((s) => (s.id === speakerId ? { ...s, label } : s));
  let analysis = existing.analysis;
  if (analysis) {
    analysis = {
      ...analysis,
      speakerStats: analysis.speakerStats.map((stat) =>
        stat.speakerId === speakerId ? { ...stat, label } : stat,
      ),
      actionItems: analysis.actionItems.map((item) =>
        item.ownerSpeakerId === speakerId ? { ...item, ownerLabel: label } : item,
      ),
    };
  }
  db.prepare(
    `UPDATE meetings SET speakers_json = ?, analysis_json = ?, updated_at = ? WHERE user_id = ? AND id = ?`,
  ).run(JSON.stringify(speakers), analysis ? JSON.stringify(analysis) : null, Date.now(), userId, meetingId);
  return getMeetingDetail(userId, meetingId)!;
}

export function saveMeetingAnalysis(
  userId: string,
  meetingId: string,
  analysis: MeetingAnalysis,
): MeetingDetailPublic {
  db.prepare(
    `UPDATE meetings SET status = 'analyzed', analysis_json = ?, updated_at = ? WHERE user_id = ? AND id = ?`,
  ).run(JSON.stringify(analysis), Date.now(), userId, meetingId);
  return getMeetingDetail(userId, meetingId)!;
}

function directoryByteSize(dir: string): number {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) total += directoryByteSize(full);
    else if (entry.isFile()) total += fs.statSync(full).size;
  }
  return total;
}

/**
 * One-click hard delete removing all isolated disk files (audio + staging chunks)
 * BEFORE removing SQLite rows so a transient file lock never leaves orphaned audio.
 */
export function deleteMeetingHard(
  userId: string,
  meetingId: string,
  dataDir = env.dataDir,
): { ok: true; id: string; bytesFreed: number; diskRemoved: true } {
  const existing = getMeetingInternal(userId, meetingId);
  if (!existing) throw new MeetingError(404, "meeting_not_found", "Meeting not found");

  const userRoot = userMeetingsDir(userId, dataDir);
  const diskDir = meetingDiskDir(userId, meetingId, dataDir);
  assertPathWithinRoot(userRoot, diskDir);

  const bytesFreed = directoryByteSize(diskDir);
  if (fs.existsSync(diskDir)) {
    const stat = fs.lstatSync(diskDir);
    if (stat.isSymbolicLink()) {
      throw new MeetingError(403, "invalid_storage_path", "Refusing to traverse symlinked meeting directory");
    }
    try {
      fs.rmSync(diskDir, { recursive: true, force: true });
    } catch {
      throw new MeetingError(
        500,
        "delete_disk_failed",
        "Could not remove meeting files from disk; database record was preserved for retry",
      );
    }
    if (fs.existsSync(diskDir)) {
      throw new MeetingError(
        500,
        "delete_disk_failed",
        "Meeting directory still exists after deletion attempt",
      );
    }
  }

  inImmediateTransaction(() => {
    db.prepare(`DELETE FROM meeting_upload_sessions WHERE user_id = ? AND meeting_id = ?`).run(userId, meetingId);
    db.prepare(`DELETE FROM meeting_segments WHERE user_id = ? AND meeting_id = ?`).run(userId, meetingId);
    db.prepare(`DELETE FROM meetings WHERE user_id = ? AND id = ?`).run(userId, meetingId);
  });

  return { ok: true, id: meetingId, bytesFreed, diskRemoved: true };
}
