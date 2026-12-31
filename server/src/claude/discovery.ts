import fs from "node:fs";
import path from "node:path";
import type { HostConfig } from "../db.js";
import { runRemoteAsync } from "../rpc/host-connection.js";
import { ensureHostEnabled } from "../hostDisabled.js";
import { REMOTE_SCAN } from "./remoteScripts.js";
import {
  claudeDiagnosticCode,
  clipped,
  isMissingPathError,
  localClaudeHome,
  logClaudeDiagnostic,
  MAX_CANDIDATES,
  MAX_PROJECT_ENTRIES,
  MAX_SCAN_ENTRIES,
  MAX_SESSIONS,
  projectsPath,
  sanitizeObservedModelName,
  TAIL_BYTES,
  textOf,
  timestampOf,
  type ClaudeSessionSummary,
} from "./shared.js";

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
  let model: string | null = null;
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
    const observedModel = sanitizeObservedModelName(message?.model);
    if (observedModel) {
      model = observedModel;
    }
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
    model,
    reasoningEffort: null,
    preview: preview || null,
    liveOwner: null,
    ownership: "linked-readonly",
    rolloutPath: null,
    lastTurnStatus: null,
    provider: "claude-code",
  };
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

export async function discoverClaudeSessions(
  config: HostConfig,
  limit = MAX_SESSIONS,
  timeoutMs = 30_000,
  signal?: AbortSignal,
): Promise<ClaudeSessionSummary[]> {
  signal?.throwIfAborted();
  ensureHostEnabled(config);
  const home = config.claudeHome || "~/.claude";
  if (config.kind === "local") {
    const sessions = discoverClaudeSessionsFromHome(localClaudeHome(home), limit);
    signal?.throwIfAborted();
    return sessions;
  }
  if (config.kind !== "ssh") {
    throw new Error("Claude Code discovery is available only for local and SSH hosts");
  }
  const result = await runRemoteAsync(
    config,
    ["python3", "-c", REMOTE_SCAN, home],
    timeoutMs,
    10,
    signal,
  );
  signal?.throwIfAborted();
  if (!result.ok) {
    throw new Error(
      result.timedOut
        ? "Claude Code session metadata scan timed out"
        : "could not scan Claude Code session metadata",
    );
  }
  const parsed = JSON.parse(result.stdout) as { sessions?: unknown[] };
  signal?.throwIfAborted();
  return (parsed.sessions ?? []).filter(
    (entry): entry is ClaudeSessionSummary =>
      Boolean(entry && typeof entry === "object" && (entry as ClaudeSessionSummary).provider === "claude-code"),
  ).slice(0, Math.min(Math.max(Math.trunc(limit), 1), MAX_SESSIONS));
}
