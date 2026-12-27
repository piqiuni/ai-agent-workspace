import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listHosts, type HostConfig, type HostRow } from "../db/hosts.js";
import { sshArgs } from "../rpc/ssh.js";
import { wrapRemoteShellCommand } from "../rpc/remotePathBootstrap.js";
import { resolveLocalAgyBrainDir } from "./collectorAgy.js";
import { resolveLocalCodexHome } from "./collectorCodex.js";
import { recordSpeedEvent } from "./speedTracker.js";
import type { UsageProviderId } from "./types.js";

const POLL_INTERVAL_MS = 2_000;
const ACTIVE_MTIME_WINDOW_MS = 20_000;
const ACTIVE_SESSION_MS = 15_000;
const MAX_TAIL_READ_BYTES = 32 * 1024;
const STOP_GRACE_MS = 10_000;
const REST_GRACE_MS = 15_000;
const SSH_RETRY_BACKOFF_MS = 15_000;
const MAX_STDOUT_CARRY_BYTES = 64 * 1024;
const MAX_CURSOR_AGE_MS = 5 * 60_000;
const UUID_SUFFIX_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

export const CONDA_PATH_ENTRIES: readonly string[] = [
  "$HOME/miniconda3/bin",
  "$HOME/anaconda3/bin",
  "$HOME/miniforge3/bin",
  "/opt/conda/bin",
];

export function buildCondaPathPrefix(): string {
  return `PATH="${CONDA_PATH_ENTRIES.join(":")}:$PATH"; export PATH;`;
}

export function buildRemotePythonStdinCommand(_config: HostConfig, args: string[] = []): string {
  const pyExec = "sh -c 'if command -v python3 >/dev/null 2>&1; then exec python3 -u - \"$@\"; else exec python -u - \"$@\"; fi'";
  const cmd = args.length > 0 ? `${pyExec} _ ${args.map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(" ")}` : pyExec;
  return wrapRemoteShellCommand(`${buildCondaPathPrefix()} ${cmd}`);
}

export function buildRemoteSpeedTailScript(config: HostConfig): string {
  const cfgB64 = Buffer.from(JSON.stringify({
    codexHome: config.codexHome?.trim() || "~/.codex",
    claudeHome: config.claudeHome?.trim() || "~/.claude",
    agyBrain: "~/.gemini/antigravity-cli/brain",
  }), "utf8").toString("base64");
  return `CFG_B64 = "${cfgB64}"\n${REMOTE_SPEED_TAIL_BODY}`;
}

const REMOTE_SPEED_TAIL_BODY = String.raw`
import base64, json, os, re, sys, time
CFG = json.loads(base64.b64decode(CFG_B64).decode("utf-8"))
UUID_RE = re.compile(r'([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$', re.I)
MAX_READ, MTIME_WIN, ACTIVE_WIN, POLL_SEC = 32768, 20.0, 15.0, 2.0

def nint(v):
    return int(round(v)) if isinstance(v, (int, float)) and not isinstance(v, bool) and v >= 0 else None

def vmodel(v):
    if not isinstance(v, str): return None
    s = v.strip()
    return None if not s or s.lower() in ("unknown", "null", "none") else s[:128]

def codex_model(rec, pl):
    info = pl.get("info") if isinstance(pl.get("info"), dict) else {}
    bi = pl.get("base_instructions") if isinstance(pl.get("base_instructions"), dict) else {}
    prov = bi.get("provenance") if isinstance(bi.get("provenance"), dict) else {}
    st = pl.get("state") if isinstance(pl.get("state"), dict) else {}
    sc = st.get("collaboration_mode") if isinstance(st.get("collaboration_mode"), dict) else {}
    cl = pl.get("collaboration_mode") if isinstance(pl.get("collaboration_mode"), dict) else {}
    cs = cl.get("settings") if isinstance(cl.get("settings"), dict) else {}
    for c in (pl.get("model"), pl.get("model_name"), pl.get("model_slug"), prov.get("model"), sc.get("model"), cl.get("model"), cs.get("model"), info.get("model"), rec.get("model")):
        m = vmodel(c)
        if m: return m
    return None

def parse_lines(provider, lines, sid, model):
    cum_out = cum_tot = None
    d_out = d_tot = 0
    by_msg = {}
    for idx, line in enumerate(lines):
        s = line.strip()
        if not s or s[0] != "{": continue
        try: rec = json.loads(s)
        except Exception: continue
        if not isinstance(rec, dict): continue
        if provider == "codex":
            pl = rec.get("payload") if isinstance(rec.get("payload"), dict) else {}
            rt, pt = str(rec.get("type") or ""), str(pl.get("type") or "")
            model = codex_model(rec, pl) or model
            if (rt == "session_meta" or pt == "session_meta") and isinstance(pl.get("id"), str) and pl["id"].strip():
                sid = pl["id"].strip()
            if pt in ("token_count", "token_usage_record") or rt == "token_usage_record":
                info = pl.get("info") if isinstance(pl.get("info"), dict) else None
                tu = None
                if pt == "token_usage_record" or rt == "token_usage_record":
                    for k in ("thread_token_usage", "turn_token_usage", "usage"):
                        if isinstance(pl.get(k), dict): tu = pl[k]; break
                elif info and isinstance(info.get("total_token_usage"), dict):
                    tu = info["total_token_usage"]
                else:
                    for k in ("thread_token_usage", "turn_token_usage", "usage"):
                        if isinstance(pl.get(k), dict): tu = pl[k]; break
                if tu is not None:
                    co, ct = nint(tu.get("output_tokens")), nint(tu.get("total_tokens"))
                    if co is not None: cum_out = co
                    if ct is not None: cum_tot = ct
        elif provider == "claude-code":
            msg = rec.get("message") if isinstance(rec.get("message"), dict) else {}
            model = vmodel(msg.get("model") or rec.get("model")) or model
            u = msg.get("usage") if isinstance(msg.get("usage"), dict) else None
            if u:
                mid = str(msg.get("id") or rec.get("requestId") or idx)
                ot = nint(u.get("output_tokens")) or 0
                tt = (nint(u.get("input_tokens")) or 0) + (nint(u.get("cache_read_input_tokens")) or 0) + (nint(u.get("cache_creation_input_tokens")) or 0) + ot
                by_msg[mid] = (ot, tt)
        else:
            model = vmodel(rec.get("model") or rec.get("model_name")) or model
            ot = nint(rec.get("output_tokens") if rec.get("output_tokens") is not None else rec.get("outputTokens")) or 0
            it = nint(rec.get("input_tokens") if rec.get("input_tokens") is not None else rec.get("inputTokens")) or 0
            cr = nint(rec.get("cache_read_tokens") if rec.get("cache_read_tokens") is not None else rec.get("cached_input_tokens")) or 0
            tt = nint(rec.get("total_tokens") if rec.get("total_tokens") is not None else rec.get("totalTokens")) or 0
            d_out += ot; d_tot += max(tt, it + cr + ot)
    if provider == "claude-code":
        d_out = sum(v[0] for v in by_msg.values()); d_tot = sum(v[1] for v in by_msg.values())
    return sid, model, cum_out, cum_tot, d_out, d_tot

def discover(codex_home, claude_home, agy_brain, cutoff):
    found = []
    def walk_codex(d, depth):
        if depth > 4: return
        try:
            with os.scandir(d) as it: entries = list(it)
        except OSError: return
        dirs = []
        for e in entries:
            try:
                if e.is_symlink(): continue
                if e.is_dir(follow_symlinks=False): dirs.append(e)
                elif e.is_file(follow_symlinks=False) and e.name.lower().endswith(".jsonl"):
                    st = e.stat(follow_symlinks=False)
                    if st.st_mtime >= cutoff:
                        m = UUID_RE.search(e.name)
                        found.append(("codex", e.path, m.group(1) if m else e.name[:-6], st.st_size, st.st_mtime))
            except OSError: continue
        dirs.sort(key=lambda x: x.name, reverse=True)
        for sub in dirs[:6]: walk_codex(sub.path, depth + 1)
    for sub in ("sessions", "archived_sessions"): walk_codex(os.path.join(codex_home, sub), 0)
    croot = claude_home if os.path.basename(claude_home).lower() == "projects" else os.path.join(claude_home, "projects")
    try:
        with os.scandir(croot) as projs:
            for p in projs:
                try:
                    if p.is_symlink() or not p.is_dir(follow_symlinks=False): continue
                    with os.scandir(p.path) as files:
                        for f in files:
                            try:
                                if f.is_symlink() or not f.is_file(follow_symlinks=False) or not f.name.lower().endswith(".jsonl"): continue
                                st = f.stat(follow_symlinks=False)
                                if st.st_mtime >= cutoff: found.append(("claude-code", f.path, "claude:" + f.name[:-6], st.st_size, st.st_mtime))
                            except OSError: continue
                except OSError: continue
    except OSError: pass
    try:
        with os.scandir(agy_brain) as convs:
            for c in convs:
                try:
                    if c.is_symlink() or not c.is_dir(follow_symlinks=False): continue
                    for fn in ("transcript_full.jsonl", "transcript.jsonl"):
                        fp = os.path.join(c.path, ".system_generated", "logs", fn)
                        if not os.path.islink(fp) and os.path.isfile(fp):
                            st = os.stat(fp)
                            if st.st_mtime >= cutoff and st.st_size > 0:
                                found.append(("agy", fp, "agy:" + c.name, st.st_size, st.st_mtime)); break
                except OSError: continue
    except OSError: pass
    return found

def read_tail(fp, start, end):
    length = min(MAX_READ, max(0, end - start))
    if length <= 0: return []
    a = max(start, end - length)
    with open(fp, "rb") as fh:
        fh.seek(a); parts = fh.read(length).decode("utf-8", errors="replace").splitlines()
    return parts[1:] if a > start and parts else parts

def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n"); sys.stdout.flush()

def main():
    ch, cl, ab = os.path.expanduser(CFG.get("codexHome") or "~/.codex"), os.path.expanduser(CFG.get("claudeHome") or "~/.claude"), os.path.expanduser(CFG.get("agyBrain") or "~/.gemini/antigravity-cli/brain")
    state = {}
    while True:
        now = time.time(); cutoff = now - MTIME_WIN; seen = set()
        for prov, fp, sid, size, mtime in discover(ch, cl, ab, cutoff):
            seen.add(fp); prev = state.get(fp); active = mtime >= (now - ACTIVE_WIN)
            if prev is None or size < prev["offset"]:
                rsid, model, co, ct, _, _ = parse_lines(prov, read_tail(fp, 0, size), sid, None)
                state[fp] = {"offset": size, "mtime": mtime, "sid": rsid, "model": model, "active": active}
                msg = {"provider": prov, "sessionId": rsid, "model": model, "seedBaseline": True, "active": active, "timestamp": int(now * 1000)}
                if prov == "codex": msg["cumulativeOutputTokens"] = co; msg["cumulativeTotalTokens"] = ct
                emit(msg)
            elif size > prev["offset"]:
                rsid, model, co, ct, d_out, d_tot = parse_lines(prov, read_tail(fp, prev["offset"], size), prev["sid"], prev["model"])
                prev.update({"offset": size, "mtime": mtime, "sid": rsid, "model": model, "active": True})
                msg = {"provider": prov, "sessionId": rsid, "model": model, "active": True, "timestamp": int(now * 1000)}
                if prov == "codex": msg["cumulativeOutputTokens"] = co; msg["cumulativeTotalTokens"] = ct
                else: msg["deltaOutputTokens"] = d_out; msg["deltaTotalTokens"] = d_tot
                emit(msg)
            elif prev["active"] and not active:
                prev["active"] = False
                emit({"provider": prov, "sessionId": prev["sid"], "model": prev["model"], "active": False, "timestamp": int(now * 1000)})
        for fp in list(state.keys()):
            if fp not in seen and state[fp]["mtime"] < (now - 300.0): del state[fp]
        time.sleep(POLL_SEC)

if __name__ == "__main__":
    try: main()
    except (BrokenPipeError, KeyboardInterrupt, OSError): sys.exit(0)
`;

interface LocalTailCursor { offset: number; mtimeMs: number; sessionId: string; model: string | null; provider: UsageProviderId; active: boolean; }
interface DiscoveredLocalFile { provider: UsageProviderId; filePath: string; sessionId: string; size: number; mtimeMs: number; }
interface RemoteTailEntry { key: string; userId: string; host: HostRow; child: ChildProcess | null; carry: string; retryAfter: number; stopped: boolean; }

const asRec = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const nInt = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);
const vModel = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return !s || ["unknown", "null", "none"].includes(s.toLowerCase()) ? null : s.slice(0, 128);
};

function codexModelFromRecord(rec: Record<string, unknown>, pl: Record<string, unknown>): string | null {
  const bi = asRec(pl.base_instructions);
  const st = asRec(pl.state);
  const cl = asRec(pl.collaboration_mode);
  return (
    vModel(pl.model ?? pl.model_name ?? pl.model_slug) ??
    vModel(asRec(bi?.provenance)?.model) ??
    vModel(asRec(st?.collaboration_mode)?.model) ??
    vModel(cl?.model ?? asRec(cl?.settings)?.model) ??
    vModel(asRec(pl.info)?.model ?? rec.model)
  );
}

function parseTailLines(provider: UsageProviderId, lines: string[], curSid: string, curModel: string | null) {
  let sessionId = curSid;
  let model = curModel;
  let cumOut: number | null = null;
  let cumTot: number | null = null;
  let deltaOut = 0;
  let deltaTot = 0;
  const byMsg = new Map<string, [number, number]>();

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (!line || line[0] !== "{") continue;
    let rec: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      rec = parsed as Record<string, unknown>;
    } catch { continue; }
    if (provider === "codex") {
      const pl = asRec(rec.payload) ?? {};
      const rt = String(rec.type ?? "");
      const pt = String(pl.type ?? "");
      model = codexModelFromRecord(rec, pl) ?? model;
      if ((rt === "session_meta" || pt === "session_meta") && typeof pl.id === "string" && pl.id.trim()) sessionId = pl.id.trim();
      if (pt === "token_count" || pt === "token_usage_record" || rt === "token_usage_record") {
        const isRec = rt === "token_usage_record" || pt === "token_usage_record";
        const u = isRec
          ? asRec(pl.thread_token_usage) ?? asRec(pl.turn_token_usage) ?? asRec(pl.usage)
          : asRec(asRec(pl.info)?.total_token_usage) ?? asRec(pl.thread_token_usage) ?? asRec(pl.turn_token_usage) ?? asRec(pl.usage);
        if (u) {
          cumOut = nInt(u.output_tokens) ?? cumOut;
          cumTot = nInt(u.total_tokens) ?? cumTot;
        }
      }
    } else if (provider === "claude-code") {
      const msg = asRec(rec.message) ?? {};
      model = vModel(msg.model ?? rec.model) ?? model;
      const u = asRec(msg.usage);
      if (u) {
        const outTok = nInt(u.output_tokens) ?? 0;
        const totTok = (nInt(u.input_tokens) ?? 0) + (nInt(u.cache_read_input_tokens) ?? 0) + (nInt(u.cache_creation_input_tokens) ?? 0) + outTok;
        byMsg.set(String(msg.id ?? rec.requestId ?? `l:${i}`), [outTok, totTok]);
      }
    } else {
      model = vModel(rec.model ?? rec.model_name) ?? model;
      const outTok = nInt(rec.output_tokens ?? rec.outputTokens) ?? 0;
      const inTok = nInt(rec.input_tokens ?? rec.inputTokens) ?? 0;
      const crTok = nInt(rec.cache_read_tokens ?? rec.cached_input_tokens) ?? 0;
      const totTok = nInt(rec.total_tokens ?? rec.totalTokens) ?? 0;
      deltaOut += outTok;
      deltaTot += Math.max(totTok, inTok + crTok + outTok);
    }
  }
  if (provider === "claude-code") {
    for (const [o, t] of byMsg.values()) { deltaOut += o; deltaTot += t; }
  }
  return { sessionId, model, cumOut, cumTot, deltaOut, deltaTot };
}

function readTailLines(filePath: string, start: number, end: number): string[] {
  const length = Math.min(MAX_TAIL_READ_BYTES, Math.max(0, end - start));
  if (length <= 0) return [];
  const actualStart = Math.max(start, end - length);
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(length);
    const bytesRead = fs.readSync(fd, buf, 0, length, actualStart);
    if (bytesRead <= 0) return [];
    const lines = buf.subarray(0, bytesRead).toString("utf8").split(/\r?\n/);
    if (actualStart > start && lines.length > 0) lines.shift();
    return lines;
  } finally { fs.closeSync(fd); }
}

const expandHome = (rawPath: string): string =>
  rawPath === "~" ? os.homedir() : rawPath.startsWith("~/") || rawPath.startsWith("~\\") ? path.join(os.homedir(), rawPath.slice(2)) : rawPath;

function discoverLocalRecentFiles(host: HostRow, cutoffMs: number, agyBrainOverride?: string): DiscoveredLocalFile[] {
  const results: DiscoveredLocalFile[] = [];
  const codexHome = resolveLocalCodexHome(host.config.codexHome);
  const claudeHome = expandHome(host.config.claudeHome?.trim() || "~/.claude");
  const agyBrain = agyBrainOverride ?? resolveLocalAgyBrainDir();

  const walkCodex = (dir: string, depth: number): void => {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    const subdirs: string[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) subdirs.push(full);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(".jsonl")) {
        try {
          const st = fs.lstatSync(full);
          if (!st.isSymbolicLink() && st.isFile() && st.mtimeMs >= cutoffMs) {
            const m = entry.name.match(UUID_SUFFIX_RE);
            results.push({ provider: "codex", filePath: full, sessionId: m?.[1] ?? entry.name.slice(0, -6), size: st.size, mtimeMs: Math.round(st.mtimeMs) });
          }
        } catch { continue; }
      }
    }
    subdirs.sort((a, b) => path.basename(b).localeCompare(path.basename(a)));
    for (const sub of subdirs.slice(0, 6)) walkCodex(sub, depth + 1);
  };
  walkCodex(path.join(codexHome, "sessions"), 0);
  walkCodex(path.join(codexHome, "archived_sessions"), 0);

  const claudeRoot = path.basename(claudeHome).toLowerCase() === "projects" ? claudeHome : path.join(claudeHome, "projects");
  try {
    for (const proj of fs.readdirSync(claudeRoot, { withFileTypes: true }).slice(0, 64)) {
      if (proj.isSymbolicLink() || !proj.isDirectory()) continue;
      let files: fs.Dirent[];
      try { files = fs.readdirSync(path.join(claudeRoot, proj.name), { withFileTypes: true }); } catch { continue; }
      for (const file of files) {
        if (file.isSymbolicLink() || !file.isFile() || !file.name.toLowerCase().endsWith(".jsonl")) continue;
        const full = path.join(claudeRoot, proj.name, file.name);
        try {
          const st = fs.lstatSync(full);
          if (!st.isSymbolicLink() && st.isFile() && st.mtimeMs >= cutoffMs) {
            results.push({ provider: "claude-code", filePath: full, sessionId: `claude:${file.name.slice(0, -6)}`, size: st.size, mtimeMs: Math.round(st.mtimeMs) });
          }
        } catch { continue; }
      }
    }
  } catch { /* absent */ }

  try {
    for (const conv of fs.readdirSync(agyBrain, { withFileTypes: true }).slice(0, 64)) {
      if (conv.isSymbolicLink() || !conv.isDirectory()) continue;
      for (const name of ["transcript_full.jsonl", "transcript.jsonl"]) {
        const full = path.join(agyBrain, conv.name, ".system_generated", "logs", name);
        try {
          const st = fs.lstatSync(full);
          if (!st.isSymbolicLink() && st.isFile() && st.size > 0 && st.mtimeMs >= cutoffMs) {
            results.push({ provider: "agy", filePath: full, sessionId: `agy:${conv.name}`, size: st.size, mtimeMs: Math.round(st.mtimeMs) });
            break;
          }
        } catch { continue; }
      }
    }
  } catch { /* absent */ }
  return results;
}

export interface LiveHostSpeedAggregatorDeps {
  listHosts?: (userId: string) => HostRow[];
  isHostOnline?: (userId: string, hostId: string) => boolean;
  spawnSsh?: (command: string, args: string[]) => ChildProcess;
  agyBrainDir?: string;
  now?: () => number;
  pollIntervalMs?: number;
  stopDelayMs?: number;
  restGraceMs?: number;
}

export interface LiveHostSpeedAggregator {
  acquireStream(userId: string): () => void;
  touchRest(userId: string): void;
  pollNow(): void;
  stopAll(): void;
  getState(): { running: boolean; streamCount: number; activeUsers: number; remoteProcessCount: number };
}

let observedConnectionLookup:
  | ((userId: string, hostId: string) => { connected: boolean; state: { status: string } } | undefined)
  | null = null;
let hubLookupPromise: Promise<void> | null = null;

function ensureHubLookupLoaded(): void {
  if (observedConnectionLookup || hubLookupPromise) return;
  hubLookupPromise = import("../hub.js")
    .then((mod) => {
      observedConnectionLookup = mod.observedConnectionFor;
    })
    .catch(() => {
      /* ignore when hub is unavailable in isolated unit tests */
    });
}

function defaultIsHostOnline(userId: string, hostId: string): boolean {
  if (!observedConnectionLookup) {
    ensureHubLookupLoaded();
    return false;
  }
  try {
    const conn = observedConnectionLookup(userId, hostId);
    return Boolean(conn && conn.connected && conn.state.status === "online");
  } catch { return false; }
}

export function createLiveHostSpeedAggregator(deps: LiveHostSpeedAggregatorDeps = {}): LiveHostSpeedAggregator {
  const listHostsFn = deps.listHosts ?? listHosts;
  const isHostOnlineFn = deps.isHostOnline ?? defaultIsHostOnline;
  const spawnSshFn = deps.spawnSsh ?? ((cmd: string, args: string[]) => spawn(cmd, args, { stdio: ["pipe", "pipe", "ignore"], windowsHide: true }));
  const nowFn = deps.now ?? Date.now;
  const pollIntervalMs = deps.pollIntervalMs ?? POLL_INTERVAL_MS;
  const stopDelayMs = deps.stopDelayMs ?? STOP_GRACE_MS;
  const restGraceMs = deps.restGraceMs ?? REST_GRACE_MS;

  const streamCounts = new Map<string, number>();
  const restUntilByUser = new Map<string, number>();
  const localCursors = new Map<string, LocalTailCursor>();
  const remoteTails = new Map<string, RemoteTailEntry>();
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let stopTimer: ReturnType<typeof setTimeout> | null = null;
  let restTimer: ReturnType<typeof setTimeout> | null = null;

  const getActiveUserIds = (now: number): string[] => {
    const users = new Set<string>();
    for (const [uid, count] of streamCounts.entries()) if (count > 0) users.add(uid);
    for (const [uid, until] of restUntilByUser.entries()) {
      if (until > now) users.add(uid);
      else restUntilByUser.delete(uid);
    }
    return [...users];
  };

  const killRemoteEntry = (entry: RemoteTailEntry): void => {
    entry.stopped = true;
    const child = entry.child;
    entry.child = null;
    if (!child) return;
    try { child.kill("SIGTERM"); } catch { /* exited */ }
    const force = setTimeout(() => { try { if (child.exitCode === null) child.kill("SIGKILL"); } catch { /* exited */ } }, 1_000);
    force.unref?.();
  };

  const stopAll = (): void => {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (stopTimer) { clearTimeout(stopTimer); stopTimer = null; }
    if (restTimer) { clearTimeout(restTimer); restTimer = null; }
    for (const entry of remoteTails.values()) killRemoteEntry(entry);
    remoteTails.clear();
  };

  const clearStopTimer = (): void => { if (stopTimer) { clearTimeout(stopTimer); stopTimer = null; } };
  const scheduleStopIfIdle = (): void => {
    if (getActiveUserIds(nowFn()).length > 0 || stopTimer || !pollTimer) return;
    stopTimer = setTimeout(() => { stopTimer = null; if (getActiveUserIds(nowFn()).length === 0) stopAll(); }, stopDelayMs);
    stopTimer.unref?.();
  };

  const scheduleRestCheck = (): void => {
    if (restTimer) clearTimeout(restTimer);
    const now = nowFn();
    let maxWait = 0;
    for (const until of restUntilByUser.values()) if (until > now) maxWait = Math.max(maxWait, until - now);
    if (maxWait <= 0) { restTimer = null; scheduleStopIfIdle(); return; }
    restTimer = setTimeout(() => { restTimer = null; getActiveUserIds(nowFn()); scheduleStopIfIdle(); }, maxWait + 50);
    restTimer.unref?.();
  };

  const ensureRemoteTail = (userId: string, host: HostRow, now: number): void => {
    const key = `${userId}:${host.id}`;
    const existing = remoteTails.get(key);
    if (existing) { existing.host = host; if (existing.child || now < existing.retryAfter) return; }
    const entry: RemoteTailEntry = existing ?? { key, userId, host, child: null, carry: "", retryAfter: 0, stopped: false };
    entry.stopped = false; entry.carry = ""; remoteTails.set(key, entry);
    let child: ChildProcess;
    try {
      child = spawnSshFn("ssh", [...sshArgs(host.config, 10), buildRemotePythonStdinCommand(host.config)]);
    } catch { entry.retryAfter = now + SSH_RETRY_BACKOFF_MS; return; }
    entry.child = child;
    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (entry.stopped) return;
      entry.carry += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (entry.carry.length > MAX_STDOUT_CARRY_BYTES) entry.carry = entry.carry.slice(-MAX_STDOUT_CARRY_BYTES);
      let nl = entry.carry.indexOf("\n");
      while (nl >= 0) {
        const line = entry.carry.slice(0, nl).trim();
        entry.carry = entry.carry.slice(nl + 1);
        if (line && line[0] === "{") {
          try {
            const obj = JSON.parse(line) as Record<string, unknown>;
            const provider = obj.provider === "codex" || obj.provider === "claude-code" || obj.provider === "agy" ? obj.provider : null;
            const sessionId = typeof obj.sessionId === "string" ? obj.sessionId.trim() : "";
            if (provider && sessionId) {
              recordSpeedEvent({
                userId: entry.userId, hostId: entry.host.id, hostName: entry.host.config.name, provider, sessionId,
                model: vModel(obj.model), deltaOutputTokens: nInt(obj.deltaOutputTokens) ?? undefined,
                deltaTotalTokens: nInt(obj.deltaTotalTokens) ?? undefined,
                cumulativeOutputTokens: nInt(obj.cumulativeOutputTokens), cumulativeTotalTokens: nInt(obj.cumulativeTotalTokens),
                seedBaseline: obj.seedBaseline === true, active: typeof obj.active === "boolean" ? obj.active : undefined,
                timestamp: nInt(obj.timestamp) ?? nowFn(),
              });
            }
          } catch { /* ignore malformed NDJSON */ }
        }
        nl = entry.carry.indexOf("\n");
      }
    });
    child.once("error", () => { if (entry.child === child) entry.child = null; entry.retryAfter = nowFn() + SSH_RETRY_BACKOFF_MS; });
    child.once("close", () => { if (entry.child === child) entry.child = null; if (!entry.stopped) entry.retryAfter = nowFn() + SSH_RETRY_BACKOFF_MS; });
    try { child.stdin?.end(buildRemoteSpeedTailScript(host.config), "utf8"); } catch { /* exited */ }
  };

  const pollLocalHost = (userId: string, host: HostRow, now: number, seenKeys: Set<string>): void => {
    for (const file of discoverLocalRecentFiles(host, now - ACTIVE_MTIME_WINDOW_MS, deps.agyBrainDir)) {
      const key = `${userId}:${host.id}:${file.filePath}`;
      seenKeys.add(key);
      const prev = localCursors.get(key);
      const isActive = file.mtimeMs >= now - ACTIVE_SESSION_MS;
      if (!prev || file.size < prev.offset) {
        const parsed = parseTailLines(file.provider, readTailLines(file.filePath, 0, file.size), file.sessionId, null);
        recordSpeedEvent({
          userId, hostId: host.id, hostName: host.config.name, provider: file.provider, sessionId: parsed.sessionId, model: parsed.model,
          ...(file.provider === "codex" ? { cumulativeOutputTokens: parsed.cumOut, cumulativeTotalTokens: parsed.cumTot } : {}),
          seedBaseline: true, active: isActive, timestamp: now,
        });
        localCursors.set(key, { offset: file.size, mtimeMs: file.mtimeMs, sessionId: parsed.sessionId, model: parsed.model, provider: file.provider, active: isActive });
      } else if (file.size > prev.offset) {
        const parsed = parseTailLines(file.provider, readTailLines(file.filePath, prev.offset, file.size), prev.sessionId, prev.model);
        recordSpeedEvent({
          userId, hostId: host.id, hostName: host.config.name, provider: file.provider, sessionId: parsed.sessionId, model: parsed.model,
          ...(file.provider === "codex" ? { cumulativeOutputTokens: parsed.cumOut, cumulativeTotalTokens: parsed.cumTot } : { deltaOutputTokens: parsed.deltaOut, deltaTotalTokens: parsed.deltaTot }),
          active: true, timestamp: now,
        });
        prev.sessionId = parsed.sessionId; prev.model = parsed.model; prev.offset = file.size; prev.mtimeMs = file.mtimeMs; prev.active = true;
      } else if (prev.active && !isActive) {
        prev.active = false;
        recordSpeedEvent({ userId, hostId: host.id, hostName: host.config.name, provider: prev.provider, sessionId: prev.sessionId, model: prev.model, active: false, timestamp: now });
      }
    }
  };

  const pollNow = (): void => {
    const now = nowFn();
    const activeUsers = getActiveUserIds(now);
    if (activeUsers.length === 0) { scheduleStopIfIdle(); return; }
    clearStopTimer();
    const seenLocalKeys = new Set<string>();
    const activeRemoteKeys = new Set<string>();
    for (const userId of activeUsers) {
      let hosts: HostRow[];
      try { hosts = listHostsFn(userId); } catch { continue; }
      for (const host of hosts) {
        if (host.config.enabled === false) continue;
        if (host.config.kind === "local") pollLocalHost(userId, host, now, seenLocalKeys);
        else if (host.config.kind === "ssh" && isHostOnlineFn(userId, host.id)) {
          activeRemoteKeys.add(`${userId}:${host.id}`);
          ensureRemoteTail(userId, host, now);
        }
      }
    }
    for (const [key, cursor] of localCursors.entries()) if (!seenLocalKeys.has(key) && now - cursor.mtimeMs > MAX_CURSOR_AGE_MS) localCursors.delete(key);
    for (const [key, entry] of remoteTails.entries()) if (!activeRemoteKeys.has(key)) { killRemoteEntry(entry); remoteTails.delete(key); }
  };

  const ensureRunning = (): void => {
    clearStopTimer();
    if (!pollTimer) {
      const kickoff = setTimeout(() => { if (pollTimer) pollNow(); }, 0);
      kickoff.unref?.();
      pollTimer = setInterval(pollNow, pollIntervalMs);
      pollTimer.unref?.();
    }
  };

  return {
    acquireStream(userId: string): () => void {
      if (!userId) return () => undefined;
      streamCounts.set(userId, (streamCounts.get(userId) ?? 0) + 1);
      ensureRunning();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const next = Math.max(0, (streamCounts.get(userId) ?? 1) - 1);
        if (next === 0) streamCounts.delete(userId); else streamCounts.set(userId, next);
        scheduleStopIfIdle();
      };
    },
    touchRest(userId: string): void {
      if (!userId) return;
      restUntilByUser.set(userId, nowFn() + restGraceMs);
      ensureRunning();
      scheduleRestCheck();
    },
    pollNow,
    stopAll,
    getState() {
      let streamCount = 0;
      for (const c of streamCounts.values()) streamCount += c;
      return { running: pollTimer !== null, streamCount, activeUsers: getActiveUserIds(nowFn()).length, remoteProcessCount: [...remoteTails.values()].filter((e) => e.child !== null).length };
    },
  };
}

const defaultAggregator = createLiveHostSpeedAggregator();
export const acquireSpeedAggregatorStream = (userId: string): (() => void) => defaultAggregator.acquireStream(userId);
export const touchSpeedAggregatorRest = (userId: string): void => defaultAggregator.touchRest(userId);
export const closeAllLiveHostSpeedAggregators = (): void => defaultAggregator.stopAll();
