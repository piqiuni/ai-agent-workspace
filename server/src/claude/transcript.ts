import fs from "node:fs";
import path from "node:path";
import type { HostConfig } from "../db.js";
import type {
  SessionReadResult,
  TranscriptItem,
  TranscriptTurn,
} from "../sessions.js";
import { runRemote } from "../rpc/host-connection.js";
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

function remoteClaudeSessionFile(
  config: HostConfig,
  home: string,
  nativeId: string,
): ClaudeSessionFile | null {
  const result = runRemote(config, ["python3", "-c", REMOTE_FIND, home, nativeId], 30_000);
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

function readRemoteTranscript(
  config: HostConfig,
  file: ClaudeSessionFile,
): { text: string; truncated: boolean } {
  const result = runRemote(
    config,
    ["tail", "-c", String(MAX_TRANSCRIPT_BYTES), "--", file.path],
    30_000,
  );
  if (!result.ok) {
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

function clipTranscriptText(value: string): string {
  const text = value.replace(/\u0000/g, "").trim();
  if (text.length <= MAX_TRANSCRIPT_ITEM_TEXT) return text;
  return `${text.slice(0, MAX_TRANSCRIPT_ITEM_TEXT)}\n[truncated]`;
}

interface ClaudeTranscriptRecord {
  kind: "user" | "assistant";
  text: string;
  timestamp: number | null;
  uuid: string | null;
}

/**
 * Only plain text blocks survive. Tool calls, tool results, thoughts/reasoning,
 * attachments and the raw JSONL record are never projected into the transcript.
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
  const blocks = transcriptTextBlocks(message?.content ?? entry.content);
  if (blocks.length === 0) return null;
  const text = clipTranscriptText(blocks.join("\n"));
  if (!text) return null;
  return {
    kind: role as "user" | "assistant",
    text,
    timestamp: timestampOf(entry.timestamp ?? entry.createdAt ?? entry.created_at),
    uuid: typeof entry.uuid === "string" && entry.uuid ? entry.uuid.slice(0, 128) : null,
  };
}

function transcriptItem(record: ClaudeTranscriptRecord, turnId: string, index: number): TranscriptItem {
  return {
    id: record.uuid ?? `${turnId}:item:${index}`,
    type: record.kind === "user" ? "userMessage" : "agentMessage",
    text: record.text,
    media: [],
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
    current.status = "completed";
  }

  for (const turn of turns) {
    turn.durationMs =
      turn.startedAt && turn.completedAt
        ? Math.max(0, turn.completedAt - turn.startedAt)
        : null;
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
  options: { turns?: number } = {},
): Promise<SessionReadResult> {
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
      : remoteClaudeSessionFile(config, home, nativeId);
  if (!file) {
    throw new ClaudeTranscriptError("Claude Code session not found", 404, "not_found");
  }

  let read: { text: string; truncated: boolean };
  try {
    read =
      config.kind === "local"
        ? readLocalTranscript(file.path)
        : readRemoteTranscript(config, file);
  } catch (error) {
    logClaudeDiagnostic("session_read", claudeDiagnosticCode(error));
    throw new ClaudeTranscriptError(
      "could not read Claude Code session transcript",
      502,
      "upstream_failed",
    );
  }

  const result = parseClaudeTranscript(read.text, nativeId, file.updatedAt, options.turns ?? 20);
  if (read.truncated) result.warning = "transcript is bounded to the most recent 2 MiB";
  if (result.turns.length === 0) result.warning = result.warning ?? "no readable transcript records";
  return result;
}
