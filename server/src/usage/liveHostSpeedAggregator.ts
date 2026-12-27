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
const ACTIVE_MTIME_WINDOW_MS = 90_000;
const ACTIVE_SESSION_MS = 15_000;
const MAX_TAIL_READ_BYTES = 32 * 1024;
const MAX_DISCOVERY_DIRS = 4_096;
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
from datetime import datetime
CFG = json.loads(base64.b64decode(CFG_B64).decode("utf-8"))
UUID_RE = re.compile(r'([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$', re.I)
MAX_READ, MAX_DIRS, MTIME_WIN, ACTIVE_WIN, POLL_SEC = 32768, 4096, 90.0, 15.0, 2.0

def nint(v):
    return int(round(v)) if isinstance(v, (int, float)) and not isinstance(v, bool) and v >= 0 else None

def iso_ms(v):
    if isinstance(v, (int, float)) and not isinstance(v, bool) and v > 0:
        return int(round(v * 1000 if v < 1e12 else v))
    if not isinstance(v, str) or not v.strip(): return None
    try: return int(round(datetime.fromisoformat(v.strip().replace("Z", "+00:00")).timestamp() * 1000))
    except Exception: return None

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

def codex_item_chars(pl):
    pt = str(pl.get("type") or "")
    if pt == "agent_message" or (pt == "message" and pl.get("role") == "assistant"):
        txt = pl.get("text") or pl.get("message") or pl.get("delta")
        if isinstance(txt, str): return len(txt)
        c = pl.get("content")
        return sum(len(x.get("text") or x.get("output_text") or "") for x in c if isinstance(x, dict)) if isinstance(c, list) else (len(c) if isinstance(c, str) else 0)
    if pt == "reasoning":
        tot = len(pl.get("text") or pl.get("delta") or "")
        for k in ("summary", "content"):
            c = pl.get(k)
            tot += len(c) if isinstance(c, str) else (sum(len(x.get("text") or "") for x in c if isinstance(x, dict)) if isinstance(c, list) else 0)
        return tot
    if pt in ("function_call", "custom_tool_call"):
        a = pl.get("arguments") if pl.get("arguments") is not None else pl.get("input")
        if isinstance(a, str): return len(a)
        try: return len(json.dumps(a)) if a is not None else 0
        except Exception: return 0
    return 0

def parse_lines(provider, lines, sid, model):
    cum_out = cum_tot = turn_out = turn_tot = None; d_out = d_tot = pending_est = est_total = 0
    turn_started = first_out = last_out = turn_ended = None; saw_token = saw_start = saw_end = False; by_msg = {}
    for idx, line in enumerate(lines):
        s = line.strip()
        if not s or s[0] != "{": continue
        try: rec = json.loads(s)
        except Exception: continue
        if not isinstance(rec, dict): continue
        ts = iso_ms(rec.get("timestamp"))
        if provider == "codex":
            pl = rec.get("payload") if isinstance(rec.get("payload"), dict) else {}; ts = ts or iso_ms(pl.get("timestamp"))
            rt, pt = str(rec.get("type") or ""), str(pl.get("type") or ""); model = codex_model(rec, pl) or model
            if (rt == "session_meta" or pt == "session_meta") and isinstance(pl.get("id"), str) and pl["id"].strip(): sid = pl["id"].strip()
            if pt in ("task_started", "turn_started") or rt in ("task_started", "turn_started"):
                turn_started = ts or turn_started; turn_ended = first_out = last_out = None; pending_est = est_total = 0; saw_start = True; saw_end = False
            elif pt in ("task_complete", "turn_aborted", "turn_completed") or rt == "task_complete":
                turn_ended = ts or turn_ended; saw_end = True
            elif rt == "response_item":
                ch = codex_item_chars(pl)
                if ch > 0:
                    est = max(1, (ch + 3) // 4); pending_est += est; est_total += est
                    if ts is not None: first_out = ts if first_out is None else first_out; last_out = ts if last_out is None else max(last_out, ts)
            if pt in ("token_count", "token_usage_record") or rt == "token_usage_record":
                info = pl.get("info") if isinstance(pl.get("info"), dict) else {}; is_rec = pt == "token_usage_record" or rt == "token_usage_record"
                cu = (pl.get("thread_token_usage") if isinstance(pl.get("thread_token_usage"), dict) else None) if is_rec else ((info.get("total_token_usage") if isinstance(info.get("total_token_usage"), dict) else None) or (pl.get("thread_token_usage") if isinstance(pl.get("thread_token_usage"), dict) else None))
                tu = (info.get("last_token_usage") if isinstance(info.get("last_token_usage"), dict) else None) or (pl.get("turn_token_usage") if isinstance(pl.get("turn_token_usage"), dict) else None) or (pl.get("usage") if isinstance(pl.get("usage"), dict) else None)
                if cu is not None: cum_out = nint(cu.get("output_tokens")) if nint(cu.get("output_tokens")) is not None else cum_out; cum_tot = nint(cu.get("total_tokens")) if nint(cu.get("total_tokens")) is not None else cum_tot
                if tu is not None: turn_out = nint(tu.get("output_tokens")) if nint(tu.get("output_tokens")) is not None else turn_out; turn_tot = nint(tu.get("total_tokens")) if nint(tu.get("total_tokens")) is not None else turn_tot
                if cu is not None or tu is not None:
                    saw_token = True; pending_est = 0
                    if ts is not None: first_out = ts if first_out is None else first_out; last_out = ts if last_out is None else max(last_out, ts)
        elif provider == "claude-code":
            msg = rec.get("message") if isinstance(rec.get("message"), dict) else {}; model = vmodel(msg.get("model") or rec.get("model")) or model
            u = msg.get("usage") if isinstance(msg.get("usage"), dict) else None
            if u:
                ot = nint(u.get("output_tokens")) or 0
                tt = (nint(u.get("input_tokens")) or 0) + (nint(u.get("cache_read_input_tokens")) or 0) + (nint(u.get("cache_creation_input_tokens")) or 0) + ot
                by_msg[str(msg.get("id") or rec.get("requestId") or idx)] = (ot, tt)
                if ts is not None and ot > 0: first_out = ts if first_out is None else first_out; last_out = ts if last_out is None else max(last_out, ts)
        else:
            model = vmodel(rec.get("model") or rec.get("model_name")) or model
            ot = nint(rec.get("output_tokens") if rec.get("output_tokens") is not None else rec.get("outputTokens")) or 0
            it = nint(rec.get("input_tokens") if rec.get("input_tokens") is not None else rec.get("inputTokens")) or 0
            cr = nint(rec.get("cache_read_tokens") if rec.get("cache_read_tokens") is not None else rec.get("cached_input_tokens")) or 0
            tt = nint(rec.get("total_tokens") if rec.get("total_tokens") is not None else rec.get("totalTokens")) or 0
            d_out += ot; d_tot += max(tt, it + cr + ot)
            if ts is not None and ot > 0: first_out = ts if first_out is None else first_out; last_out = ts if last_out is None else max(last_out, ts)
    if provider == "claude-code": d_out = sum(v[0] for v in by_msg.values()); d_tot = sum(v[1] for v in by_msg.values())
    return {"sid": sid, "model": model, "cum_out": cum_out, "cum_tot": cum_tot, "turn_out": turn_out, "turn_tot": turn_tot, "d_out": d_out, "d_tot": d_tot, "saw_token": saw_token, "pending_est": pending_est, "est_total": est_total, "turn_started": turn_started, "first_out": first_out, "last_out": last_out, "turn_ended": turn_ended, "saw_start": saw_start, "saw_end": saw_end}

def reconcile_codex(prev, p):
    if p["saw_start"] and not p["saw_token"]: prev["est_pending"] = 0
    if p["saw_token"]:
        if prev["seeded"] and p["cum_out"] is not None and prev["cum_out"] is not None:
            ao = max(0, p["cum_out"] - prev["cum_out"])
            at = max(ao, p["cum_tot"] - prev["cum_tot"]) if p["cum_tot"] is not None and prev["cum_tot"] is not None else ao
        else: ao = p["turn_out"] or 0; at = max(ao, p["turn_tot"] or 0)
        ro = max(0, ao - prev["est_pending"]); rt = max(ro, at - prev["est_pending"]); prev["est_pending"] = p["pending_est"]
        if p["cum_out"] is not None: prev["cum_out"] = p["cum_out"]; prev["seeded"] = True
        if p["cum_tot"] is not None: prev["cum_tot"] = p["cum_tot"]
        return ro + p["pending_est"], rt + p["pending_est"]
    prev["est_pending"] += p["est_total"]; return p["est_total"], p["est_total"]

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
            for idx, p in enumerate(projs):
                if idx >= MAX_DIRS: break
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
            for idx, c in enumerate(convs):
                if idx >= MAX_DIRS: break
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

def process_file(state, prov, fp, sid, size, mtime, now):
    prev = state.get(fp); active = mtime >= (now - ACTIVE_WIN)
    if prev is None or size < prev["offset"]:
        p = parse_lines(prov, read_tail(fp, 0, size), sid, None); active = False if p["saw_end"] else active
        state[fp] = {"prov": prov, "offset": size, "mtime": mtime, "last_act": now if active else mtime, "sid": p["sid"], "model": p["model"], "active": active, "seeded": p["cum_out"] is not None, "cum_out": p["cum_out"], "cum_tot": p["cum_tot"], "est_pending": 0}
        msg = {"provider": prov, "sessionId": p["sid"], "model": p["model"], "seedBaseline": True, "active": active, "timestamp": int(now * 1000)}
        if prov == "codex": msg["cumulativeOutputTokens"] = p["cum_out"]; msg["cumulativeTotalTokens"] = p["cum_tot"]
        for k, f in (("turnStartedAt", "turn_started"), ("turnEndedAt", "turn_ended")):
            if p[f]: msg[k] = p[f]
        emit(msg)
    elif size > prev["offset"]:
        p = parse_lines(prov, read_tail(fp, prev["offset"], size), prev["sid"], prev["model"]); nxt = not p["saw_end"]
        prev.update({"offset": size, "mtime": max(prev["mtime"], mtime), "last_act": now, "sid": p["sid"], "model": p["model"], "active": nxt})
        msg = {"provider": prov, "sessionId": p["sid"], "model": p["model"], "active": nxt, "timestamp": int(now * 1000)}
        do, dt = reconcile_codex(prev, p) if prov == "codex" else (p["d_out"], p["d_tot"])
        msg["deltaOutputTokens"] = do; msg["deltaTotalTokens"] = dt
        for k, f in (("turnStartedAt", "turn_started"), ("firstOutputAt", "first_out"), ("lastOutputAt", "last_out"), ("turnEndedAt", "turn_ended")):
            if p[f]: msg[k] = p[f]
        emit(msg)
    elif prev["active"] and max(mtime, prev["last_act"]) < (now - ACTIVE_WIN):
        prev["active"] = False; emit({"provider": prov, "sessionId": prev["sid"], "model": prev["model"], "active": False, "timestamp": int(now * 1000)})

def main():
    ch, cl, ab = os.path.expanduser(CFG.get("codexHome") or "~/.codex"), os.path.expanduser(CFG.get("claudeHome") or "~/.claude"), os.path.expanduser(CFG.get("agyBrain") or "~/.gemini/antigravity-cli/brain")
    state = {}
    while True:
        now = time.time(); seen = set()
        for prov, fp, sid, size, mtime in discover(ch, cl, ab, now - MTIME_WIN): seen.add(fp); process_file(state, prov, fp, sid, size, mtime, now)
        for fp in list(state.keys()):
            if fp in seen: continue
            prev = state[fp]
            if max(prev["mtime"], prev["last_act"]) < (now - 300.0): del state[fp]; continue
            try:
                if os.path.islink(fp): del state[fp]; continue
                st = os.lstat(fp); process_file(state, prev["prov"], fp, prev["sid"], st.st_size, st.st_mtime, now)
            except OSError:
                if prev["active"]: prev["active"] = False; emit({"provider": prev["prov"], "sessionId": prev["sid"], "model": prev["model"], "active": False, "timestamp": int(now * 1000)})
                del state[fp]
        time.sleep(POLL_SEC)

if __name__ == "__main__":
    try: main()
    except (BrokenPipeError, KeyboardInterrupt, OSError): sys.exit(0)
`;

interface LocalTailCursor {
  filePath: string; userId: string; hostId: string; hostName: string;
  offset: number; mtimeMs: number; lastActivityAt: number;
  sessionId: string; model: string | null; provider: UsageProviderId; active: boolean;
  baselineSeeded: boolean; lastCumOut: number | null; lastCumTot: number | null; estimatedPendingOut: number;
}
interface DiscoveredLocalFile { provider: UsageProviderId; filePath: string; sessionId: string; size: number; mtimeMs: number; }
interface RemoteTailEntry { key: string; userId: string; host: HostRow; child: ChildProcess | null; carry: string; retryAfter: number; stopped: boolean; }

const asRec = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const nInt = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);
const isoMs = (v: unknown): number | null => {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return Math.round(v < 1e12 ? v * 1000 : v);
  if (typeof v !== "string" || !v.trim()) return null;
  const ms = Date.parse(v.trim());
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : null;
};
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

function codexResponseItemChars(pl: Record<string, unknown>): number {
  const pt = String(pl.type ?? "");
  if (pt === "agent_message" || (pt === "message" && pl.role === "assistant")) {
    const direct = pl.text ?? pl.message ?? pl.delta;
    if (typeof direct === "string") return direct.length;
    if (typeof pl.content === "string") return pl.content.length;
    if (Array.isArray(pl.content)) {
      return pl.content.reduce((sum: number, item) => {
        const rec = asRec(item);
        const s = typeof rec?.text === "string" ? rec.text : typeof rec?.output_text === "string" ? rec.output_text : "";
        return sum + s.length;
      }, 0);
    }
    return 0;
  }
  if (pt === "reasoning") {
    let total = typeof pl.text === "string" ? pl.text.length : typeof pl.delta === "string" ? pl.delta.length : 0;
    for (const k of ["summary", "content"] as const) {
      const val = pl[k];
      if (typeof val === "string") total += val.length;
      else if (Array.isArray(val)) total += val.reduce((sum: number, item) => sum + (typeof asRec(item)?.text === "string" ? (asRec(item)!.text as string).length : 0), 0);
    }
    return total;
  }
  if (pt === "function_call" || pt === "custom_tool_call") {
    const arg = pl.arguments ?? pl.input;
    if (typeof arg === "string") return arg.length;
    if (arg !== undefined && arg !== null) try { return JSON.stringify(arg).length; } catch { return 0; }
  }
  return 0;
}

interface ParsedTailResult {
  sessionId: string; model: string | null; cumOut: number | null; cumTot: number | null;
  turnOut: number | null; turnTot: number | null; deltaOut: number; deltaTot: number;
  sawTokenCount: boolean; pendingEstOut: number; estTotalOut: number;
  turnStartedAt: number | null; firstOutputAt: number | null; lastOutputAt: number | null;
  turnEndedAt: number | null; sawTurnStart: boolean; sawTurnEnd: boolean;
}

export function parseTailLines(provider: UsageProviderId, lines: string[], curSid: string, curModel: string | null): ParsedTailResult {
  let sessionId = curSid; let model = curModel; let cumOut: number | null = null; let cumTot: number | null = null;
  let turnOut: number | null = null; let turnTot: number | null = null; let deltaOut = 0; let deltaTot = 0;
  let sawTokenCount = false; let pendingEstOut = 0; let estTotalOut = 0;
  let turnStartedAt: number | null = null; let firstOutputAt: number | null = null;
  let lastOutputAt: number | null = null; let turnEndedAt: number | null = null;
  let sawTurnStart = false; let sawTurnEnd = false;
  const byMsg = new Map<string, [number, number]>();
  const markOutTs = (ts: number | null) => {
    if (ts === null) return;
    if (firstOutputAt === null) firstOutputAt = ts;
    lastOutputAt = lastOutputAt === null ? ts : Math.max(lastOutputAt, ts);
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (!line || line[0] !== "{") continue;
    let rec: Record<string, unknown>;
    try { const parsed = JSON.parse(line); if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue; rec = parsed as Record<string, unknown>; } catch { continue; }
    let ts = isoMs(rec.timestamp);
    if (provider === "codex") {
      const pl = asRec(rec.payload) ?? {}; ts = ts ?? isoMs(pl.timestamp);
      const rt = String(rec.type ?? ""); const pt = String(pl.type ?? "");
      model = codexModelFromRecord(rec, pl) ?? model;
      if ((rt === "session_meta" || pt === "session_meta") && typeof pl.id === "string" && pl.id.trim()) sessionId = pl.id.trim();
      if (pt === "task_started" || pt === "turn_started" || rt === "task_started" || rt === "turn_started") {
        turnStartedAt = ts ?? turnStartedAt; turnEndedAt = null; firstOutputAt = null; lastOutputAt = null;
        pendingEstOut = 0; estTotalOut = 0; sawTurnStart = true; sawTurnEnd = false;
      } else if (pt === "task_complete" || pt === "turn_aborted" || pt === "turn_completed" || rt === "task_complete") {
        turnEndedAt = ts ?? turnEndedAt; sawTurnEnd = true;
      } else if (rt === "response_item") {
        const chars = codexResponseItemChars(pl);
        if (chars > 0) { const est = Math.max(1, Math.ceil(chars / 4)); pendingEstOut += est; estTotalOut += est; markOutTs(ts); }
      }
      if (pt === "token_count" || pt === "token_usage_record" || rt === "token_usage_record") {
        const isRec = rt === "token_usage_record" || pt === "token_usage_record"; const info = asRec(pl.info);
        const cu = isRec ? asRec(pl.thread_token_usage) : asRec(info?.total_token_usage) ?? asRec(pl.thread_token_usage);
        const tu = asRec(info?.last_token_usage) ?? asRec(pl.turn_token_usage) ?? asRec(pl.usage);
        if (cu) { cumOut = nInt(cu.output_tokens) ?? cumOut; cumTot = nInt(cu.total_tokens) ?? cumTot; }
        if (tu) { turnOut = nInt(tu.output_tokens) ?? turnOut; turnTot = nInt(tu.total_tokens) ?? turnTot; }
        if (cu || tu) { sawTokenCount = true; pendingEstOut = 0; markOutTs(ts); }
      }
    } else if (provider === "claude-code") {
      const msg = asRec(rec.message) ?? {}; model = vModel(msg.model ?? rec.model) ?? model; const u = asRec(msg.usage);
      if (u) {
        const outTok = nInt(u.output_tokens) ?? 0;
        const totTok = (nInt(u.input_tokens) ?? 0) + (nInt(u.cache_read_input_tokens) ?? 0) + (nInt(u.cache_creation_input_tokens) ?? 0) + outTok;
        byMsg.set(String(msg.id ?? rec.requestId ?? `l:${i}`), [outTok, totTok]);
        if (outTok > 0) markOutTs(ts);
      }
    } else {
      model = vModel(rec.model ?? rec.model_name) ?? model;
      const outTok = nInt(rec.output_tokens ?? rec.outputTokens) ?? 0; const inTok = nInt(rec.input_tokens ?? rec.inputTokens) ?? 0;
      const crTok = nInt(rec.cache_read_tokens ?? rec.cached_input_tokens) ?? 0; const totTok = nInt(rec.total_tokens ?? rec.totalTokens) ?? 0;
      deltaOut += outTok; deltaTot += Math.max(totTok, inTok + crTok + outTok);
      if (outTok > 0) markOutTs(ts);
    }
  }
  if (provider === "claude-code") for (const [o, t] of byMsg.values()) { deltaOut += o; deltaTot += t; }
  return { sessionId, model, cumOut, cumTot, turnOut, turnTot, deltaOut, deltaTot, sawTokenCount, pendingEstOut, estTotalOut, turnStartedAt, firstOutputAt, lastOutputAt, turnEndedAt, sawTurnStart, sawTurnEnd };
}

function reconcileCodexCursor(cursor: LocalTailCursor, parsed: ParsedTailResult): { deltaOut: number; deltaTot: number } {
  if (parsed.sawTurnStart && !parsed.sawTokenCount) cursor.estimatedPendingOut = 0;
  if (!parsed.sawTokenCount) { cursor.estimatedPendingOut += parsed.estTotalOut; return { deltaOut: parsed.estTotalOut, deltaTot: parsed.estTotalOut }; }
  const authOut = cursor.baselineSeeded && parsed.cumOut !== null && cursor.lastCumOut !== null ? Math.max(0, parsed.cumOut - cursor.lastCumOut) : (parsed.turnOut ?? 0);
  const authTot = cursor.baselineSeeded && parsed.cumTot !== null && cursor.lastCumTot !== null ? Math.max(authOut, parsed.cumTot - cursor.lastCumTot) : Math.max(authOut, parsed.turnTot ?? 0);
  const remOut = Math.max(0, authOut - cursor.estimatedPendingOut); const remTot = Math.max(remOut, authTot - cursor.estimatedPendingOut);
  cursor.estimatedPendingOut = parsed.pendingEstOut;
  if (parsed.cumOut !== null) { cursor.lastCumOut = parsed.cumOut; cursor.baselineSeeded = true; }
  if (parsed.cumTot !== null) cursor.lastCumTot = parsed.cumTot;
  return { deltaOut: remOut + parsed.pendingEstOut, deltaTot: remTot + parsed.pendingEstOut };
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
    for (const proj of fs.readdirSync(claudeRoot, { withFileTypes: true }).slice(0, MAX_DISCOVERY_DIRS)) {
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
    for (const conv of fs.readdirSync(agyBrain, { withFileTypes: true }).slice(0, MAX_DISCOVERY_DIRS)) {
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
                turnStartedAt: nInt(obj.turnStartedAt), firstOutputAt: nInt(obj.firstOutputAt),
                lastOutputAt: nInt(obj.lastOutputAt), turnEndedAt: nInt(obj.turnEndedAt),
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

  const processLocalFile = (userId: string, host: HostRow, file: DiscoveredLocalFile, now: number): void => {
    const key = `${userId}:${host.id}:${file.filePath}`; const prev = localCursors.get(key); const isActive = file.mtimeMs >= now - ACTIVE_SESSION_MS;
    if (!prev || file.size < prev.offset) {
      const parsed = parseTailLines(file.provider, readTailLines(file.filePath, 0, file.size), file.sessionId, null);
      const seedActive = parsed.sawTurnEnd ? false : isActive;
      recordSpeedEvent({ userId, hostId: host.id, hostName: host.config.name, provider: file.provider, sessionId: parsed.sessionId, model: parsed.model, ...(file.provider === "codex" ? { cumulativeOutputTokens: parsed.cumOut, cumulativeTotalTokens: parsed.cumTot } : {}), seedBaseline: true, active: seedActive, turnStartedAt: parsed.turnStartedAt, turnEndedAt: parsed.turnEndedAt, timestamp: now });
      localCursors.set(key, { filePath: file.filePath, userId, hostId: host.id, hostName: host.config.name, offset: file.size, mtimeMs: file.mtimeMs, lastActivityAt: seedActive ? now : file.mtimeMs, sessionId: parsed.sessionId, model: parsed.model, provider: file.provider, active: seedActive, baselineSeeded: parsed.cumOut !== null, lastCumOut: parsed.cumOut, lastCumTot: parsed.cumTot, estimatedPendingOut: 0 });
    } else if (file.size > prev.offset) {
      const parsed = parseTailLines(file.provider, readTailLines(file.filePath, prev.offset, file.size), prev.sessionId, prev.model);
      const nextActive = !parsed.sawTurnEnd;
      const deltas = file.provider === "codex" ? reconcileCodexCursor(prev, parsed) : { deltaOut: parsed.deltaOut, deltaTot: parsed.deltaTot };
      recordSpeedEvent({ userId, hostId: host.id, hostName: host.config.name, provider: file.provider, sessionId: parsed.sessionId, model: parsed.model, deltaOutputTokens: deltas.deltaOut, deltaTotalTokens: deltas.deltaTot, active: nextActive, turnStartedAt: parsed.turnStartedAt, firstOutputAt: parsed.firstOutputAt, lastOutputAt: parsed.lastOutputAt, turnEndedAt: parsed.turnEndedAt, timestamp: now });
      prev.sessionId = parsed.sessionId; prev.model = parsed.model; prev.offset = file.size; prev.mtimeMs = Math.max(prev.mtimeMs, file.mtimeMs); prev.lastActivityAt = now; prev.active = nextActive;
    } else if (prev.active && Math.max(file.mtimeMs, prev.lastActivityAt) < now - ACTIVE_SESSION_MS) {
      prev.active = false;
      recordSpeedEvent({ userId, hostId: host.id, hostName: host.config.name, provider: prev.provider, sessionId: prev.sessionId, model: prev.model, active: false, timestamp: now });
    }
  };

  const pollLocalHost = (userId: string, host: HostRow, now: number, seenKeys: Set<string>): void => {
    for (const file of discoverLocalRecentFiles(host, now - ACTIVE_MTIME_WINDOW_MS, deps.agyBrainDir)) {
      const key = `${userId}:${host.id}:${file.filePath}`;
      seenKeys.add(key); processLocalFile(userId, host, file, now);
    }
    const deactivate = (key: string, cursor: LocalTailCursor) => {
      if (cursor.active) {
        cursor.active = false;
        recordSpeedEvent({ userId, hostId: host.id, hostName: host.config.name, provider: cursor.provider, sessionId: cursor.sessionId, model: cursor.model, active: false, timestamp: now });
      }
      localCursors.delete(key);
    };
    // Re-stat existing cursors even when NTFS delays mtimeMs flush so appended bytes are read immediately.
    for (const [key, cursor] of localCursors.entries()) {
      if (cursor.userId !== userId || cursor.hostId !== host.id || seenKeys.has(key) || now - Math.max(cursor.mtimeMs, cursor.lastActivityAt) > MAX_CURSOR_AGE_MS) continue;
      try {
        const st = fs.lstatSync(cursor.filePath);
        if (st.isSymbolicLink() || !st.isFile()) { deactivate(key, cursor); continue; }
        seenKeys.add(key);
        processLocalFile(userId, host, { provider: cursor.provider, filePath: cursor.filePath, sessionId: cursor.sessionId, size: st.size, mtimeMs: Math.round(st.mtimeMs) }, now);
      } catch { deactivate(key, cursor); }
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
    for (const [key, cursor] of localCursors.entries()) if (!seenLocalKeys.has(key) && now - Math.max(cursor.mtimeMs, cursor.lastActivityAt) > MAX_CURSOR_AGE_MS) localCursors.delete(key);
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
