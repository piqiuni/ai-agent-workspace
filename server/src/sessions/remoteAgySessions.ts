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
import {
  applyLocalAgyTranscriptLine,
  buildLocalAgyReadResult,
  createLocalAgyTranscriptState,
} from "./localAgyTranscript.js";
import type { AgySummaryDbRow } from "./localSessionUtils.js";
import type { SessionReadResult, SessionSummary } from "./types.js";

export const REMOTE_SSH_AGY_SOURCE = "agy-remote-ssh";

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/;
const MAX_CONVERSATIONS = 200;
const DISCOVERY_CACHE_TTL_MS = 20_000;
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

const discoveryCache = new BoundedCache<string, { at: number; items: RemoteAgySessionSummary[] }>({
  maxEntries: 64,
});

export function clearRemoteAgyDiscoveryCache(): void {
  discoveryCache.clear();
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
import json, os, re, sqlite3, sys, urllib.parse

SWARM_RE = re.compile(r"\brecorded on the board as #\d+ for @([a-z0-9][a-z0-9_-]{0,31})\b", re.I)
SUBAGENT_MSG_RE = re.compile(r"\[Message\]\s+timestamp=\S+(?:\s+sender=\S+)?(?:\s+priority=\S+)?\s+content=", re.I)
SUBAGENT_REM_RE = re.compile(r"<subagent_reminder\b", re.I)
SUBAGENT_PROSE_RE = re.compile(r"\bYou are running as a subagent\b", re.I)

def is_truthy(val):
    return val in (1, True, "1") or str(val or "").lower() == "true"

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
                src = str(obj.get("source") or "").upper()
                typ = str(obj.get("type") or "").upper()
                if src in ("USER_EXPLICIT", "USER") or typ == "USER_INPUT":
                    return False
                if (src == "SYSTEM" or typ == "SYSTEM_MESSAGE") and isinstance(obj.get("content"), str):
                    c = obj["content"]
                    if SWARM_RE.search(c) or SUBAGENT_MSG_RE.search(c) or SUBAGENT_REM_RE.search(c) or SUBAGENT_PROSE_RE.search(c):
                        has_sub = True
    except Exception:
        return False
    return has_sub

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
if os.path.isdir(brain):
    try:
        with os.scandir(brain) as it:
            dirs = []
            for idx, entry in enumerate(it):
                if idx >= 4000:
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
                except OSError:
                    continue
                m = meta.get(cid, {})
                if m.get("parent") or m.get("internal"):
                    continue
                seen.add(cid)
                dirs.append((mtime, cid, m, chosen))
            dirs.sort(reverse=True)
            for mtime, cid, m, chosen in dirs:
                if len(items) >= limit:
                    break
                if is_internal_transcript(chosen):
                    continue
                items.append({
                    "cid": cid,
                    "updatedAt": mtime,
                    "title": m.get("title") or ("AGY · " + cid[:8]),
                    "preview": m.get("preview") or None,
                    "cwd": m.get("cwd"),
                    "archived": False,
                })
    except OSError:
        pass

print(json.dumps({"sessions": items[:limit]}, ensure_ascii=False))
`;

const REMOTE_AGY_READ_SCRIPT = String.raw`
import base64, json, os, re, sqlite3, sys, urllib.parse, zlib
${AGY_DECODE_URI_PY}

cid = sys.argv[1]
max_bytes = int(sys.argv[2])
base = os.path.expanduser(os.environ.get("CODEX_HUB_AGY_APP_DATA_DIR") or "~/.gemini/antigravity-cli")
brain = os.path.realpath(os.path.join(base, "brain"))
conv_dir = os.path.realpath(os.path.join(brain, cid))
if not (conv_dir == brain or conv_dir.startswith(brain + os.sep)) or not os.path.isdir(conv_dir):
    print(json.dumps({"found": False}))
    sys.exit(0)

logs = os.path.join(conv_dir, ".system_generated", "logs")
chosen = None
for name in ("transcript_full.jsonl", "transcript.jsonl"):
    p = os.path.join(logs, name)
    if os.path.isfile(p) and not os.path.islink(p):
        sz = os.path.getsize(p)
        if sz > 0 or chosen is None:
            chosen = (p, sz, os.path.getmtime(p))
            if sz > 0:
                break

if not chosen:
    print(json.dumps({"found": False}))
    sys.exit(0)

fpath, size, mtime = chosen
with open(fpath, "rb") as f:
    if size > max_bytes:
        f.seek(size - max_bytes)
        data = f.read().decode("utf-8", errors="replace")
        parts = data.splitlines()
        if parts:
            parts = parts[1:]
    else:
        data = f.read().decode("utf-8", errors="replace")
        parts = data.splitlines()

b64 = ""
while parts:
    raw = "\n".join(parts).encode("utf-8")
    b64 = base64.b64encode(zlib.compress(raw, 6)).decode("ascii")
    if len(b64) <= 360000 or len(parts) <= 1:
        break
    parts = parts[max(1, len(parts) // 3):]

db_meta = None
db_path = os.path.join(base, "conversation_summaries.db")
if os.path.isfile(db_path):
    try:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=1.5)
        cur = conn.cursor()
        row = cur.execute(
            "SELECT title, preview, workspace_uris, parent_conversation_id FROM conversation_summaries WHERE conversation_id = ?",
            (cid,),
        ).fetchone()
        archived_row = cur.execute(
            "SELECT 1 FROM conversations_fts WHERE conversation_id = ? AND archived = 1 LIMIT 1",
            (cid,),
        ).fetchone()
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
            db_meta = {
                "title": str(row[0] or ""),
                "preview": str(row[1] or ""),
                "cwd": cwd,
                "parentConversationId": str(row[3] or ""),
                "archived": bool(archived_row),
            }
    except Exception:
        pass

print(json.dumps({
    "found": True,
    "mtimeMs": int(mtime * 1000),
    "size": size,
    "linesGz": b64,
    "dbMeta": db_meta,
}, ensure_ascii=False))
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
    const parsed = JSON.parse(result.stdout || "{}") as { sessions?: Array<Record<string, unknown>> };
    const hostName = config.name || "ssh";
    baseItems = (parsed.sessions ?? [])
      .filter((row) => typeof row.cid === "string" && SAFE_ID_RE.test(row.cid))
      .map((row) => {
        const cid = String(row.cid);
        const title = sanitizeUsageText(String(row.title ?? `AGY · ${cid.slice(0, 8)}`), 100);
        const preview = typeof row.preview === "string" ? sanitizeUsageText(row.preview, 180) : null;
        const cwd = typeof row.cwd === "string" && row.cwd.trim() ? row.cwd.trim() : null;
        const updatedAt = typeof row.updatedAt === "number" ? row.updatedAt : null;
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
          status: "idle" as const,
          model: null,
          reasoningEffort: null,
          preview,
          liveOwner: null,
          ownership: "linked-readonly" as const,
          rolloutPath: null,
          archived: Boolean(row.archived),
          internal: false,
          externalBusy: false,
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

export async function readRemoteAgySessionTranscript(
  config: HostConfig,
  rawConversationId: string,
  options: {
    turns?: number;
    timeoutMs?: number;
    runRemoteAsync?: RemoteRunnerFn;
    signal?: AbortSignal;
  } = {},
): Promise<(SessionReadResult & { session: SessionSummary }) | null> {
  options.signal?.throwIfAborted();
  if (config.kind !== "ssh") return null;
  const cid = rawConversationId.startsWith("agy:") ? rawConversationId.slice(4) : rawConversationId;
  if (!SAFE_ID_RE.test(cid)) return null;
  const runner = options.runRemoteAsync ?? runRemoteAsync;
  const maxBytes = REMOTE_TRANSCRIPT_OUTPUT_LIMIT_BYTES;
  const result = await runRemotePython(config, runner, REMOTE_AGY_READ_SCRIPT, [cid, String(maxBytes)], {
    timeoutMs: options.timeoutMs ?? DEFAULT_TRANSCRIPT_TIMEOUT_MS,
    signal: options.signal,
    limits: {
      stdoutLimitBytes: REMOTE_TRANSCRIPT_OUTPUT_LIMIT_BYTES,
      failOnStdoutOverflow: true,
    },
  });
  options.signal?.throwIfAborted();
  if (!result.ok || result.stdoutOverflow) {
    if (result.code === 127) return null;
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
    mtimeMs?: number;
    size?: number;
    lines?: string[];
    linesGz?: string;
    dbMeta?: AgySummaryDbRow | null;
  };
  if (!payload.found) return null;
  const lines = Array.isArray(payload.lines)
    ? payload.lines
    : typeof payload.linesGz === "string"
      ? (payload.linesGz
          ? zlib.inflateSync(Buffer.from(payload.linesGz, "base64")).toString("utf8").split(/\r?\n/)
          : [])
      : null;
  if (!lines) return null;

  const state = createLocalAgyTranscriptState(cid, payload.dbMeta ?? undefined);
  for (const line of lines) {
    applyLocalAgyTranscriptLine(state, line);
  }
  const read = buildLocalAgyReadResult(
    state,
    { mtimeMs: payload.mtimeMs ?? Date.now(), size: payload.size ?? 0 },
    { turns: options.turns ?? 80 },
  );
  return {
    ...read,
    session: {
      ...read.session,
      source: REMOTE_SSH_AGY_SOURCE,
      ownership: "linked-readonly",
      externalBusy: false,
      status: "idle",
      cwd: read.session.cwd || payload.dbMeta?.cwd || null,
    },
  };
}
