export type MeetingProviderId =
  | "deepgram"
  | "openai-diarize"
  | "gemini-audio"
  | "local-cli";

export const MEETING_PROVIDERS: readonly MeetingProviderId[] = Object.freeze([
  "deepgram",
  "openai-diarize",
  "gemini-audio",
  "local-cli",
]);

export type MeetingStatus =
  | "draft"
  | "uploading"
  | "ready"
  | "transcribing"
  | "transcribed"
  | "analyzed"
  | "error";

export type MeetingSourceKind = "upload" | "mic";
export type MeetingUploadStatus = "active" | "completed" | "aborted";
export type MeetingActionPriority = "high" | "medium" | "low";

export const MAX_MEETING_AUDIO_BYTES = 512 * 1024 * 1024;
export const DEFAULT_MEETING_CHUNK_BYTES = 4 * 1024 * 1024;
export const MAX_MEETING_CHUNK_BYTES = 8 * 1024 * 1024;
export const MAX_MEETING_TITLE_CHARS = 160;
export const MAX_MEETING_NOTE_CHARS = 400;
export const MAX_SPEAKER_LABEL_CHARS = 64;
export const MAX_MEETING_SEGMENTS = 10_000;
export const MAX_MEETING_TRANSCRIPT_CHARS = 1_500_000;

export const ALLOWED_MEETING_AUDIO_MIMES: Readonly<Record<string, string>> = Object.freeze({
  "audio/webm": "webm",
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/m4a": "m4a",
  "audio/aac": "aac",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/flac": "flac",
  "audio/x-flac": "flac",
});

export const MEETING_DEFAULT_BASE_URLS: Readonly<Record<MeetingProviderId, string>> =
  Object.freeze({
    deepgram: "https://api.deepgram.com/v1",
    "openai-diarize": "https://api.openai.com/v1",
    "gemini-audio": "https://generativelanguage.googleapis.com/v1beta",
    "local-cli": "",
  });

export const MEETING_DEFAULT_MODELS: Readonly<Record<MeetingProviderId, string>> =
  Object.freeze({
    deepgram: "nova-2",
    "openai-diarize": "gpt-4o-transcribe-diarize",
    "gemini-audio": "gemini-2.0-flash",
    "local-cli": "",
  });

export interface MeetingProviderSettingsStored {
  apiBaseUrl: string;
  model: string;
  apiKeyEnc: string | null;
  apiKeyHint: string | null;
  providerAccountId: string | null;
}

export interface MeetingProviderSettingsPublic {
  provider: MeetingProviderId;
  apiBaseUrl: string;
  model: string;
  apiKeyConfigured: boolean;
  apiKeyHint: string | null;
  providerAccountId: string | null;
}

export interface MeetingsSettingsStored {
  activeProvider: MeetingProviderId;
  language: string;
  providers: Record<MeetingProviderId, MeetingProviderSettingsStored>;
  localCliPath: string;
  localModelPath: string;
  updatedAt: number | null;
}

export interface MeetingsSettingsPublic {
  activeProvider: MeetingProviderId;
  language: string;
  providers: Record<MeetingProviderId, MeetingProviderSettingsPublic>;
  localCliPath: string;
  localModelPath: string;
  autoDownloadDisabled: true;
  updatedAt: number | null;
}

export interface MeetingSpeaker {
  id: string;
  label: string;
  colorIndex: number;
}

export interface MeetingSegment {
  id: string;
  seq: number;
  speakerId: string;
  startMs: number;
  endMs: number;
  text: string;
  confidence: number | null;
}

export interface MeetingSpeakerStat {
  speakerId: string;
  label: string;
  segmentCount: number;
  durationMs: number;
  charCount: number;
  sharePercent: number;
}

export interface MeetingDecision {
  id: string;
  text: string;
  speakerId: string | null;
  timestampMs: number;
}

export interface MeetingActionItem {
  id: string;
  title: string;
  detail: string;
  ownerSpeakerId: string | null;
  ownerLabel: string | null;
  timestampMs: number;
  priority: MeetingActionPriority;
}

export interface MeetingAnalysis {
  summary: string;
  topics: string[];
  speakerStats: MeetingSpeakerStat[];
  decisions: MeetingDecision[];
  actionItems: MeetingActionItem[];
  analyzedAt: number;
}

export interface MeetingReceivedChunk {
  index: number;
  bytes: number;
  sha256: string;
  receivedAt: number;
}

export interface MeetingUploadSession {
  id: string;
  meetingId: string;
  userId: string;
  filename: string;
  mimeType: string;
  totalBytes: number;
  chunkSizeBytes: number;
  totalChunks: number;
  expectedSha256: string | null;
  receivedChunks: MeetingReceivedChunk[];
  status: MeetingUploadStatus;
  stagingRelDir: string;
  createdAt: number;
  updatedAt: number;
}

export interface MeetingUploadStatusPublic {
  uploadId: string;
  meetingId: string;
  filename: string;
  mimeType: string;
  totalBytes: number;
  chunkSizeBytes: number;
  totalChunks: number;
  bytesReceived: number;
  receivedChunks: number[];
  missingChunks: number[];
  status: MeetingUploadStatus;
}

export interface MeetingSummaryPublic {
  id: string;
  title: string;
  status: MeetingStatus;
  sourceKind: MeetingSourceKind;
  consentAcknowledged: boolean;
  consentAcknowledgedAt: number | null;
  consentNote: string;
  mimeType: string | null;
  filename: string | null;
  audioBytes: number;
  audioSha256: string | null;
  hasAudio: boolean;
  audioUrl: string | null;
  durationMs: number;
  language: string;
  provider: MeetingProviderId | null;
  errorCode: string | null;
  errorMessage: string | null;
  speakerCount: number;
  segmentCount: number;
  hasAnalysis: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface MeetingDetailPublic extends MeetingSummaryPublic {
  speakers: MeetingSpeaker[];
  segments: MeetingSegment[];
  analysis: MeetingAnalysis | null;
  activeUpload: MeetingUploadStatusPublic | null;
}

export interface MeetingByoProbeResult {
  detectedCliPath: string | null;
  availableBinaries: string[];
  modelPath: string;
  modelExists: boolean;
  canRunOffline: boolean;
  autoDownloadDisabled: true;
  note: string;
}

export interface MeetingPromoteToPlanPayload {
  operationId: string;
  projectId: string | null;
  mode: "inbox" | "new";
  title: string;
  snapshot: string;
  source: {
    kind: "meeting";
    meetingId: string;
    actionItemId: string;
    speakerLabel: string | null;
    timestampMs: number;
    confirmedAt: string;
  };
  intakeEndpoint: string | null;
}

export class MeetingError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "MeetingError";
  }
}

export function isMeetingProviderId(value: unknown): value is MeetingProviderId {
  return (
    value === "deepgram" ||
    value === "openai-diarize" ||
    value === "gemini-audio" ||
    value === "local-cli"
  );
}

export function normalizeAudioMime(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const base = raw.split(";")[0]?.trim().toLowerCase() ?? "";
  return Object.prototype.hasOwnProperty.call(ALLOWED_MEETING_AUDIO_MIMES, base)
    ? base
    : null;
}

export function extensionForAudioMime(mime: string): string {
  return ALLOWED_MEETING_AUDIO_MIMES[mime.toLowerCase()] ?? "webm";
}

/**
 * Checks container magic bytes so spoofed HTML/JSON/executable uploads cannot
 * be persisted or served back through the same-origin audio route.
 */
export function hasValidAudioMagic(header: Buffer): boolean {
  if (header.byteLength < 4) return false;
  // Reject obvious text/markup/script/executable headers up front.
  const ascii4 = header.subarray(0, 4).toString("latin1");
  if (ascii4 === "MZ\x90\x00" || ascii4 === "\x7fELF" || ascii4 === "#!/b") {
    return false;
  }
  const headText = header.subarray(0, Math.min(header.byteLength, 32)).toString("utf8").trimStart().toLowerCase();
  if (headText.startsWith("<!doctype") || headText.startsWith("<html") || headText.startsWith("<script") || headText.startsWith("{")) {
    return false;
  }
  // WebM / Matroska: 1A 45 DF A3
  if (header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3) {
    return true;
  }
  // Ogg: OggS
  if (ascii4 === "OggS") return true;
  // FLAC: fLaC
  if (ascii4 === "fLaC") return true;
  // WAV / RIFF....WAVE
  if (
    header.byteLength >= 12 &&
    ascii4 === "RIFF" &&
    header.subarray(8, 12).toString("latin1") === "WAVE"
  ) {
    return true;
  }
  // MP4 / M4A: ....ftyp
  if (header.byteLength >= 8 && header.subarray(4, 8).toString("latin1") === "ftyp") {
    return true;
  }
  // MP3: ID3 tag or frame sync (FF Ex / FF Fx)
  if (header.subarray(0, 3).toString("latin1") === "ID3") return true;
  if (header[0] === 0xff && (header[1]! & 0xe0) === 0xe0) return true;
  // AAC ADTS: FF F1 / FF F9 (already covered by sync mask above)
  return false;
}

export type ParsedByteRange =
  | { ok: true; start: number; end: number }
  | { ok: false }
  | null;

/** RFC 9110 single-range parser for HTTP `Range: bytes=...` requests. */
export function parseByteRange(header: string | undefined, totalSize: number): ParsedByteRange {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!match) return { ok: false };
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return { ok: false };
  if (totalSize <= 0) return { ok: false };

  if (!rawStart && rawEnd) {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { ok: false };
    const start = Math.max(0, totalSize - suffix);
    return { ok: true, start, end: totalSize - 1 };
  }

  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
    return { ok: false };
  }
  if (!rawEnd) {
    return { ok: true, start, end: totalSize - 1 };
  }
  const end = Number(rawEnd);
  if (!Number.isSafeInteger(end) || end < start) return { ok: false };
  return { ok: true, start, end: Math.min(end, totalSize - 1) };
}

export function formatTimestampMs(ms: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(ms) ? ms : 0));
  const totalSec = Math.floor(safe / 1000);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  return hours > 0 ? `${String(hours).padStart(2, "0")}:${mm}:${ss}` : `${mm}:${ss}`;
}
