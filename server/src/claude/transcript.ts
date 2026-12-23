import fs from "node:fs";
import path from "node:path";
import type { HostConfig } from "../db.js";
import type {
  MediaRef,
  SessionReadResult,
  TranscriptItem,
  TranscriptTurn,
} from "../sessions.js";
import { imageMediaRefFromBase64 } from "../sessions/imagePayload.js";
import { runRemoteAsync } from "../rpc/host-connection.js";
import { ensureHostEnabled } from "../hostDisabled.js";
import { parseClaudeSessionTail } from "./discovery.js";
import { REMOTE_FIND } from "./remoteScripts.js";
import { extractClaudeUsageFromText } from "./usage.js";
import {
  claudeDiagnosticCode,
  ClaudeTranscriptError,
  isClaudeNativeId,
  isMissingPathError,
  localClaudeHome,
  logClaudeDiagnostic,
  MAX_PROJECT_ENTRIES,
  MAX_SCAN_ENTRIES,
  MAX_TRANSCRIPT_BYTES,
  MAX_TRANSCRIPT_ITEM_TEXT,
  MAX_TRANSCRIPT_ITEMS_PER_TURN,
  MAX_TRANSCRIPT_RECORDS,
  MAX_TRANSCRIPT_TURNS,
  projectsPath,
  timestampOf,
  type ClaudeSessionFile,
} from "./shared.js";

/**
 * Resolve exactly `<nativeId>.jsonl` directly under a `projects/<project>`
 * directory. The caller validates the native ID first, so neither slash nor
 * `..` can enter the path. Symlinks are skipped, matching discovery.
 */
function findClaudeSessionFileFromHome(
  home: string,
  nativeId: string,
): ClaudeSessionFile | null {
  const root = projectsPath(home);
  const wanted = `${nativeId}.jsonl`;
  let projects: fs.Dir;
  try {
    projects = fs.opendirSync(root);
  } catch (error) {
    if (!isMissingPathError(error)) {
      // A missing Claude home is "not found"; any other IO failure is upstream.
      const code = claudeDiagnosticCode(error);
      logClaudeDiagnostic("session_find_root", code);
      throw new ClaudeTranscriptError(
        "could not read Claude Code session directory",
        502,
        "upstream_failed",
      );
    }
    return null;
  }

  let projectEntries = 0;
  let scannedEntries = 0;
  try {
    while (projectEntries < MAX_PROJECT_ENTRIES && scannedEntries < MAX_SCAN_ENTRIES) {
      const project = projects.readSync();
      if (!project) break;
      projectEntries += 1;
      if (!project.isDirectory()) continue;

      let files: fs.Dir;
      try {
        files = fs.opendirSync(path.join(root, project.name));
      } catch (error) {
        logClaudeDiagnostic("session_find_project", claudeDiagnosticCode(error));
        continue;
      }
      try {
        while (scannedEntries < MAX_SCAN_ENTRIES) {
          const file = files.readSync();
          if (!file) break;
          scannedEntries += 1;
          if (file.name !== wanted || !file.isFile()) continue;
          const absolute = path.join(root, project.name, file.name);
          try {
            const stat = fs.statSync(absolute);
            return { path: absolute, updatedAt: stat.mtimeMs, size: stat.size };
          } catch (error) {
            if (!isMissingPathError(error)) {
              const code = claudeDiagnosticCode(error);
              logClaudeDiagnostic("session_find_stat", code);
              throw new ClaudeTranscriptError(
                "could not stat Claude Code session transcript",
                502,
                "upstream_failed",
              );
            }
            return null;
          }
        }
      } finally {
        files.closeSync();
      }
    }
  } finally {
    projects.closeSync();
  }
  return null;
}

async function remoteClaudeSessionFile(
  config: HostConfig,
  home: string,
  nativeId: string,
  signal?: AbortSignal,
  runner: typeof runRemoteAsync = runRemoteAsync,
): Promise<ClaudeSessionFile | null> {
  signal?.throwIfAborted();
  const result = await runner(
    config,
    ["python3", "-c", REMOTE_FIND, home, nativeId],
    30_000,
    10,
    signal,
  );
  signal?.throwIfAborted();
  if (!result.ok) {
    throw new ClaudeTranscriptError(
      "could not locate Claude Code session transcript",
      502,
      "upstream_failed",
    );
  }
  const parsed = JSON.parse(result.stdout) as { found?: unknown };
  const found = parsed.found as Record<string, unknown> | null | undefined;
  if (!found || typeof found.path !== "string") return null;
  return {
    path: found.path,
    updatedAt: Number(found.updatedAt) || 0,
    size: Number(found.size) || 0,
  };
}

function readLocalTranscript(filePath: string): { text: string; truncated: boolean } {
  const fd = fs.openSync(filePath, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, MAX_TRANSCRIPT_BYTES);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    let text = buffer.toString("utf8");
    const truncated = size > length;
    if (truncated) {
      const firstNewline = text.indexOf("\n");
      if (firstNewline >= 0) text = text.slice(firstNewline + 1);
    }
    return { text, truncated };
  } finally {
    fs.closeSync(fd);
  }
}

async function readRemoteTranscript(
  config: HostConfig,
  file: ClaudeSessionFile,
  signal?: AbortSignal,
  runner: typeof runRemoteAsync = runRemoteAsync,
): Promise<{ text: string; truncated: boolean }> {
  signal?.throwIfAborted();
  const result = await runner(
    config,
    ["tail", "-c", String(MAX_TRANSCRIPT_BYTES), "--", file.path],
    30_000,
    10,
    signal,
    {
      stdoutLimitBytes: MAX_TRANSCRIPT_BYTES,
      failOnStdoutOverflow: true,
    },
  );
  signal?.throwIfAborted();
  if (!result.ok || result.stdoutOverflow) {
    throw new ClaudeTranscriptError(
      "could not read Claude Code session transcript",
      502,
      "upstream_failed",
    );
  }
  let text = result.stdout;
  const truncated = file.size > MAX_TRANSCRIPT_BYTES;
  if (truncated) {
    const firstNewline = text.indexOf("\n");
    if (firstNewline >= 0) text = text.slice(firstNewline + 1);
  }
  return { text, truncated };
}

function transcriptTextBlocks(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  const blocks: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      blocks.push(part);
      continue;
    }
    if (!part || typeof part !== "object") continue;
    const record = part as Record<string, unknown>;
    if (record.type === "text" && typeof record.text === "string") blocks.push(record.text);
  }
  return blocks;
}

function transcriptMediaBlocks(content: unknown): MediaRef[] {
  if (!Array.isArray(content)) return [];
  const media: MediaRef[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const record = part as Record<string, unknown>;
    if (record.type !== "image" || !record.source || typeof record.source !== "object") continue;
    const source = record.source as Record<string, unknown>;
    if (source.type !== "base64") continue;
    const mime = typeof source.media_type === "string" ? source.media_type : "";
    const data = typeof source.data === "string" ? source.data : "";
    const ref = imageMediaRefFromBase64(mime, data, `image-${media.length + 1}`);
    if (ref) media.push(ref);
    if (media.length >= 8) break;
  }
  return media;
}

function clipTranscriptText(value: string): string {
  const text = value.replace(/\u0000/g, "").trim();
  if (text.length <= MAX_TRANSCRIPT_ITEM_TEXT) return text;
  return `${text.slice(0, MAX_TRANSCRIPT_ITEM_TEXT)}\n[truncated]`;
}

interface ClaudeTranscriptRecord {
  kind: "user" | "assistant";
  text: string | null;
  media: MediaRef[];
  timestamp: number | null;
  uuid: string | null;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
}

/**
 * Plain text and embedded image blocks survive. Tool calls, tool results,
 * thoughts and the raw JSONL record are never projected into the transcript.
 */
function transcriptRecordFrom(entry: Record<string, unknown>): ClaudeTranscriptRecord | null {
  if (entry.isMeta === true) return null;
  const type = String(entry.type ?? "").toLowerCase();
  if (type !== "user" && type !== "assistant") return null;
  const message =
    entry.message && typeof entry.message === "object"
      ? (entry.message as Record<string, unknown>)
      : null;
  const role = String(message?.role ?? type).toLowerCase();
  if (role !== "user" && role !== "assistant") return null;
  const content = message?.content ?? entry.content;
  const blocks = transcriptTextBlocks(content);
  const media = transcriptMediaBlocks(content);
  if (blocks.length === 0 && media.length === 0) return null;
  const text = blocks.length > 0 ? clipTranscriptText(blocks.join("\n")) || null : null;
  if (!text && media.length === 0) return null;
  const rawUsage =
    role === "assistant" &&
    (message?.usage ?? entry.usage) &&
    typeof (message?.usage ?? entry.usage) === "object"
      ? ((message?.usage ?? entry.usage) as Record<string, unknown>)
      : null;
  const num = (v: unknown): number =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0;
  const inTok = rawUsage
    ? num(rawUsage.input_tokens) +
      num(rawUsage.cache_read_input_tokens) +
      num(rawUsage.cache_creation_input_tokens)
    : 0;
  const cachedTok = rawUsage ? num(rawUsage.cache_read_input_tokens) : 0;
  const outTok = rawUsage ? num(rawUsage.output_tokens) : 0;
  return {
    kind: role as "user" | "assistant",
    text,
    media,
    timestamp: timestampOf(entry.timestamp ?? entry.createdAt ?? entry.created_at),
    uuid: typeof entry.uuid === "string" && entry.uuid ? entry.uuid.slice(0, 128) : null,
    ...(inTok > 0 ? { inputTokens: inTok, cachedInputTokens: cachedTok } : {}),
    ...(outTok > 0 ? { outputTokens: outTok } : {}),
  };
}

function transcriptItem(record: ClaudeTranscriptRecord, turnId: string, index: number): TranscriptItem {
  return {
    id: record.uuid ?? `${turnId}:item:${index}`,
    type: record.kind === "user" ? "userMessage" : "agentMessage",
    text: record.text,
    media: record.media,
    raw: null,
  };
}

/**
 * Claude's JSONL has messages, not Codex turns. A user message opens a turn;
 * following assistant text belongs to that turn until the next user message.
 * Malformed lines and records without plain text are skipped.
 */
export function parseClaudeTranscript(
  text: string,
  nativeId: string,
  updatedAt: number,
  limit: number,
): SessionReadResult {
  const turns: TranscriptTurn[] = [];
  let current: TranscriptTurn | null = null;
  let records = 0;
  let malformedLines = 0;

  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    records += 1;
    if (records > MAX_TRANSCRIPT_RECORDS) break;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      /* malformed JSONL lines are reported once per transcript below */
      malformedLines += 1;
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const record = transcriptRecordFrom(entry);
    if (!record) continue;

    if (record.kind === "user") {
      const id = record.uuid ?? `claude:${nativeId}:turn:${turns.length + 1}`;
      current = {
        id,
        status: "unknown",
        startedAt: record.timestamp,
        completedAt: null,
        durationMs: null,
        items: [transcriptItem(record, id, 1)],
        error: null,
      };
      turns.push(current);
      continue;
    }

    if (!current) {
      const id = record.uuid ?? `claude:${nativeId}:turn:1`;
      current = {
        id,
        status: "unknown",
        startedAt: record.timestamp,
        completedAt: null,
        durationMs: null,
        items: [],
        error: null,
      };
      turns.push(current);
    }
    if (current.items.length < MAX_TRANSCRIPT_ITEMS_PER_TURN) {
      current.items.push(transcriptItem(record, current.id, current.items.length + 1));
    }
    if (!current.startedAt && record.timestamp) current.startedAt = record.timestamp;
    if (record.timestamp) current.completedAt = record.timestamp;
    if (record.inputTokens && record.inputTokens > 0) {
      current.inputTokens = Math.max(current.inputTokens ?? 0, record.inputTokens);
      current.cachedInputTokens = Math.max(
        current.cachedInputTokens ?? 0,
        record.cachedInputTokens ?? 0,
      );
    }
    if (record.outputTokens && record.outputTokens > 0) {
      current.outputTokens = (current.outputTokens ?? 0) + record.outputTokens;
    }
    current.status = "completed";
  }

  for (const turn of turns) {
    turn.durationMs =
      turn.startedAt && turn.completedAt
        ? Math.max(0, turn.completedAt - turn.startedAt)
        : null;
    if (turn.inputTokens && turn.inputTokens > 0 && typeof turn.cachedInputTokens === "number") {
      turn.cacheHitRate = Math.min(
        100,
        Math.round((turn.cachedInputTokens / turn.inputTokens) * 1000) / 10,
      );
    }
    if (turn.outputTokens && turn.outputTokens > 0 && turn.durationMs && turn.durationMs >= 200) {
      const tps = turn.outputTokens / (turn.durationMs / 1000);
      if (Number.isFinite(tps) && tps > 0) {
        turn.tokensPerSecond = Math.round(tps * 10) / 10;
      }
    }
  }

  if (malformedLines > 0) {
    logClaudeDiagnostic("session_transcript_parse", "invalid_json", { skipped: malformedLines });
  }
  const summary = parseClaudeSessionTail(text, nativeId, updatedAt);
  const extracted = extractClaudeUsageFromText(text);
  if (extracted.model && !summary.model) {
    summary.model = extracted.model;
  }
  const boundedLimit = Math.min(Math.max(Math.trunc(limit || 80), 1), MAX_TRANSCRIPT_TURNS);
  return {
    session: summary,
    turns: turns.slice(-boundedLimit),
    nextCursor: null,
    warning: null,
    ...(turns.length > boundedLimit ? { hasOlder: true } : {}),
    ...(extracted.usage ? { usage: extracted.usage } : {}),
  };
}

/**
 * Bounded, read-only transcript for an already discovered Claude Code session.
 * The native ID is validated and the file must exist as `<nativeId>.jsonl` in
 * a Claude projects directory; no caller-supplied path is ever honored.
 */
export async function readClaudeTranscript(
  config: HostConfig,
  nativeId: string,
  options: {
    turns?: number;
    signal?: AbortSignal;
    runRemoteAsync?: typeof runRemoteAsync;
  } = {},
): Promise<SessionReadResult> {
  options.signal?.throwIfAborted();
  ensureHostEnabled(config);
  if (!isClaudeNativeId(nativeId)) {
    throw new ClaudeTranscriptError("Claude Code session ID is invalid", 400, "validation_failed");
  }
  if (config.kind !== "local" && config.kind !== "ssh") {
    throw new ClaudeTranscriptError(
      "Claude Code transcripts are available only for local and SSH hosts",
      409,
      "conflict",
    );
  }

  const home = config.claudeHome || "~/.claude";
  const file =
    config.kind === "local"
      ? findClaudeSessionFileFromHome(localClaudeHome(home), nativeId)
      : await remoteClaudeSessionFile(
          config,
          home,
          nativeId,
          options.signal,
          options.runRemoteAsync,
        );
  options.signal?.throwIfAborted();
  if (!file) {
    throw new ClaudeTranscriptError("Claude Code session not found", 404, "not_found");
  }

  let read: { text: string; truncated: boolean };
  try {
    read =
      config.kind === "local"
        ? (options.signal?.throwIfAborted(), readLocalTranscript(file.path))
        : await readRemoteTranscript(
            config,
            file,
            options.signal,
            options.runRemoteAsync,
          );
    options.signal?.throwIfAborted();
  } catch (error) {
    if (options.signal?.aborted) throw options.signal.reason ?? error;
    logClaudeDiagnostic("session_read", claudeDiagnosticCode(error));
    throw new ClaudeTranscriptError(
      "could not read Claude Code session transcript",
      502,
      "upstream_failed",
    );
  }

  options.signal?.throwIfAborted();
  const result = parseClaudeTranscript(read.text, nativeId, file.updatedAt, options.turns ?? 20);
  if (read.truncated) result.warning = "transcript is bounded to the most recent 2 MiB";
  if (result.turns.length === 0) result.warning = result.warning ?? "no readable transcript records";
  return result;
}
