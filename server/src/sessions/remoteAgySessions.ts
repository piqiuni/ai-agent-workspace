import zlib from "node:zlib";
import { BoundedCache } from "../boundedCache.js";
import type { HostConfig } from "../db.js";
import {
  runRemoteAsync,
  type RemoteAsyncLimits,
  type RemoteAsyncResult,
} from "../rpc/host-remote-exec.js";
import { isPythonMissingResult, runRemotePython } from "../rpc/windowsSsh.js";
import { sanitizeUsageText } from "../usage/pricing.js";
import { recordSpeedEvent } from "../usage/speedTracker.js";
import {
  isLocalAgyHubTurnActive,
  isWithinLocalAgyHubGraceWindow,
} from "./localAgySessions.js";
import {
  applyLocalAgyTranscriptLine,
  buildLocalAgyReadResult,
  createLocalAgyTranscriptState,
} from "./localAgyTranscript.js";
import type { AgySummaryDbRow } from "./localSessionUtils.js";
import type { SessionExternalActivityEvidence } from "./ownershipEvidence.js";
import type { SessionReadResult, SessionSummary } from "./types.js";

export const REMOTE_SSH_AGY_SOURCE = "agy-remote-ssh";
export const REMOTE_AGY_ACTIVE_WINDOW_MS = 10_000;
export const REMOTE_AGY_ACTIVE_POLL_MS = 3_000;
export const REMOTE_AGY_IDLE_POLL_MS = 8_000;

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/;
const MAX_CONVERSATIONS = 200;
const DISCOVERY_CACHE_TTL_MS = 10_000;
const DEFAULT_DISCOVERY_TIMEOUT_MS = 18_000;
const DEFAULT_TRANSCRIPT_TIMEOUT_MS = 25_000;
const REMOTE_TRANSCRIPT_OUTPUT_LIMIT_BYTES = 2 * 1024 * 1024;

export type RemoteRunnerFn = (
  config: HostConfig,
  command: string[],
  timeoutMs?: number,
  connectTimeoutSeconds?: number,
  signal?: AbortSignal,
  limits?: RemoteAsyncLimits,
) => Promise<RemoteAsyncResult>;

export interface RemoteAgySessionSummary extends SessionSummary {
  provider: "agy";
  conversationId: string;
  nativeId: string;
  archived: boolean;
  internal: boolean;
  externalBusy: boolean;
  canDirectResume: false;
}

interface RemoteAgyObservedState {
  size: number;
  mtimeMs: number;
  lastGrowthAt: number | null;
}

const discoveryCache = new BoundedCache<string, { at: number; items: RemoteAgySessionSummary[] }>({
  maxEntries: 64,
});
const observedGrowthCache = new BoundedCache<string, RemoteAgyObservedState>({
  maxEntries: 512,
});

export function clearRemoteAgyDiscoveryCache(): void {
  discoveryCache.clear();
  observedGrowthCache.clear();
}

export function evaluateRemoteAgyRuntimeActivity(options: {
  fileMtimeMs: number;
  fileSize?: number;
  hasOpenTurn: boolean;
  serverNowMs?: number | null;
  previous?: RemoteAgyObservedState | null;
  hubOwnedOrGrace?: boolean;
  now?: number;
}): {
  status: "running" | "idle";
  liveOwner: "external" | null;
  externalBusy: boolean;
  externalActivity: SessionExternalActivityEvidence | null;
  nextObserved: RemoteAgyObservedState;
} {
  const localNow = options.now ?? Date.now();
  const refNow =
    typeof options.serverNowMs === "number" && Number.isFinite(options.serverNowMs) && options.serverNowMs > 0
      ? options.serverNowMs
      : localNow;
  const size = typeof options.fileSize === "number" && Number.isFinite(options.fileSize) && options.fileSize >= 0
    ? options.fileSize
    : 0;
  const prev = options.previous ?? null;
  if (options.hubOwnedOrGrace === true) {
    return {
      status: "idle",
      liveOwner: null,
      externalBusy: false,
      externalActivity: null,
      nextObserved: {
        size: size || (prev?.size ?? 0),
        mtimeMs: options.fileMtimeMs,
        lastGrowthAt: null,
      },
    };
  }
  const grew =
    prev !== null &&
    ((size > 0 && prev.size > 0 && size > prev.size) || options.fileMtimeMs > prev.mtimeMs);
  const lastGrowthAt = grew ? localNow : (prev?.lastGrowthAt ?? null);
  const recentGrowth =
    lastGrowthAt !== null && localNow - lastGrowthAt >= 0 && localNow - lastGrowthAt < REMOTE_AGY_ACTIVE_WINDOW_MS;
  const ageMs = refNow - options.fileMtimeMs;
  const recentMtime = ageMs >= -5_000 && ageMs < REMOTE_AGY_ACTIVE_WINDOW_MS;
  const isRunning = recentGrowth || (recentMtime && options.hasOpenTurn);
  const nextObserved: RemoteAgyObservedState = {
    size: size || (prev?.size ?? 0),
    mtimeMs: options.fileMtimeMs,
    lastGrowthAt,
  };
  if (isRunning) {
    const observedAt = recentGrowth && lastGrowthAt !== null ? lastGrowthAt : localNow;
    return {
      status: "running",
      liveOwner: "external",
      externalBusy: true,
      externalActivity: {
        source: "agy-transcript",
        observedAt,
        expiresAt: observedAt + REMOTE_AGY_ACTIVE_WINDOW_MS,
      },
      nextObserved,
    };
  }
  return {
    status: "idle",
    liveOwner: null,
    externalBusy: false,
    externalActivity: null,
    nextObserved,
  };
}

export function recordRemoteAgySpeedEvent(params: {
  userId: string;
  hostId: string;
  hostName: string;
  sessionId: string;
  snapshot: { session: Record<string, unknown>; usage?: unknown };
  isInitial: boolean;
}): void {
  const usage = params.snapshot.usage as Record<string, unknown> | null | undefined;
  const sessionObj = params.snapshot.session;
  const outputTokens = typeof usage?.outputTokens === "number" ? usage.outputTokens : null;
  const totalTokens = typeof usage?.totalTokens === "number" ? usage.totalTokens : null;
  const model =
    (typeof usage?.model === "string" ? usage.model : null) ??
    (typeof sessionObj.model === "string" ? sessionObj.model : null);
  const isRunning = sessionObj.status === "running";
  recordSpeedEvent({
    userId: params.userId,
    hostId: params.hostId,
    hostName: params.hostName,
    provider: "agy",
    sessionId: params.sessionId,
    model,
    cumulativeOutputTokens: outputTokens,
    cumulativeTotalTokens: totalTokens,
    ...(params.isInitial ? { seedBaseline: true } : {}),
    active: isRunning,
    inOpenTurn: isRunning,
  });
}

export const AGY_DECODE_URI_PY = String.raw`
def decode_uri(u):
    if not isinstance(u, str):
        return None
    s = u.strip()
    if s.startswith("file://"):
        parsed = urllib.parse.urlparse(s)
        p = urllib.parse.unquote(parsed.path)
        if re.match(r"^/[A-Za-z]:([/\\]|$)", p):
            p = p[1:]
        elif parsed.netloc and parsed.netloc.lower() != "localhost":
            p = "//" + parsed.netloc + p
        return p or None
    if s.startswith("/") or s.startswith("\\\\") or re.match(r"^[A-Za-z]:[/\\]", s):
        return s
    return None
`;

const REMOTE_AGY_DISCOVER_SCRIPT = String.raw`
import json, os, re, sqlite3, sys, time, urllib.parse

MAX_SCAN_DIRS = 20000
SWARM_ENVELOPE_RE = re.compile(r"^\s*(?:You have just started\.\s+Your assignment\s*\()?recorded on the board as #\d+ for @([a-z0-9][a-z0-9_-]{0,31})\b", re.I)
SUBAGENT_MSG_RE = re.compile(r"^\s*\[Message\]\s+timestamp=\S+(?:\s+sender=\S+)?(?:\s+priority=\S+)?\s+content=", re.I)
SUBAGENT_REM_RE = re.compile(r"^\s*<subagent_reminder\b", re.I)
SUBAGENT_PROSE_RE = re.compile(r"^\s*You are running as a subagent\b", re.I)

def is_truthy(val):
    return val in (1, True, "1") or str(val or "").lower() == "true"

def extract_system_envelope(content):
    s = content.strip()
    lower = s.lower()
    open_tag = "<system_message>"
    close_tag = "</system_message>"
    if lower.startswith("the following is a <system_message>"):
        idx = lower.rfind(open_tag)
    elif lower.startswith(open_tag):
        idx = 0
    else:
        # Ignore embedded <SYSTEM_MESSAGE> blocks quoted inside ordinary prose.
        return "" if open_tag in lower else s
    if idx >= 0:
        body_start = idx + len(open_tag)
        close_idx = lower.find(close_tag, body_start)
        return (s[body_start:close_idx] if close_idx >= 0 else s[body_start:]).strip()
    return ""

def has_structured_internal_meta(obj):
    if is_truthy(obj.get("is_subagent")) or is_truthy(obj.get("internal")) or is_truthy(obj.get("is_internal")):
        return True
    for key in ("parent_conversation_id", "parentConversationId", "parent_id"):
        if str(obj.get(key) or "").strip():
            return True
    return False

def is_internal_transcript(fpath):
    has_sub = False
    try:
        with open(fpath, "r", encoding="utf-8", errors="replace") as f:
            total = 0
            for idx, line in enumerate(f):
                if idx >= 40 or total >= 131072:
                    break
                total += len(line)
                s = line.strip()
                if not s or s[0] != "{":
                    continue
                try:
                    obj = json.loads(s)
                except Exception:
                    continue
                if not isinstance(obj, dict):
                    continue
                if has_structured_internal_meta(obj):
                    return True
                src = str(obj.get("source") or "").upper()
                typ = str(obj.get("type") or "").upper()
                if src in ("USER_EXPLICIT", "USER") or typ == "USER_INPUT":
                    return False
                if typ in ("PLANNER_RESPONSE", "ERROR_MESSAGE") or (typ == "GENERIC" and src == "MODEL"):
                    break
                if (src == "SYSTEM" or typ == "SYSTEM_MESSAGE") and isinstance(obj.get("content"), str):
                    envelope = extract_system_envelope(obj["content"])
                    if envelope and (
                        SWARM_ENVELOPE_RE.search(envelope)
                        or SUBAGENT_MSG_RE.search(envelope)
                        or SUBAGENT_REM_RE.search(envelope)
                        or SUBAGENT_PROSE_RE.search(envelope)
                    ):
                        has_sub = True
    except Exception:
        return False
    return has_sub

def tail_has_open_turn(fpath, size):
    try:
        with open(fpath, "rb") as f:
            if size > 16384:
                f.seek(size - 16384)
            data = f.read().decode("utf-8", errors="replace")
        for line in reversed(data.splitlines()):
            s = line.strip()
            if not s or s[0] != "{":
                continue
            try:
                obj = json.loads(s)
            except Exception:
                continue
            if not isinstance(obj, dict):
                continue
            status = str(obj.get("status") or "")
            if re.search(r"active|running|pending|in_?progress", status, re.I):
                return True
            src = str(obj.get("source") or "").upper()
            typ = str(obj.get("type") or "").upper()
            if src in ("USER_EXPLICIT", "USER") or typ == "USER_INPUT":
                return True
            if typ == "PLANNER_RESPONSE":
                tcs = obj.get("tool_calls")
                has_tc = isinstance(tcs, list) and len(tcs) > 0
                ans = obj.get("content") or obj.get("response")
                has_ans = isinstance(ans, str) and len(ans.strip()) > 0
                return has_tc or (not has_ans)
            if typ == "GENERIC" and src == "MODEL":
                return True
            return False
    except Exception:
        return False
    return False

${AGY_DECODE_URI_PY}
limit = max(1, min(int(sys.argv[1] or "200"), 400))
base = os.path.expanduser(os.environ.get("CODEX_HUB_AGY_APP_DATA_DIR") or "~/.gemini/antigravity-cli")
brain = os.path.realpath(os.path.join(base, "brain"))
db_path = os.path.join(base, "conversation_summaries.db")
if not os.path.isdir(brain) and not os.path.isfile(db_path):
    print(json.dumps({"sessions": []}))
    sys.exit(0)

archived = set()
meta = {}
if os.path.isfile(db_path):
    try:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=2.0)
        cur = conn.cursor()
        try:
            for row in cur.execute("SELECT DISTINCT conversation_id FROM conversations_fts WHERE archived = 1"):
                if row and row[0]:
                    archived.add(str(row[0]))
        except Exception:
            pass
        try:
            cols = {str(r[1]).lower() for r in cur.execute("PRAGMA table_info(conversation_summaries)") if r and len(r) > 1}
            sel = ["conversation_id", "title", "preview", "workspace_uris",
                   "parent_conversation_id" if "parent_conversation_id" in cols else "''"]
            extra_names = [c for c in ("parent_id", "is_internal", "internal", "is_subagent") if c in cols]
            sel.extend(extra_names)
            for row in cur.execute(f"SELECT {', '.join(sel)} FROM conversation_summaries"):
                cid, title, preview, uris, parent = row[:5]
                if not cid:
                    continue
                extra = dict(zip(extra_names, row[5:]))
                cwd = None
                if uris:
                    try:
                        arr = json.loads(uris)
                        if isinstance(arr, list):
                            for entry in arr:
                                cwd = decode_uri(entry)
                                if cwd:
                                    break
                    except Exception:
                        cwd = decode_uri(str(uris))
                parent_str = str(parent or extra.get("parent_id") or "").strip()
                internal_flag = is_truthy(extra.get("is_internal")) or is_truthy(extra.get("internal")) or is_truthy(extra.get("is_subagent"))
                meta[str(cid)] = {
                    "title": str(title or "").strip(),
                    "preview": str(preview or "").strip(),
                    "cwd": cwd,
                    "parent": parent_str,
                    "internal": internal_flag,
                }
        except Exception:
            pass
        conn.close()
    except Exception:
        pass

items = []
seen = set()
server_now_ms = int(time.time() * 1000)
if os.path.isdir(brain):
    try:
        with os.scandir(brain) as it:
            dirs = []
            for idx, entry in enumerate(it):
                if idx >= MAX_SCAN_DIRS:
                    break
                if not entry.is_dir():
                    continue
                cid = entry.name
                if cid in archived:
                    continue
                logs_dir = os.path.join(entry.path, ".system_generated", "logs")
                tf = os.path.join(logs_dir, "transcript_full.jsonl")
                tc = os.path.join(logs_dir, "transcript.jsonl")
                chosen = tf if os.path.isfile(tf) and os.path.getsize(tf) > 0 else (tc if os.path.isfile(tc) else None)
                if not chosen:
                    continue
                try:
                    st = os.stat(chosen)
                    mtime = int(st.st_mtime * 1000)
                    fsize = int(st.st_size)
                except OSError:
                    continue
                m = meta.get(cid, {})
                if m.get("parent") or m.get("internal"):
                    continue
                seen.add(cid)
                dirs.append((mtime, fsize, cid, m, chosen))
            dirs.sort(key=lambda row: row[0], reverse=True)
            for mtime, fsize, cid, m, chosen in dirs:
                if len(items) >= limit:
                    break
                if is_internal_transcript(chosen):
                    continue
                open_turn = tail_has_open_turn(chosen, fsize) if (server_now_ms - mtime) < 120000 else False
                items.append({
                    "cid": cid,
                    "updatedAt": mtime,
                    "size": fsize,
                    "hasOpenTurn": open_turn,
                    "title": m.get("title") or ("AGY · " + cid[:8]),
                    "preview": m.get("preview") or None,
                    "cwd": m.get("cwd"),
                    "archived": False,
                })
    except OSError:
        pass

print(json.dumps({"serverNowMs": server_now_ms, "sessions": items[:limit]}, ensure_ascii=False))
`;

const REMOTE_AGY_READ_SCRIPT = String.raw`
import base64, json, os, re, sqlite3, sys, time, urllib.parse, zlib
${AGY_DECODE_URI_PY}

cid = sys.argv[1]
max_bytes = int(sys.argv[2])
prev_mtime_ms = int(sys.argv[3]) if len(sys.argv) > 3 and sys.argv[3] else 0
prev_size = int(sys.argv[4]) if len(sys.argv) > 4 and sys.argv[4] else -1
full_history = len(sys.argv) > 5 and sys.argv[5] == "1"
base = os.path.expanduser(os.environ.get("CODEX_HUB_AGY_APP_DATA_DIR") or "~/.gemini/antigravity-cli")
brain = os.path.realpath(os.path.join(base, "brain"))
conv_dir = os.path.realpath(os.path.join(brain, cid))
if not (conv_dir == brain or conv_dir.startswith(brain + os.sep)) or not os.path.isdir(conv_dir):
    print(json.dumps({"found": False}))
    sys.exit(0)

logs = os.path.join(conv_dir, ".system_generated", "logs")
candidates = []
for name in ("transcript_full.jsonl", "transcript.jsonl"):
    p = os.path.join(logs, name)
    if os.path.isfile(p) and not os.path.islink(p):
        sz = os.path.getsize(p)
        if sz > 0 or not candidates:
            candidates.append((name, p, sz, os.path.getmtime(p)))
if not candidates:
    print(json.dumps({"found": False}))
    sys.exit(0)

chosen_name, fpath, size, mtime = next((c for c in candidates if c[2] > 0), candidates[0])
mtime_ms = int(mtime * 1000)
if prev_mtime_ms > 0 and prev_size >= 0 and mtime_ms == prev_mtime_ms and size == prev_size:
    print(json.dumps({"found": True, "unchanged": True, "serverNowMs": int(time.time() * 1000), "mtimeMs": mtime_ms, "size": size}))
    sys.exit(0)

budget = 1400000 if full_history else 360000
def pack_file(p, sz):
    truncated = sz > max_bytes
    with open(p, "rb") as f:
        if truncated:
            f.seek(sz - max_bytes)
            parts = f.read().decode("utf-8", errors="replace").splitlines()
            if parts:
                parts = parts[1:]
        else:
            parts = f.read().decode("utf-8", errors="replace").splitlines()
    b64 = ""
    while parts:
        raw = "\n".join(parts).encode("utf-8")
        b64 = base64.b64encode(zlib.compress(raw, 6)).decode("ascii")
        if len(b64) <= budget or len(parts) <= 1:
            break
        truncated = True
        parts = parts[max(1, len(parts) // 3):]
    return b64, truncated

def read_head_title(p):
    try:
        with open(p, "rb") as f:
            head = f.read(32768).decode("utf-8", errors="replace")
        for line in head.splitlines():
            s = line.strip()
            if not s or s[0] != "{":
                continue
            obj = json.loads(s)
            if not isinstance(obj, dict):
                continue
            src = str(obj.get("source") or "").upper()
            typ = str(obj.get("type") or "").upper()
            if src in ("USER_EXPLICIT", "USER") or typ == "USER_INPUT":
                c = obj.get("content")
                if isinstance(c, str) and c.strip():
                    return c[:2000]
                if isinstance(c, list):
                    for part in c:
                        t = part if isinstance(part, str) else (part.get("text") or part.get("content") if isinstance(part, dict) else "")
                        if isinstance(t, str) and t.strip():
                            return t[:2000]
    except Exception:
        pass
    return None

b64, truncated = pack_file(fpath, size)
if full_history and truncated and chosen_name == "transcript_full.jsonl":
    compact = next((c for c in candidates if c[0] == "transcript.jsonl" and c[2] > 0), None)
    if compact:
        cb64, ctrunc = pack_file(compact[1], compact[2])
        if not ctrunc:
            chosen_name, fpath, size, mtime = compact
            mtime_ms = int(mtime * 1000)
            b64, truncated = cb64, False

head_title = read_head_title(fpath) if truncated else None
db_meta = None
db_path = os.path.join(base, "conversation_summaries.db")
if os.path.isfile(db_path):
    try:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=1.5)
        cur = conn.cursor()
        row = cur.execute("SELECT title, preview, workspace_uris, parent_conversation_id FROM conversation_summaries WHERE conversation_id = ?", (cid,)).fetchone()
        archived_row = cur.execute("SELECT 1 FROM conversations_fts WHERE conversation_id = ? AND archived = 1 LIMIT 1", (cid,)).fetchone()
        conn.close()
        if row:
            cwd = None
            raw_uris = row[2]
            if raw_uris:
                try:
                    arr = json.loads(raw_uris)
                    for entry in (arr if isinstance(arr, list) else [raw_uris]):
                        cwd = decode_uri(entry)
                        if cwd:
                            break
                except Exception:
                    pass
            db_meta = {"title": str(row[0] or ""), "preview": str(row[1] or ""), "cwd": cwd, "parentConversationId": str(row[3] or ""), "archived": bool(archived_row)}
    except Exception:
        pass

print(json.dumps({"found": True, "unchanged": False, "serverNowMs": int(time.time() * 1000), "mtimeMs": mtime_ms, "size": size, "truncated": truncated, "headTitle": head_title, "linesGz": b64, "dbMeta": db_meta}, ensure_ascii=False))
`;

function sshTargetKey(config: HostConfig): string {
  return `${config.sshTarget ?? ""}:${config.sshPort ?? 22}`;
}

export async function discoverRemoteAgySessions(
  config: HostConfig,
  options: {
    search?: string;
    limit?: number;
    timeoutMs?: number;
    runRemoteAsync?: RemoteRunnerFn;
    signal?: AbortSignal;
  } = {},
): Promise<RemoteAgySessionSummary[]> {
  options.signal?.throwIfAborted();
  if (config.kind !== "ssh") return [];
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? MAX_CONVERSATIONS), 1), 400);
  const now = Date.now();
  const key = sshTargetKey(config);
  const cached = discoveryCache.get(key);
  let baseItems: RemoteAgySessionSummary[];
  if (cached && now - cached.at < DISCOVERY_CACHE_TTL_MS) {
    baseItems = cached.items;
  } else {
    const runner = options.runRemoteAsync ?? runRemoteAsync;
    const result = await runRemotePython(
      config,
      runner,
      REMOTE_AGY_DISCOVER_SCRIPT,
      [String(limit)],
      { timeoutMs: options.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS, signal: options.signal },
    );
    options.signal?.throwIfAborted();
    if (!result.ok) {
      if (isPythonMissingResult(result)) {
        return [];
      }
      throw new Error(result.timedOut ? "Remote AGY discovery timed out" : result.stderr.trim() || "Remote AGY discovery failed");
    }
    const parsed = JSON.parse(result.stdout || "{}") as {
      serverNowMs?: number;
      sessions?: Array<Record<string, unknown>>;
    };
    const hostName = config.name || "ssh";
    baseItems = (parsed.sessions ?? [])
      .filter((row) => typeof row.cid === "string" && SAFE_ID_RE.test(row.cid))
      .map((row) => {
        const cid = String(row.cid);
        const title = sanitizeUsageText(String(row.title ?? `AGY · ${cid.slice(0, 8)}`), 100);
        const preview = typeof row.preview === "string" ? sanitizeUsageText(row.preview, 180) : null;
        const cwd = typeof row.cwd === "string" && row.cwd.trim() ? row.cwd.trim() : null;
        const updatedAt = typeof row.updatedAt === "number" ? row.updatedAt : null;
        const fileSize = typeof row.size === "number" ? row.size : 0;
        const obsKey = `${key}\0${cid}`;
        const activity = evaluateRemoteAgyRuntimeActivity({
          fileMtimeMs: updatedAt ?? 0,
          fileSize,
          hasOpenTurn: row.hasOpenTurn === true,
          serverNowMs: typeof parsed.serverNowMs === "number" ? parsed.serverNowMs : null,
          previous: observedGrowthCache.get(obsKey),
          hubOwnedOrGrace:
            isLocalAgyHubTurnActive(cid) || isWithinLocalAgyHubGraceWindow(cid, now),
          now,
        });
        if (updatedAt !== null) observedGrowthCache.set(obsKey, activity.nextObserved);
        return {
          id: `agy:${cid}`,
          conversationId: cid,
          nativeId: cid,
          provider: "agy" as const,
          title: title || `AGY · ${cid.slice(0, 8)}`,
          cwd,
          nativeProjectId: null,
          projectId: null,
          source: REMOTE_SSH_AGY_SOURCE,
          updatedAt,
          createdAt: updatedAt,
          status: activity.status,
          model: null,
          reasoningEffort: null,
          preview,
          liveOwner: activity.liveOwner,
          ownership: "linked-readonly" as const,
          rolloutPath: null,
          archived: Boolean(row.archived),
          internal: false,
          externalBusy: activity.externalBusy,
          externalActivity: activity.externalActivity,
          canDirectResume: false as const,
          modelProvider: hostName,
        };
      });
    discoveryCache.set(key, { at: now, items: baseItems });
  }

  const needle = (options.search ?? "").trim().toLowerCase();
  const filtered = needle
    ? baseItems.filter(
        (item) =>
          item.title.toLowerCase().includes(needle) ||
          String(item.cwd ?? "").toLowerCase().includes(needle) ||
          String(item.preview ?? "").toLowerCase().includes(needle),
      )
    : baseItems;
  return filtered.slice(0, limit);
}

export interface RemoteAgyTranscriptOptions {
  turns?: number;
  timeoutMs?: number;
  runRemoteAsync?: RemoteRunnerFn;
  signal?: AbortSignal;
  prevMtimeMs?: number | null;
  prevSize?: number | null;
  fullHistory?: boolean;
}

export type RemoteAgyReadCheckResult =
  | { status: "missing" }
  | { status: "unchanged"; mtimeMs: number; size: number; serverNowMs: number }
  | { status: "ok"; result: SessionReadResult & { session: SessionSummary }; mtimeMs: number; size: number };

export async function readRemoteAgySessionTranscriptChecked(
  config: HostConfig,
  rawConversationId: string,
  options: RemoteAgyTranscriptOptions = {},
): Promise<RemoteAgyReadCheckResult> {
  options.signal?.throwIfAborted();
  if (config.kind !== "ssh") return { status: "missing" };
  const cid = rawConversationId.startsWith("agy:") ? rawConversationId.slice(4) : rawConversationId;
  if (!SAFE_ID_RE.test(cid)) return { status: "missing" };
  const runner = options.runRemoteAsync ?? runRemoteAsync;
  const maxBytes = REMOTE_TRANSCRIPT_OUTPUT_LIMIT_BYTES;
  const args = [
    cid,
    String(maxBytes),
    String(options.prevMtimeMs && options.prevMtimeMs > 0 ? Math.trunc(options.prevMtimeMs) : 0),
    String(typeof options.prevSize === "number" && options.prevSize >= 0 ? Math.trunc(options.prevSize) : -1),
    options.fullHistory ? "1" : "0",
  ];
  const result = await runRemotePython(config, runner, REMOTE_AGY_READ_SCRIPT, args, {
    timeoutMs: options.timeoutMs ?? DEFAULT_TRANSCRIPT_TIMEOUT_MS,
    signal: options.signal,
    limits: {
      stdoutLimitBytes: REMOTE_TRANSCRIPT_OUTPUT_LIMIT_BYTES,
      failOnStdoutOverflow: true,
    },
  });
  options.signal?.throwIfAborted();
  if (!result.ok || result.stdoutOverflow) {
    if (result.code === 127) return { status: "missing" };
    throw new Error(
      result.stdoutOverflow
        ? "Remote AGY transcript exceeded the 2 MiB output limit"
        : result.timedOut
          ? "Remote AGY transcript read timed out"
          : result.stderr.trim() || "Remote AGY transcript read failed",
    );
  }
  const payload = JSON.parse(result.stdout || "{}") as {
    found?: boolean;
    unchanged?: boolean;
    serverNowMs?: number;
    mtimeMs?: number;
    size?: number;
    truncated?: boolean;
    headTitle?: string | null;
    lines?: string[];
    linesGz?: string;
    dbMeta?: AgySummaryDbRow | null;
  };
  if (!payload.found) return { status: "missing" };
  const now = Date.now();
  const fileMtimeMs = payload.mtimeMs ?? now;
  const fileSize = payload.size ?? 0;
  if (payload.unchanged) {
    return { status: "unchanged", mtimeMs: fileMtimeMs, size: fileSize, serverNowMs: payload.serverNowMs ?? now };
  }
  const lines = Array.isArray(payload.lines)
    ? payload.lines
    : typeof payload.linesGz === "string"
      ? (payload.linesGz
          ? zlib.inflateSync(Buffer.from(payload.linesGz, "base64")).toString("utf8").split(/\r?\n/)
          : [])
      : null;
  if (!lines) return { status: "missing" };

  const state = createLocalAgyTranscriptState(cid, payload.dbMeta ?? undefined);
  for (const line of lines) applyLocalAgyTranscriptLine(state, line);
  const obsKey = `${sshTargetKey(config)}\0${cid}`;
  const activity = evaluateRemoteAgyRuntimeActivity({
    fileMtimeMs,
    fileSize,
    hasOpenTurn: state.hasOpenTurn,
    serverNowMs: typeof payload.serverNowMs === "number" ? payload.serverNowMs : null,
    previous: observedGrowthCache.get(obsKey),
    hubOwnedOrGrace:
      isLocalAgyHubTurnActive(cid) || isWithinLocalAgyHubGraceWindow(cid, now),
    now,
  });
  observedGrowthCache.set(obsKey, activity.nextObserved);
  const read = buildLocalAgyReadResult(state, { mtimeMs: fileMtimeMs, size: fileSize }, {
    turns: options.turns ?? 80,
    now,
    truncated: payload.truncated === true,
    headTitle: payload.headTitle ?? null,
  });
  const turns = read.turns.map((turn, idx, arr) => {
    if (idx !== arr.length - 1 || turn.status === "error") return turn;
    if (activity.status === "running") return { ...turn, status: "running" };
    return turn.status === "running" ? { ...turn, status: "completed" } : turn;
  });
  return {
    status: "ok",
    mtimeMs: fileMtimeMs,
    size: fileSize,
    result: {
      ...read,
      turns,
      version: `${fileMtimeMs}:${fileSize}:${activity.status}:${activity.externalBusy ? "ext" : "int"}`,
      session: {
        ...read.session,
        source: REMOTE_SSH_AGY_SOURCE,
        ownership: "linked-readonly",
        externalBusy: activity.externalBusy,
        externalActivity: activity.externalActivity,
        liveOwner: activity.liveOwner,
        status: activity.status,
        cwd: read.session.cwd || payload.dbMeta?.cwd || null,
      },
    },
  };
}

export async function readRemoteAgySessionTranscript(
  config: HostConfig,
  rawConversationId: string,
  options: RemoteAgyTranscriptOptions = {},
): Promise<(SessionReadResult & { session: SessionSummary }) | null> {
  const checked = await readRemoteAgySessionTranscriptChecked(config, rawConversationId, options);
  return checked.status === "ok" ? checked.result : null;
}
