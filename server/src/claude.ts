import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { HostConfig } from "./db.js";
import type { SessionSummary } from "./sessions.js";
import { runRemote } from "./rpc/host-connection.js";
import { ensureHostEnabled } from "./hostDisabled.js";

const MAX_SESSIONS = 250;
const MAX_CANDIDATES = 5000;
const MAX_PROJECT_ENTRIES = 2000;
const MAX_SCAN_ENTRIES = 10_000;
const TAIL_BYTES = 128 * 1024;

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

  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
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
  } catch {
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
      } catch {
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
          } catch {
            /* a session may disappear while the directory is being scanned */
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
      } catch {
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
  const result = runRemote(config, ["python3", "-c", REMOTE_SCAN, home], 30_000);
  if (!result.ok) {
    throw new Error(result.stderr.trim() || "could not scan Claude Code session metadata");
  }
  const parsed = JSON.parse(result.stdout) as { sessions?: unknown[] };
  return (parsed.sessions ?? []).filter(
    (entry): entry is ClaudeSessionSummary =>
      Boolean(entry && typeof entry === "object" && (entry as ClaudeSessionSummary).provider === "claude-code"),
  ).slice(0, Math.min(Math.max(Math.trunc(limit), 1), MAX_SESSIONS));
}
