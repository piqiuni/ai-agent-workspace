import zlib from "node:zlib";
import { BoundedCache } from "../boundedCache.js";
import type { ProviderId } from "../contracts.js";
import type { HostConfig } from "../db.js";
import {
  runRemoteAsync,
  type RemoteAsyncLimits,
  type RemoteAsyncResult,
} from "../rpc/host-remote-exec.js";
import {
  barePaseoId,
  extractPaseoUnderlyingRef,
  LocalPaseoSessionError,
  PASEO_ID_PREFIX,
  PASEO_SOURCE,
  type LocalPaseoSessionSummary,
} from "./localPaseoSessions.js";
import {
  boundLocalText,
  MAX_LOCAL_TEXT_CHARS,
  nonEmptyStr,
  parseEpochMs,
  recordOf,
} from "./localSessionUtils.js";
import { TOOL_OUTPUT_LIMIT } from "./toolItems.js";
import { isPythonMissingResult, runRemotePython } from "../rpc/windowsSsh.js";
import { sanitizeTitleOrNull } from "./titleSanitize.js";
import type {
  SessionReadResult,
  SessionStatus,
  ToolCallInfo,
  TranscriptItem,
  TranscriptTurn,
} from "./types.js";

const SAFE_AGENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/;
const REMOTE_PASEO_CACHE_TTL_MS = 30_000;
const DEFAULT_DISCOVER_TIMEOUT_MS = 20_000;
const DEFAULT_TRANSCRIPT_TIMEOUT_MS = 25_000;
const REMOTE_DISCOVER_STDOUT_LIMIT = 4 * 1024 * 1024;
const REMOTE_TRANSCRIPT_STDOUT_LIMIT = 2 * 1024 * 1024;
const MAX_TIMELINE_ROWS = 4000;
const MAX_TIMELINE_TEXT_ROWS = 20_000;
const MAX_TIMELINE_TEXT_PER_SEQ = MAX_LOCAL_TEXT_CHARS + 512;

export type RemoteRunnerFn = (
  config: HostConfig,
  command: string[],
  timeoutMs?: number,
  connectTimeoutSeconds?: number,
  signal?: AbortSignal,
  limits?: RemoteAsyncLimits,
) => Promise<RemoteAsyncResult>;

export interface RemotePaseoSnapshot {
  projects: Record<string, unknown>[];
  workspaces: Record<string, unknown>[];
  agents: LocalPaseoSessionSummary[];
}

const EMPTY_SNAPSHOT: RemotePaseoSnapshot = { projects: [], workspaces: [], agents: [] };

const snapshotCache = new BoundedCache<string, { at: number; snapshot: RemotePaseoSnapshot }>({
  maxEntries: 64,
});

export function clearRemotePaseoCache(): void {
  snapshotCache.clear();
}

function sshCacheKey(config: HostConfig): string {
  return JSON.stringify([
    config.sshTarget ?? "",
    config.sshPort ?? 22,
    config.homePath ?? "",
  ]);
}

function isPythonMissing(result: RemoteAsyncResult): boolean {
  return isPythonMissingResult(result);
}

const REMOTE_PASEO_DISCOVER_SCRIPT = String.raw`
import json, os, sys

MAX_META_BYTES = 4 * 1024 * 1024
MAX_AGENT_BYTES = 1024 * 1024
MAX_DIRS = 2000
MAX_SCAN_FILES = 20000
MAX_FILES = 4000

def read_json_records(base_real, rel_path, list_keys):
    target = os.path.join(base_real, rel_path)
    if not os.path.isfile(target) or os.path.islink(target):
        return []
    try:
        real_file = os.path.realpath(target)
        if not real_file.startswith(base_real + os.sep):
            return []
        size = os.path.getsize(real_file)
        if size <= 0 or size > MAX_META_BYTES:
            return []
        with open(real_file, "r", encoding="utf-8-sig", errors="replace") as f:
            parsed = json.load(f)
    except Exception:
        return []
    if isinstance(parsed, list):
        items = parsed
    elif isinstance(parsed, dict):
        items = []
        for k in list_keys:
            if isinstance(parsed.get(k), list):
                items = parsed[k]
                break
    else:
        return []
    return [x for x in items if isinstance(x, dict)]

arg_home = sys.argv[1].strip() if len(sys.argv) > 1 else ""
env_home = os.environ.get("PASEO_HOME")
if env_home:
    base = os.path.expanduser(env_home)
elif arg_home:
    candidate = os.path.join(os.path.expanduser(arg_home), ".paseo")
    base = candidate if os.path.isdir(candidate) else os.path.expanduser("~/.paseo")
else:
    base = os.path.expanduser("~/.paseo")
if not os.path.isdir(base) or os.path.islink(base):
    print(json.dumps({"present": False, "projects": [], "workspaces": [], "agents": []}))
    sys.exit(0)

base_real = os.path.realpath(base)
projects = read_json_records(base_real, os.path.join("projects", "projects.json"), ("projects",))
workspaces = read_json_records(base_real, os.path.join("projects", "workspaces.json"), ("workspaces",))

def real_dir_or_none(value):
    if not isinstance(value, str) or not value.strip():
        return None
    expanded = os.path.expanduser(value.strip())
    if not os.path.isabs(expanded):
        return None
    try:
        real = os.path.realpath(expanded)
        return real if os.path.isdir(real) else None
    except Exception:
        return None

def worktree_is_main_repo(real_dir):
    if not real_dir:
        return None
    git_entry = os.path.join(real_dir, ".git")
    try:
        if os.path.isdir(git_entry):
            return True
        if os.path.isfile(git_entry):
            with open(git_entry, "r", encoding="utf-8", errors="ignore") as f:
                content = f.read(512).strip()
            if content.startswith("gitdir:"):
                return False
    except Exception:
        pass
    return None

for proj in projects:
    raw_root = proj.get("rootPath") or proj.get("cwd") or proj.get("path")
    real_root = real_dir_or_none(raw_root)
    if real_root:
        proj["_realRootPath"] = real_root

for ws in workspaces:
    real_cwd = real_dir_or_none(ws.get("cwd") or ws.get("rootPath") or ws.get("path"))
    real_wt = real_dir_or_none(ws.get("worktreeRoot"))
    real_main = real_dir_or_none(ws.get("mainRepoRoot") or ws.get("repoRoot") or ws.get("projectRoot"))
    if real_cwd:
        ws["_realCwd"] = real_cwd
    if real_wt:
        ws["_realWorktreeRoot"] = real_wt
        flag = worktree_is_main_repo(real_wt)
        if flag is not None:
            ws["_worktreeIsMainRepo"] = flag
    elif real_cwd:
        flag = worktree_is_main_repo(real_cwd)
        if flag is not None:
            ws["_worktreeIsMainRepo"] = flag
    if real_main:
        ws["_realMainRepoRoot"] = real_main

agents = []
agents_root = os.path.join(base_real, "agents")
if os.path.isdir(agents_root) and not os.path.islink(agents_root):
    agents_real = os.path.realpath(agents_root)
    if agents_real.startswith(base_real + os.sep):
        scanned_dirs = 0
        scanned_files = 0
        candidates = []
        try:
            with os.scandir(agents_real) as outer:
                for cwd_entry in outer:
                    if scanned_dirs >= MAX_DIRS or scanned_files >= MAX_SCAN_FILES:
                        break
                    scanned_dirs += 1
                    try:
                        if cwd_entry.is_symlink() or not cwd_entry.is_dir(follow_symlinks=False):
                            continue
                        with os.scandir(cwd_entry.path) as inner:
                            for file_entry in inner:
                                if scanned_files >= MAX_SCAN_FILES:
                                    break
                                scanned_files += 1
                                try:
                                    if (
                                        file_entry.is_symlink()
                                        or not file_entry.is_file(follow_symlinks=False)
                                        or not file_entry.name.lower().endswith(".json")
                                    ):
                                        continue
                                    real_file = os.path.realpath(file_entry.path)
                                    if not real_file.startswith(agents_real + os.sep):
                                        continue
                                    st = os.stat(real_file)
                                    if st.st_size <= 0 or st.st_size > MAX_AGENT_BYTES:
                                        continue
                                    candidates.append((int(st.st_mtime * 1000), real_file))
                                except Exception:
                                    continue
                    except Exception:
                        continue
        except OSError:
            pass
        candidates.sort(key=lambda item: item[0], reverse=True)
        for mtime_ms, real_file in candidates[:MAX_FILES]:
            try:
                with open(real_file, "r", encoding="utf-8-sig", errors="replace") as f:
                    data = json.load(f)
                if isinstance(data, dict) and data.get("internal") is not True:
                    agents.append({"_mtimeMs": mtime_ms, "data": data})
            except Exception:
                continue

print(json.dumps({
    "present": True,
    "projects": projects,
    "workspaces": workspaces,
    "agents": agents,
}, ensure_ascii=False))
`;

const REMOTE_PASEO_READ_SCRIPT = String.raw`
import base64, json, os, sqlite3, sys, urllib.parse, zlib

agent_id = sys.argv[1]
max_rows = max(1, min(int(sys.argv[2] or "4000"), 8000))
max_text_rows = max(1, min(int(sys.argv[3] or "20000"), 40000))
arg_home = sys.argv[4].strip() if len(sys.argv) > 4 else ""

env_home = os.environ.get("PASEO_HOME")
if env_home:
    base = os.path.expanduser(env_home)
elif arg_home:
    candidate = os.path.join(os.path.expanduser(arg_home), ".paseo")
    base = candidate if os.path.isdir(candidate) else os.path.expanduser("~/.paseo")
else:
    base = os.path.expanduser("~/.paseo")
if not os.path.isdir(base) or os.path.islink(base):
    print(json.dumps({"found": False}))
    sys.exit(0)

base_real = os.path.realpath(base)
metadata = None
agents_root = os.path.join(base_real, "agents")
if os.path.isdir(agents_root) and not os.path.islink(agents_root):
    agents_real = os.path.realpath(agents_root)
    if agents_real.startswith(base_real + os.sep):
        scanned = 0
        try:
            with os.scandir(agents_real) as outer:
                for cwd_entry in outer:
                    if metadata is not None or scanned >= 4000:
                        break
                    if cwd_entry.is_symlink() or not cwd_entry.is_dir(follow_symlinks=False):
                        continue
                    try:
                        with os.scandir(cwd_entry.path) as inner:
                            for file_entry in inner:
                                if scanned >= 4000:
                                    break
                                scanned += 1
                                if (
                                    file_entry.is_symlink()
                                    or not file_entry.is_file(follow_symlinks=False)
                                    or not file_entry.name.lower().endswith(".json")
                                ):
                                    continue
                                if agent_id not in file_entry.name:
                                    continue
                                try:
                                    real_file = os.path.realpath(file_entry.path)
                                    if not real_file.startswith(agents_real + os.sep):
                                        continue
                                    st = os.stat(real_file)
                                    if st.st_size <= 0 or st.st_size > 1024 * 1024:
                                        continue
                                    with open(real_file, "r", encoding="utf-8-sig", errors="replace") as f:
                                        data = json.load(f)
                                    if isinstance(data, dict) and data.get("id") == agent_id:
                                        metadata = {"_mtimeMs": int(st.st_mtime * 1000), "data": data}
                                        break
                                except Exception:
                                    continue
                    except Exception:
                        continue
        except OSError:
            pass

rows = []
text_rows = []
truncated = False
version = None
db_present = False
db_path = os.path.join(base_real, "paseo.db")
if os.path.isfile(db_path) and not os.path.islink(db_path):
    db_real = os.path.realpath(db_path)
    if db_real.startswith(base_real + os.sep):
        try:
            st = os.stat(db_real)
            version = f"{int(st.st_mtime * 1000)}:{st.st_size}"
            db_uri = f"file:{urllib.parse.quote(db_real)}?mode=ro"
            conn = sqlite3.connect(db_uri, uri=True, timeout=2.0)
            db_present = True
            cur = conn.cursor()
            scope = cur.execute(
                "SELECT id FROM timeline_scopes WHERE agent_id = ? AND subagent_id IS NULL ORDER BY id DESC LIMIT 1",
                (agent_id,),
            ).fetchone()
            if scope:
                scope_id = scope[0]
                desc_rows = cur.execute(
                    "SELECT seq_start, item_type, turn_id, row FROM timeline_rows WHERE scope_id = ? AND retired_by IS NULL ORDER BY seq_start DESC LIMIT ?",
                    (scope_id, max_rows + 1),
                ).fetchall()
                if len(desc_rows) > max_rows:
                    truncated = True
                    desc_rows = desc_rows[:max_rows]
                for r in reversed(desc_rows):
                    rows.append({
                        "seqStart": int(r[0] or 0),
                        "itemType": str(r[1] or ""),
                        "turnId": None if r[2] is None else str(r[2]),
                        "rowJson": str(r[3] or ""),
                    })
                min_seq = rows[0]["seqStart"] if rows else 0
                try:
                    for tr in cur.execute(
                        "SELECT seq_start, text_json FROM timeline_text WHERE scope_id = ? AND seq_start >= ? ORDER BY seq_start ASC, seq ASC LIMIT ?",
                        (scope_id, min_seq, max_text_rows),
                    ):
                        text_rows.append([int(tr[0] or 0), str(tr[1] or "")])
                except Exception:
                    pass
            conn.close()
        except Exception:
            pass

if metadata is None and len(rows) == 0:
    print(json.dumps({"found": False}))
    sys.exit(0)

payload_raw = json.dumps({"rows": rows, "textRows": text_rows}, ensure_ascii=False).encode("utf-8")
while True:
    compressed = base64.b64encode(zlib.compress(payload_raw, 6)).decode("ascii")
    if len(compressed) <= 360000 or len(rows) <= 1:
        break
    rows = rows[max(1, len(rows) // 3):]
    payload_raw = json.dumps({"rows": rows, "textRows": text_rows}, ensure_ascii=False).encode("utf-8")

print(json.dumps({
    "found": True,
    "dbPresent": db_present,
    "truncated": truncated,
    "version": version,
    "metadata": metadata,
    "payloadGz": compressed,
}, ensure_ascii=False))
`;

function mapPaseoProvider(rawProvider: unknown): { provider: ProviderId; paseoProvider: string } {
  const raw = nonEmptyStr(rawProvider)?.toLowerCase() ?? "codex";
  if (raw === "antigravity" || raw === "agy") return { provider: "agy", paseoProvider: raw };
  if (raw === "claude" || raw === "claude-code" || raw === "anthropic") {
    return { provider: "claude-code", paseoProvider: raw };
  }
  return { provider: "codex", paseoProvider: raw };
}

function mapPaseoStatus(rawStatus: unknown): SessionStatus {
  const raw = nonEmptyStr(rawStatus)?.toLowerCase() ?? "";
  if (/running|active|in_?progress/.test(raw)) return "running";
  if (/wait|attention|pending/.test(raw)) return "waiting";
  if (/error|fail/.test(raw)) return "error";
  if (/closed|idle|completed|stopped|archived/.test(raw)) return "idle";
  return "unknown";
}

function parseRemoteAgentRecord(entry: unknown): LocalPaseoSessionSummary | null {
  const rec = recordOf(entry);
  const data = recordOf(rec?.data) ?? rec;
  if (!data || data.internal === true) return null;
  const agentId = nonEmptyStr(data.id);
  if (!agentId || !SAFE_AGENT_ID_RE.test(agentId) || agentId.includes("..")) return null;

  const mtimeMs = typeof rec?._mtimeMs === "number" && Number.isFinite(rec._mtimeMs)
    ? Math.round(rec._mtimeMs)
    : Date.now();
  const { provider, paseoProvider } = mapPaseoProvider(data.provider);
  const { underlyingProvider, underlyingSessionId } = extractPaseoUnderlyingRef(data);
  const config = recordOf(data.config);
  const runtimeInfo = recordOf(data.runtimeInfo);
  const persistenceMeta = recordOf(recordOf(data.persistence)?.metadata);
  const cwd = nonEmptyStr(data.cwd) ?? nonEmptyStr(persistenceMeta?.cwd);
  const title = sanitizeTitleOrNull(nonEmptyStr(data.title), 140) ?? `Paseo · ${agentId.slice(0, 8)}`;
  const createdAt = parseEpochMs(data.createdAt) ?? mtimeMs;
  const updatedAt = parseEpochMs(data.lastActivityAt) ?? parseEpochMs(data.updatedAt) ?? createdAt;
  const archivedAt = parseEpochMs(data.archivedAt);
  const archived = archivedAt !== null || Boolean(data.archivedAt);
  const paseoWorkspaceId = nonEmptyStr(data.workspaceId);
  const sessionId = `${PASEO_ID_PREFIX}${agentId}`;

  return {
    id: sessionId,
    agentId,
    paseoWorkspaceId,
    nativeId: sessionId,
    provider,
    paseoProvider,
    underlyingProvider,
    underlyingSessionId,
    title: title.slice(0, 140),
    cwd,
    nativeProjectId: null,
    projectId: null,
    source: PASEO_SOURCE,
    updatedAt,
    createdAt,
    status: mapPaseoStatus(data.lastStatus),
    model: nonEmptyStr(config?.model) ?? nonEmptyStr(runtimeInfo?.model),
    reasoningEffort: nonEmptyStr(config?.thinkingOptionId) ?? nonEmptyStr(runtimeInfo?.thinkingOptionId),
    preview: title.slice(0, 180),
    liveOwner: null,
    ownership: "linked-readonly",
    rolloutPath: null,
    archived,
    archivedAt,
  };
}

function asRecordArray(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Record<string, unknown> => Boolean(recordOf(item)));
}

/**
 * Fetches `~/.paseo/projects/{projects,workspaces}.json` and `~/.paseo/agents/*\/*.json`
 * from an SSH host in a single read-only round-trip with a 30s BoundedCache.
 * Returns empty snapshot gracefully when `~/.paseo` or `python3` is absent.
 */
export async function fetchRemotePaseoSnapshot(
  config: HostConfig,
  options: {
    fresh?: boolean;
    timeoutMs?: number;
    runRemoteAsync?: RemoteRunnerFn;
    signal?: AbortSignal;
    now?: number;
  } = {},
): Promise<RemotePaseoSnapshot> {
  options.signal?.throwIfAborted();
  if (config.kind !== "ssh") return EMPTY_SNAPSHOT;
  const now = options.now ?? Date.now();
  const key = sshCacheKey(config);
  if (!options.fresh) {
    const cached = snapshotCache.get(key);
    if (cached && now - cached.at >= 0 && now - cached.at < REMOTE_PASEO_CACHE_TTL_MS) {
      return cached.snapshot;
    }
  }

  const runner = options.runRemoteAsync ?? runRemoteAsync;
  const result = await runRemotePython(
    config,
    runner,
    REMOTE_PASEO_DISCOVER_SCRIPT,
    [config.homePath || ""],
    { timeoutMs: options.timeoutMs ?? DEFAULT_DISCOVER_TIMEOUT_MS, signal: options.signal, limits: { stdoutLimitBytes: REMOTE_DISCOVER_STDOUT_LIMIT } },
  );
  options.signal?.throwIfAborted();
  if (!result.ok) {
    if (isPythonMissing(result)) {
      return EMPTY_SNAPSHOT;
    }
    throw new Error(
      result.timedOut
        ? "Remote Paseo discovery timed out"
        : result.stderr.trim() || "Remote Paseo discovery failed",
    );
  }

  const rawText = result.stdout.trim();
  if (!rawText) return EMPTY_SNAPSHOT;
  const parsed = recordOf(JSON.parse(rawText) as unknown);
  if (!parsed || parsed.present === false) {
    snapshotCache.set(key, { at: now, snapshot: EMPTY_SNAPSHOT });
    return EMPTY_SNAPSHOT;
  }

  const found = new Map<string, LocalPaseoSessionSummary>();
  if (Array.isArray(parsed.agents)) {
    for (const rawAgent of parsed.agents) {
      const summary = parseRemoteAgentRecord(rawAgent);
      if (!summary) continue;
      const existing = found.get(summary.agentId);
      if (!existing || (summary.updatedAt ?? 0) > (existing.updatedAt ?? 0)) {
        found.set(summary.agentId, summary);
      }
    }
  }

  const snapshot: RemotePaseoSnapshot = {
    projects: asRecordArray(parsed.projects),
    workspaces: asRecordArray(parsed.workspaces),
    agents: [...found.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)),
  };
  snapshotCache.set(key, { at: now, snapshot });
  return snapshot;
}

function mapToolCallItem(seqStart: number, item: Record<string, unknown>): TranscriptItem {
  const detail = recordOf(item.detail);
  const detailType = nonEmptyStr(detail?.type)?.toLowerCase() ?? "";
  const name = nonEmptyStr(item.name) ?? nonEmptyStr(detail?.toolName) ?? "tool";
  const callId = nonEmptyStr(item.callId ?? item.call_id) ?? `paseo-call-${seqStart}`;
  const status = nonEmptyStr(item.status) ?? "completed";
  const errorStr = typeof item.error === "string"
    ? item.error
    : item.error && typeof item.error === "object"
      ? JSON.stringify(item.error)
      : null;
  const command = nonEmptyStr(detail?.command);
  const cwd = nonEmptyStr(detail?.cwd);
  const rawOutput = typeof detail?.output === "string"
    ? detail.output
    : detail?.output != null
      ? JSON.stringify(detail.output, null, 2)
      : "";
  const boundedOut = boundLocalText(rawOutput, TOOL_OUTPUT_LIMIT);
  const argsPayload =
    detailType === "shell" ? { command, cwd }
      : detailType === "read" || detailType === "write" || detailType === "edit"
        ? { filePath: detail?.filePath ?? null }
        : detailType === "search"
          ? { query: detail?.query ?? null }
          : detail?.input ?? detail ?? null;
  const argsText = boundLocalText(argsPayload ? JSON.stringify(argsPayload, null, 2) : "", TOOL_OUTPUT_LIMIT);
  const exitCode = typeof detail?.exitCode === "number" && Number.isFinite(detail.exitCode)
    ? detail.exitCode
    : null;
  const itemType = detailType === "shell" && command
    ? "commandExecution"
    : detailType === "search"
      ? "webSearchCall"
      : "functionCall";

  const tool: ToolCallInfo = {
    type: itemType, name, namespace: null, callId, status, arguments: argsPayload,
    argumentsText: argsText.text || null, command, cwd, exitCode, durationMs: null,
    output: boundedOut.text || null, stdout: boundedOut.text || null, stderr: null,
    error: errorStr, tools: null, truncated: boundedOut.truncated || argsText.truncated,
  };
  return {
    id: `paseo-${seqStart}-${callId}`,
    type: itemType,
    text: command ?? nonEmptyStr(detail?.query) ?? nonEmptyStr(detail?.filePath) ?? name,
    media: [],
    tool,
    raw: itemType === "commandExecution"
      ? { id: callId, type: itemType, command, cwd, output: boundedOut.text, exitCode }
      : item,
  };
}

/**
 * On-demand read-only sqlite3 transcript reader for `paseo:<agentId>` on SSH hosts.
 * Opens remote `~/.paseo/paseo.db` in `?mode=ro` via Python's built-in sqlite3 module.
 */
export async function readRemotePaseoSessionTranscript(
  config: HostConfig,
  rawSessionId: string,
  options: {
    turns?: number;
    timeoutMs?: number;
    runRemoteAsync?: RemoteRunnerFn;
    signal?: AbortSignal;
  } = {},
): Promise<(SessionReadResult & { session: LocalPaseoSessionSummary }) | null> {
  options.signal?.throwIfAborted();
  if (config.kind !== "ssh") return null;
  const agentId = barePaseoId(rawSessionId);
  const runner = options.runRemoteAsync ?? runRemoteAsync;
  const result = await runRemotePython(
    config,
    runner,
    REMOTE_PASEO_READ_SCRIPT,
    [agentId, String(MAX_TIMELINE_ROWS), String(MAX_TIMELINE_TEXT_ROWS), config.homePath || ""],
    {
      timeoutMs: options.timeoutMs ?? DEFAULT_TRANSCRIPT_TIMEOUT_MS,
      signal: options.signal,
      limits: { stdoutLimitBytes: REMOTE_TRANSCRIPT_STDOUT_LIMIT, failOnStdoutOverflow: true },
    },
  );
  options.signal?.throwIfAborted();
  if (!result.ok || result.stdoutOverflow) {
    if (isPythonMissing(result)) return null;
    if (result.stdoutOverflow) {
      throw new LocalPaseoSessionError(
        "Remote Paseo transcript exceeded the 2 MiB output limit",
        502,
        "upstream_failed",
      );
    }
    throw new Error(
      result.timedOut
        ? "Remote Paseo transcript read timed out"
        : result.stderr.trim() || "Remote Paseo transcript read failed",
    );
  }

  const rawText = result.stdout.trim();
  if (!rawText) return null;
  const payload = recordOf(JSON.parse(rawText) as unknown);
  if (!payload || payload.found !== true) return null;

  let rows: Array<{ seqStart: number; itemType: string; turnId: string | null; rowJson: string }> = [];
  const textBySeq = new Map<number, string>();
  const appendTextPiece = (seq: number, rawPiece: unknown): void => {
    const existing = textBySeq.get(seq) ?? "";
    if (existing.length >= MAX_TIMELINE_TEXT_PER_SEQ) return;
    let piece = "";
    try {
      const decoded = JSON.parse(String(rawPiece)) as unknown;
      piece = typeof decoded === "string" ? decoded : String(decoded ?? "");
    } catch {
      piece = String(rawPiece ?? "");
    }
    if (!piece) return;
    const remaining = MAX_TIMELINE_TEXT_PER_SEQ - existing.length;
    textBySeq.set(seq, existing + (piece.length > remaining ? piece.slice(0, remaining) : piece));
  };

  let decodedData: Record<string, unknown> | null = payload;
  if (typeof payload.payloadGz === "string" && payload.payloadGz) {
    decodedData = recordOf(
      JSON.parse(zlib.inflateSync(Buffer.from(payload.payloadGz, "base64")).toString("utf8")) as unknown,
    );
  }
  if (decodedData && Array.isArray(decodedData.rows)) {
    rows = decodedData.rows
      .map((entry) => recordOf(entry))
      .filter((entry): entry is Record<string, unknown> => entry !== null)
      .map((entry) => ({
        seqStart: Number(entry.seqStart ?? 0),
        itemType: String(entry.itemType ?? ""),
        turnId: entry.turnId == null ? null : String(entry.turnId),
        rowJson: String(entry.rowJson ?? ""),
      }));
  }
  if (decodedData && Array.isArray(decodedData.textRows)) {
    for (const pair of decodedData.textRows) {
      if (Array.isArray(pair) && pair.length >= 2) {
        appendTextPiece(Number(pair[0] ?? 0), pair[1]);
      }
    }
  }

  const metadata = parseRemoteAgentRecord(payload.metadata);
  const session: LocalPaseoSessionSummary = metadata ?? {
    id: `${PASEO_ID_PREFIX}${agentId}`, agentId, nativeId: `${PASEO_ID_PREFIX}${agentId}`,
    provider: "codex", paseoProvider: "codex", underlyingProvider: "codex", underlyingSessionId: null,
    title: `Paseo · ${agentId.slice(0, 8)}`,
    cwd: null, nativeProjectId: null, projectId: null, source: PASEO_SOURCE,
    updatedAt: null, createdAt: null, status: "idle", model: null, reasoningEffort: null,
    preview: null, liveOwner: null, ownership: "linked-readonly", rolloutPath: null,
  };

  const turns: TranscriptTurn[] = [];
  let currentTurn: TranscriptTurn | null = null;
  const ensureTurn = (seqStart: number, ts: number | null, turnId: string | null): TranscriptTurn => {
    if (currentTurn) return currentTurn;
    currentTurn = {
      id: turnId || `paseo-turn-${turns.length + 1}-${seqStart}`,
      status: "completed",
      startedAt: ts,
      completedAt: ts,
      durationMs: null,
      items: [],
      error: null,
    };
    turns.push(currentTurn);
    return currentTurn;
  };

  for (const row of rows) {
    let parsedRow: Record<string, unknown> | null = null;
    try { parsedRow = recordOf(JSON.parse(row.rowJson) as unknown); } catch { continue; }
    const item = recordOf(parsedRow?.item);
    if (!parsedRow || !item) continue;
    const itemType = nonEmptyStr(item.type) ?? row.itemType;
    const ts = parseEpochMs(parsedRow.timestamp);
    const inlineText = typeof item.text === "string" ? item.text : "";
    const joinedText = inlineText.length > 0 ? inlineText : (textBySeq.get(row.seqStart) ?? "");

    if (itemType === "user_message") {
      const text = boundLocalText(joinedText.trim(), MAX_LOCAL_TEXT_CHARS).text;
      if (!text) continue;
      currentTurn = {
        id: row.turnId || `paseo-turn-${turns.length + 1}-${row.seqStart}`,
        status: "completed",
        startedAt: ts,
        completedAt: ts,
        durationMs: null,
        error: null,
        items: [{ id: `paseo-${row.seqStart}-user`, type: "userMessage", text, media: [], raw: item }],
      };
      turns.push(currentTurn);
      continue;
    }

    const turn = ensureTurn(row.seqStart, ts, row.turnId);
    if (ts !== null) {
      if (turn.startedAt === null) turn.startedAt = ts;
      turn.completedAt = ts;
      turn.durationMs = turn.startedAt !== null ? Math.max(0, ts - turn.startedAt) : null;
    }
    if (itemType === "assistant_message" && joinedText.trim()) {
      turn.items.push({
        id: `paseo-${row.seqStart}-assistant`,
        type: "agentMessage",
        text: boundLocalText(joinedText, MAX_LOCAL_TEXT_CHARS).text,
        media: [],
        raw: item,
      });
    } else if (itemType === "reasoning" && joinedText.trim()) {
      turn.items.push({
        id: `paseo-${row.seqStart}-reasoning`,
        type: "reasoning",
        text: boundLocalText(joinedText, MAX_LOCAL_TEXT_CHARS).text,
        media: [],
        raw: item,
      });
    } else if (itemType === "tool_call") {
      turn.items.push(mapToolCallItem(row.seqStart, item));
    }
  }

  const turnLimit = Math.min(Math.max(Number(options.turns ?? 80) || 80, 1), 200);
  return {
    session,
    turns: turns.slice(-turnLimit),
    nextCursor: null,
    warning: payload.dbPresent === false
      ? "Paseo timeline database is unavailable"
      : payload.truncated === true
        ? `Showing latest ${MAX_TIMELINE_ROWS} timeline rows (older rows omitted)`
        : null,
    version: typeof payload.version === "string" ? payload.version : undefined,
    usage: null,
  };
}
