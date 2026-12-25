import type { SessionStatus, SessionSummary, TranscriptTurn } from "./types.js";

export type UnifiedSessionProvider =
  | "codex"
  | "claude-code"
  | "agy"
  | "paseo"
  | "direct-model";

export type UnifiedSessionBackend =
  | "codex-rpc"
  | "codex-cache"
  | "claude-transcript"
  | "agy-agent"
  | "agy-acp"
  | "agy-local"
  | "agy-ssh"
  | "paseo-local"
  | "direct-model-sqlite";

export type TranscriptReaderErrorCode =
  | "validation_failed"
  | "not_found"
  | "host_disabled"
  | "host_offline"
  | "provider_disabled"
  | "unsupported_host"
  | "upstream_failed";

export class TranscriptReaderError extends Error {
  constructor(
    readonly code: TranscriptReaderErrorCode,
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "TranscriptReaderError";
  }
}

export interface UnifiedSessionSummary {
  id: string;
  nativeId: string;
  provider: UnifiedSessionProvider;
  hostId: string;
  backend: UnifiedSessionBackend;
  title: string;
  preview: string | null;
  cwd: string | null;
  status: SessionStatus;
  updatedAt: number | null;
  createdAt: number | null;
  model: string | null;
  readOnly: boolean;
  rawSummary?: SessionSummary | null;
}

export interface UnifiedTurnItem {
  id?: string;
  role?: "user" | "assistant" | "system" | "tool";
  type: string;
  text?: string;
  name?: string;
  status?: string;
  output?: string;
  hasMedia?: boolean;
  mediaCount?: number;
}

export interface UnifiedTranscriptTurn {
  id: string;
  status: string;
  startedAt: number | null;
  completedAt: number | null;
  durationMs: number | null;
  timestampApproximate: boolean;
  items: UnifiedTurnItem[];
  error: string | null;
}

export interface UnifiedListOptions {
  hostId: string;
  limit?: number;
  search?: string | null;
  providers?: readonly UnifiedSessionProvider[];
  includePaseo?: boolean;
  includeDirectModel?: boolean;
  includeInternal?: boolean;
  includeEmpty?: boolean;
  signal?: AbortSignal;
}

export interface UnifiedListResult {
  sessions: UnifiedSessionSummary[];
  warnings: string[];
  truncated: boolean;
}

export interface UnifiedReadOptions {
  hostId: string;
  sessionId: string;
  provider?: UnifiedSessionProvider;
  turns?: number;
  fresh?: boolean;
  preferCache?: boolean;
  timelineLimit?: number;
  /** Redact secrets, OS home paths, and absolute paths before returning. */
  redact?: boolean;
  /** Include compact tool output strings (disabled by default for read-only citation safety). */
  includeToolOutput?: boolean;
  maxTextChars?: number;
  maxOutputChars?: number;
  signal?: AbortSignal;
}

export interface UnifiedTranscriptReadResult {
  hostId: string;
  sessionId: string;
  nativeId: string;
  provider: UnifiedSessionProvider;
  backend: UnifiedSessionBackend;
  title: string;
  preview: string | null;
  status: SessionStatus;
  cwd: string | null;
  updatedAt: number | null;
  createdAt: number | null;
  readOnly: boolean;
  turns: UnifiedTranscriptTurn[];
  /** Preserved only when redact !== true for backward-compatible internal callers. */
  rawTurns?: TranscriptTurn[];
  rawSummary?: SessionSummary | null;
  warnings: string[];
  truncated: boolean;
  hasOlder: boolean;
  redacted: boolean;
}

export interface UnifiedTranscriptReader {
  listSessions(userId: string, options: UnifiedListOptions): Promise<UnifiedListResult>;
  readSession(userId: string, options: UnifiedReadOptions): Promise<UnifiedTranscriptReadResult>;
}
