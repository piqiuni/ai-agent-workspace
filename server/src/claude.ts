import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { HostConfig } from "./db.js";
import type {
  SessionReadResult,
  SessionSummary,
  TranscriptItem,
  TranscriptTurn,
} from "./sessions.js";
import { runRemote, runRemoteAsync } from "./rpc/host-connection.js";
import { ensureHostEnabled } from "./hostDisabled.js";

const MAX_SESSIONS = 250;
const MAX_CANDIDATES = 5000;
const MAX_PROJECT_ENTRIES = 2000;
const MAX_SCAN_ENTRIES = 10_000;
const TAIL_BYTES = 128 * 1024;
const MAX_TRANSCRIPT_BYTES = 2 * 1024 * 1024;
const MAX_TRANSCRIPT_TURNS = 50;
const MAX_TRANSCRIPT_ITEMS_PER_TURN = 50;
const MAX_TRANSCRIPT_ITEM_TEXT = 8000;
const MAX_TRANSCRIPT_RECORDS = 20_000;
const CLAUDE_NATIVE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function logClaudeDiagnostic(
  context: string,
  code: string,
  extra: Record<string, unknown> = {},
): void {
  try {
    process.stderr.write(`[claude] ${JSON.stringify({ context, code, ...extra })}\n`);
  } catch {
    /* diagnostics are best-effort */
  }
}

/** Error identity only: messages can embed transcript or home paths. */
function claudeDiagnosticCode(error: unknown): string {
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" || typeof code === "number") return String(code).slice(0, 40);
    const name = (error as { name?: unknown }).name;
    if (typeof name === "string" && name) return name.slice(0, 40);
  }
  return typeof error === "string" ? error.slice(0, 40) : "unknown";
}

function isMissingPathError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "ENOENT";
}

export class ClaudeTranscriptError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "ClaudeTranscriptError";
    this.status = status;
    this.code = code;
  }
}

export function isClaudeNativeId(value: string): boolean {
  return CLAUDE_NATIVE_ID.test(value) && !value.includes("..");
}

export interface ClaudeSessionSummary extends SessionSummary {
  provider: "claude-code";
  nativeId: string;
}

interface ParsedClaudeSession {
  title: string;
  cwd: string | null;
  preview: string | null;
  createdAt: number | null;
  updatedAt: number | null;
}

function timestampOf(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 1e11 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      const record = part as Record<string, unknown>;
      return record.type === "text" && typeof record.text === "string" ? record.text : "";
    })
    .filter(Boolean)
    .join("\n");
}

function clipped(value: string, limit = 240): string {
  return value.replace(/\s+/g, " ").trim().slice(0, limit);
}

export function parseClaudeSessionTail(
  text: string,
  nativeId: string,
  fileUpdatedAt: number,
): ClaudeSessionSummary {
  let cwd: string | null = null;
  let title = "";
  let firstUserText = "";
  let preview = "";
  let createdAt: number | null = null;
  let updatedAt: number | null = null;
  let malformedLines = 0;

  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      /* malformed JSONL lines are reported once per file below */
      malformedLines += 1;
      continue;
    }
    if (typeof entry.cwd === "string" && entry.cwd.trim()) cwd = entry.cwd;
    for (const candidate of [entry.customTitle, entry.slug, entry.title, entry.summary]) {
      if (typeof candidate === "string" && candidate.trim()) {
        title = clipped(candidate, 120);
        break;
      }
    }
    const timestamp = timestampOf(entry.timestamp ?? entry.createdAt ?? entry.created_at);
    if (timestamp !== null) {
      createdAt = createdAt === null ? timestamp : Math.min(createdAt, timestamp);
      updatedAt = updatedAt === null ? timestamp : Math.max(updatedAt, timestamp);
    }
    const message = entry.message && typeof entry.message === "object"
      ? (entry.message as Record<string, unknown>)
      : null;
    const role = String(message?.role ?? entry.type ?? "").toLowerCase();
    if (role !== "user") continue;
    const body = clipped(textOf(message?.content ?? entry.content));
    if (!body) continue;
    if (!firstUserText) firstUserText = body;
    preview = body;
  }

  if (malformedLines > 0) {
    logClaudeDiagnostic("session_tail_parse", "invalid_json", { skipped: malformedLines });
  }
  const resolvedTitle = title || firstUserText || "Claude Code session";
  return {
    id: `claude:${nativeId}`,
    nativeId,
    title: resolvedTitle,
    cwd,
    nativeProjectId: null,
    projectId: null,
    source: "claude-code",
    updatedAt: updatedAt ?? fileUpdatedAt,
    createdAt,
    status: "unknown",
    model: null,
    reasoningEffort: null,
    preview: preview || null,
    liveOwner: null,
    ownership: "linked-readonly",
    rolloutPath: null,
    lastTurnStatus: null,
    provider: "claude-code",
  };
}

function projectsPath(home: string): string {
  const expanded = home === "~" || home.startsWith("~/")
    ? path.join(os.homedir(), home === "~" ? "" : home.slice(2))
    : home;
  return path.basename(expanded).toLowerCase() === "projects"
    ? expanded
    : path.join(expanded, "projects");
}

function readTail(filePath: string): string {
  const fd = fs.openSync(filePath, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    const text = buffer.toString("utf8");
    const firstNewline = text.indexOf("\n");
    return size > length && firstNewline >= 0 ? text.slice(firstNewline + 1) : text;
  } finally {
    fs.closeSync(fd);
  }
}

export function discoverClaudeSessionsFromHome(
  home: string,
  limit = MAX_SESSIONS,
): ClaudeSessionSummary[] {
  const root = projectsPath(home);
  let projects: fs.Dir;
  try {
    projects = fs.opendirSync(root);
  } catch (error) {
    if (!isMissingPathError(error)) {
      logClaudeDiagnostic("session_discovery_root", claudeDiagnosticCode(error));
    }
    return [];
  }

  const candidates: Array<{ path: string; id: string; updatedAt: number }> = [];
  let projectEntries = 0;
  let scannedEntries = 0;
  try {
    while (
      projectEntries < MAX_PROJECT_ENTRIES &&
      scannedEntries < MAX_SCAN_ENTRIES &&
      candidates.length < MAX_CANDIDATES
    ) {
      const project = projects.readSync();
      if (!project) break;
      projectEntries += 1;
      if (!project.isDirectory()) continue;

      let files: fs.Dir;
      try {
        files = fs.opendirSync(path.join(root, project.name));
      } catch (error) {
        logClaudeDiagnostic("session_discovery_project", claudeDiagnosticCode(error));
        continue;
      }
      try {
        while (
          scannedEntries < MAX_SCAN_ENTRIES &&
          candidates.length < MAX_CANDIDATES
        ) {
          const file = files.readSync();
          if (!file) break;
          scannedEntries += 1;
          if (!file.isFile() || !file.name.toLowerCase().endsWith(".jsonl")) continue;
          const nativeId = file.name.slice(0, -".jsonl".length);
          if (!nativeId) continue;
          const absolute = path.join(root, project.name, file.name);
          try {
            candidates.push({
              path: absolute,
              id: nativeId,
              updatedAt: fs.statSync(absolute).mtimeMs,
            });
          } catch (error) {
            /* a session may disappear while the directory is being scanned */
            logClaudeDiagnostic("session_discovery_stat", claudeDiagnosticCode(error));
          }
        }
      } finally {
        files.closeSync();
      }
    }
  } finally {
    projects.closeSync();
  }

  return candidates
    .sort((left, right) => right.updatedAt - left.updatedAt)
    .slice(0, Math.min(Math.max(Math.trunc(limit), 1), MAX_SESSIONS))
    .map(({ path: filePath, id, updatedAt }) => {
      try {
        return parseClaudeSessionTail(readTail(filePath), id, updatedAt);
      } catch (error) {
        logClaudeDiagnostic("session_discovery_read", claudeDiagnosticCode(error));
        return null;
      }
    })
    .filter((session): session is ClaudeSessionSummary => session !== null);
}

const REMOTE_SCAN = String.raw`
import datetime, json, os, sys

def millis(value):
    if isinstance(value, (int, float)) and value > 0:
        return int(value * 1000) if value < 100000000000 else int(value)
    if isinstance(value, str):
        try:
            return int(datetime.datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() * 1000)
        except Exception:
            return None
    return None

def text(value):
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        parts = [str(part.get("text", "")) for part in value if isinstance(part, dict) and part.get("type") == "text"]
        return "\n".join(part for part in parts if part)
    return ""

home = os.path.expanduser(sys.argv[1])
root = home if os.path.basename(home).lower() == "projects" else os.path.join(home, "projects")
rows = []
project_entries = 0
scanned_entries = 0
max_project_entries = 2000
max_scan_entries = 10000
max_candidates = 5000
try:
    with os.scandir(root) as projects:
        for project in projects:
            project_entries += 1
            if project_entries > max_project_entries or scanned_entries >= max_scan_entries or len(rows) >= max_candidates:
                break
            try:
                if not project.is_dir(follow_symlinks=False):
                    continue
                with os.scandir(project.path) as entries:
                    for entry in entries:
                        scanned_entries += 1
                        if scanned_entries > max_scan_entries or len(rows) >= max_candidates:
                            break
                        if not entry.is_file(follow_symlinks=False) or not entry.name.lower().endswith(".jsonl"):
                            continue
                        try:
                            stat = entry.stat(follow_symlinks=False)
                        except OSError:
                            continue
                        rows.append((stat.st_mtime, entry.path, entry.name[:-6]))
            except OSError:
                pass
except OSError:
    pass
rows.sort(reverse=True)
result = []
for mtime, filename, native_id in rows[:250]:
    try:
        with open(filename, "rb") as stream:
            stream.seek(0, os.SEEK_END)
            size = stream.tell()
            stream.seek(max(0, size - 131072))
            raw = stream.read().decode("utf-8", errors="replace")
        lines = raw.splitlines()
        if size > 131072 and lines:
            lines = lines[1:]
        cwd = title = first_user = preview = None
        created = updated = None
        for line in lines:
            try:
                entry = json.loads(line)
            except Exception:
                continue
            if isinstance(entry.get("cwd"), str):
                cwd = entry["cwd"]
            for key in ("customTitle", "slug", "title", "summary"):
                if isinstance(entry.get(key), str) and entry[key].strip():
                    title = " ".join(entry[key].split())[:120]
                    break
            stamp = millis(entry.get("timestamp", entry.get("createdAt", entry.get("created_at"))))
            if stamp:
                created = stamp if created is None else min(created, stamp)
                updated = stamp if updated is None else max(updated, stamp)
            message = entry.get("message") if isinstance(entry.get("message"), dict) else {}
            if str(message.get("role", entry.get("type", ""))).lower() != "user":
                continue
            body = " ".join(text(message.get("content", entry.get("content"))).split())[:240]
            if body:
                first_user = first_user or body
                preview = body
        result.append({
            "id": "claude:" + native_id, "nativeId": native_id,
            "title": title or first_user or "Claude Code session", "cwd": cwd,
            "nativeProjectId": None, "projectId": None, "source": "claude-code",
            "updatedAt": updated or int(mtime * 1000), "createdAt": created,
            "status": "unknown", "model": None, "reasoningEffort": None,
            "preview": preview, "liveOwner": None, "ownership": "linked-readonly",
            "rolloutPath": None, "lastTurnStatus": None, "provider": "claude-code"
        })
    except OSError:
        pass
print(json.dumps({"sessions": result}, ensure_ascii=False))
`;

export async function discoverClaudeSessions(
  config: HostConfig,
  limit = MAX_SESSIONS,
  timeoutMs = 30_000,
): Promise<ClaudeSessionSummary[]> {
  ensureHostEnabled(config);
  const home = config.claudeHome || "~/.claude";
  if (config.kind === "local") {
    const root = home.startsWith("~")
      ? path.join(os.homedir(), home.slice(1).replace(/^[\\/]/, ""))
      : home;
    return discoverClaudeSessionsFromHome(root, limit);
  }
  if (config.kind !== "ssh") {
    throw new Error("Claude Code discovery is available only for local and SSH hosts");
  }
  const result = await runRemoteAsync(
    config,
    ["python3", "-c", REMOTE_SCAN, home],
    timeoutMs,
  );
  if (!result.ok) {
    throw new Error(result.timedOut ? "Claude Code session metadata scan timed out" : "could not scan Claude Code session metadata");
  }
  const parsed = JSON.parse(result.stdout) as { sessions?: unknown[] };
  return (parsed.sessions ?? []).filter(
    (entry): entry is ClaudeSessionSummary =>
      Boolean(entry && typeof entry === "object" && (entry as ClaudeSessionSummary).provider === "claude-code"),
  ).slice(0, Math.min(Math.max(Math.trunc(limit), 1), MAX_SESSIONS));
}

interface ClaudeSessionFile {
  path: string;
  updatedAt: number;
  size: number;
}

function localClaudeHome(home: string): string {
  return home.startsWith("~")
    ? path.join(os.homedir(), home.slice(1).replace(/^[\\/]/, ""))
    : home;
}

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

const REMOTE_FIND = String.raw`
import json, os, sys

home = os.path.expanduser(sys.argv[1])
native = sys.argv[2]
root = home if os.path.basename(home).lower() == "projects" else os.path.join(home, "projects")
wanted = native + ".jsonl"
found = None
scanned = 0
try:
    with os.scandir(root) as projects:
        for project_index, project in enumerate(projects):
            if project_index >= 2000 or scanned >= 10000:
                break
            try:
                if not project.is_dir(follow_symlinks=False):
                    continue
                with os.scandir(project.path) as entries:
                    for entry in entries:
                        scanned += 1
                        if scanned >= 10000:
                            break
                        if entry.name != wanted or not entry.is_file(follow_symlinks=False):
                            continue
                        try:
                            stat = entry.stat(follow_symlinks=False)
                        except OSError:
                            continue
                        found = {"path": entry.path, "updatedAt": int(stat.st_mtime * 1000), "size": stat.st_size}
                        break
                if found:
                    break
            except OSError:
                pass
except OSError:
    pass
print(json.dumps({"found": found}))
`;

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
  return {
    session: summary,
    turns: turns.slice(-Math.min(Math.max(Math.trunc(limit || 20), 1), MAX_TRANSCRIPT_TURNS)),
    nextCursor: null,
    warning: null,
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
