import type { HostConfig } from "../db/hosts.js";

export const CONDA_PATH_ENTRIES: readonly string[] = [
  "$HOME/miniconda3/bin",
  "$HOME/anaconda3/bin",
  "$HOME/miniforge3/bin",
  "/opt/conda/bin",
];

export function buildCondaPathPrefix(): string {
  return `PATH="${CONDA_PATH_ENTRIES.join(":")}:$PATH"; export PATH;`;
}

export function buildRemoteSpeedTailScript(config: HostConfig): string {
  const cfgB64 = Buffer.from(JSON.stringify({
    codexHome: config.codexHome?.trim() || "~/.codex",
    claudeHome: config.claudeHome?.trim() || "~/.claude",
    agyBrain: "~/.gemini/antigravity-cli/brain",
    paseoDir: "~/.paseo",
  }), "utf8").toString("base64");
  return `CFG_B64 = "${cfgB64}"\n${REMOTE_SPEED_TAIL_BODY}`;
}

export const REMOTE_SPEED_TAIL_BODY = String.raw`
import base64, json, os, re, sys, time
try: import fcntl
except ImportError: fcntl = None
from datetime import datetime
CFG = json.loads(base64.b64decode(CFG_B64).decode("utf-8"))
UUID_RE = re.compile(r'([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$', re.I)
SAFE_ID_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$')
MAX_READ, MAX_DIRS, MTIME_WIN, OPEN_TURN_WIN, ACTIVE_WIN, PASEO_WIN, POLL_SEC = 65536, 4096, 180.0, 180.0, 15.0, 120.0, 2.0
OPEN_STATUSES = ("active", "running", "pending", "in_progress")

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

def parse_lines(provider, lines, sid, model, cur_in_open=False, cur_turn_started=None):
    cum_out = cum_tot = turn_out = turn_tot = None; d_out = d_tot = pending_est = est_total = 0
    turn_started = cur_turn_started; first_out = last_out = turn_ended = None
    saw_token = saw_start = saw_end = False; in_open = bool(cur_in_open); by_msg = {}
    for idx, line in enumerate(lines):
        s = line.strip()
        if not s or s[0] != "{": continue
        try: rec = json.loads(s)
        except Exception: continue
        if not isinstance(rec, dict): continue
        ts = iso_ms(rec.get("timestamp") if provider != "agy" else (rec.get("created_at") if rec.get("created_at") is not None else rec.get("timestamp")))
        if provider == "codex":
            pl = rec.get("payload") if isinstance(rec.get("payload"), dict) else {}; ts = ts or iso_ms(pl.get("timestamp"))
            rt, pt = str(rec.get("type") or ""), str(pl.get("type") or ""); model = codex_model(rec, pl) or model
            if (rt == "session_meta" or pt == "session_meta") and isinstance(pl.get("id"), str) and pl["id"].strip(): sid = pl["id"].strip()
            if pt in ("task_started", "turn_started") or rt in ("task_started", "turn_started"):
                turn_started = ts or turn_started; turn_ended = first_out = last_out = None; pending_est = est_total = 0; saw_start = True; saw_end = False; in_open = True
            elif pt in ("task_complete", "turn_aborted", "turn_completed") or rt == "task_complete":
                turn_ended = ts or turn_ended; saw_end = True; in_open = False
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
            rt = str(rec.get("type") or "").lower(); role = str(msg.get("role") or "").lower()
            sr = str(msg.get("stop_reason") if msg.get("stop_reason") is not None else (rec.get("stop_reason") or "")).lower()
            mc = msg.get("content"); has_tu = isinstance(mc, list) and any(isinstance(b, dict) and b.get("type") == "tool_use" for b in mc)
            if rt == "result":
                in_open = False; saw_end = True; turn_ended = ts or turn_ended
            elif rt in ("user", "progress"):
                in_open = True; saw_start = True; saw_end = False
                if rt == "user" and rec.get("isMeta") is not True and ts is not None:
                    turn_started = ts; turn_ended = first_out = last_out = None
            elif rt == "assistant" or role == "assistant":
                if not has_tu and sr in ("end_turn", "stop_sequence"):
                    in_open = False; saw_end = True; turn_ended = ts or turn_ended
                else:
                    in_open = True; saw_start = True; saw_end = False
            u = msg.get("usage") if isinstance(msg.get("usage"), dict) else None
            if u:
                ot = nint(u.get("output_tokens")) or 0
                tt = (nint(u.get("input_tokens")) or 0) + (nint(u.get("cache_read_input_tokens")) or 0) + (nint(u.get("cache_creation_input_tokens")) or 0) + ot
                by_msg[str(msg.get("id") or rec.get("requestId") or idx)] = (ot, tt)
                if ts is not None and ot > 0: first_out = ts if first_out is None else first_out; last_out = ts if last_out is None else max(last_out, ts)
        else:
            model = vmodel(rec.get("model") or rec.get("model_name")) or model
            st_low = str(rec.get("status") or "").lower(); rtype = str(rec.get("type") or "").upper(); src = str(rec.get("source") or "").upper()
            if st_low in OPEN_STATUSES or rtype == "USER_INPUT":
                in_open = True; saw_start = True; saw_end = False
                if rtype == "USER_INPUT" and ts is not None: turn_started = ts; turn_ended = first_out = last_out = None
            elif rtype == "PLANNER_RESPONSE":
                tcs = rec.get("tool_calls"); has_tcs = isinstance(tcs, list) and len(tcs) > 0
                txt = rec.get("content") if isinstance(rec.get("content"), str) else (rec.get("text") if isinstance(rec.get("text"), str) else (rec.get("response") if isinstance(rec.get("response"), str) else ""))
                if has_tcs or not txt.strip():
                    in_open = True; saw_start = True; saw_end = False
                elif st_low == "done":
                    in_open = False; saw_end = True; turn_ended = ts or turn_ended
            elif rtype == "GENERIC" and src in ("", "MODEL", "TOOL", "ASSISTANT"):
                in_open = True; saw_start = True; saw_end = False
            elif rtype == "ERROR_MESSAGE":
                in_open = False; saw_end = True; turn_ended = ts or turn_ended
            ot = nint(rec.get("output_tokens") if rec.get("output_tokens") is not None else rec.get("outputTokens")) or 0
            it = nint(rec.get("input_tokens") if rec.get("input_tokens") is not None else rec.get("inputTokens")) or 0
            cr = nint(rec.get("cache_read_tokens") if rec.get("cache_read_tokens") is not None else rec.get("cached_input_tokens")) or 0
            tt = nint(rec.get("total_tokens") if rec.get("total_tokens") is not None else rec.get("totalTokens")) or 0
            d_out += ot; d_tot += max(tt, it + cr + ot)
            if ts is not None and ot > 0: first_out = ts if first_out is None else first_out; last_out = ts if last_out is None else max(last_out, ts)
    if provider == "claude-code": d_out = sum(v[0] for v in by_msg.values()); d_tot = sum(v[1] for v in by_msg.values())
    return {"sid": sid, "model": model, "cum_out": cum_out, "cum_tot": cum_tot, "turn_out": turn_out, "turn_tot": turn_tot, "d_out": d_out, "d_tot": d_tot, "saw_token": saw_token, "pending_est": pending_est, "est_total": est_total, "turn_started": turn_started, "first_out": first_out, "last_out": last_out, "turn_ended": turn_ended, "saw_start": saw_start, "saw_end": saw_end, "in_open": in_open, "has_open_turn": in_open}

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

def scan_agy_locks(agy_brain, now=None):
    locks = set()
    cur_now = time.time() if now is None else now
    pdir = os.path.join(os.path.dirname(os.path.normpath(agy_brain)), "presence")
    try:
        with os.scandir(pdir) as it:
            for e in it:
                try:
                    if e.is_symlink() or not e.is_file(follow_symlinks=False) or not e.name.lower().endswith(".lock"): continue
                    cid = e.name[:-5]
                    if not (SAFE_ID_RE.match(cid) and ".." not in cid): continue
                    st = e.stat(follow_symlinks=False)
                    if st.st_size > 4096: continue
                    if st.st_size == 0:
                        if fcntl is not None:
                            flags = os.O_RDWR if os.access(e.path, os.W_OK) else os.O_RDONLY
                            fd = os.open(e.path, flags)
                            try:
                                try:
                                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                                    fcntl.flock(fd, fcntl.LOCK_UN)
                                    continue
                                except BlockingIOError:
                                    pass
                            finally:
                                os.close(fd)
                        elif st.st_mtime < (cur_now - OPEN_TURN_WIN):
                            continue
                    locks.add(cid)
                except OSError: continue
    except OSError: pass
    return locks

def map_paseo_prov(raw):
    r = str(raw or "codex").strip().lower()
    if r in ("antigravity", "agy"): return "agy"
    if r in ("claude", "claude-code", "anthropic"): return "claude-code"
    return "codex"

def clean_underlying(raw):
    if not isinstance(raw, str): return None
    s = raw.strip()
    if s.startswith("plugin:"):
        try:
            p = json.loads(s[7:])
            d = p.get("data") if isinstance(p, dict) and isinstance(p.get("data"), dict) else (p if isinstance(p, dict) else {})
            for k in ("sessionId", "conversationId", "threadId"):
                v = clean_underlying(d.get(k) or (p.get(k) if isinstance(p, dict) else None))
                if v: return v
        except Exception: return None
        return None
    s = re.sub(r'^(?:agy|claude|codex):', '', s, flags=re.I).strip()
    return s if s and ".." not in s and SAFE_ID_RE.match(s) else None

def scan_paseo_active(paseo_dir, now):
    active = {}
    root = os.path.join(paseo_dir, "agents")
    cutoff = now - PASEO_WIN
    try:
        with os.scandir(root) as outer:
            for di, d in enumerate(outer):
                if di >= 500: break
                try:
                    if d.is_symlink() or not d.is_dir(follow_symlinks=False): continue
                    with os.scandir(d.path) as inner:
                        for fi, f in enumerate(inner):
                            if fi >= 4000: break
                            try:
                                if f.is_symlink() or not f.is_file(follow_symlinks=False) or not f.name.lower().endswith(".json"): continue
                                st = f.stat(follow_symlinks=False)
                                if st.st_mtime < cutoff or st.st_size <= 0 or st.st_size > 1048576: continue
                                with open(f.path, "r", encoding="utf-8-sig") as fh: data = json.load(fh)
                                if not isinstance(data, dict) or data.get("internal") is True or data.get("archivedAt"): continue
                                ls = str(data.get("lastStatus") or "").strip().lower()
                                if ls not in ("running", "active", "in_progress"): continue
                                aid = str(data.get("id") or "").strip()
                                if not aid or ".." in aid or not SAFE_ID_RE.match(aid): continue
                                ri = data.get("runtimeInfo") if isinstance(data.get("runtimeInfo"), dict) else {}
                                pe = data.get("persistence") if isinstance(data.get("persistence"), dict) else {}
                                pm = pe.get("metadata") if isinstance(pe.get("metadata"), dict) else {}
                                pp = pm.get("pluginProviderPersistence") if isinstance(pm.get("pluginProviderPersistence"), dict) else {}
                                pd = pp.get("data") if isinstance(pp.get("data"), dict) else {}
                                prov = map_paseo_prov(ri.get("provider") or pe.get("provider") or pm.get("provider") or data.get("provider"))
                                uid = None
                                for c in (ri.get("sessionId"), pe.get("sessionId"), pd.get("sessionId"), pd.get("conversationId"), pe.get("nativeHandle"), pm.get("threadId"), pm.get("sessionId"), pm.get("conversationId")):
                                    uid = clean_underlying(c)
                                    if uid: break
                                sid = (("agy:" if prov == "agy" else "claude:" if prov == "claude-code" else "") + uid) if uid else ("paseo:" + aid)
                                cfg = data.get("config") if isinstance(data.get("config"), dict) else {}
                                active[(prov, sid)] = vmodel(cfg.get("model") or ri.get("model"))
                            except Exception: continue
                except OSError: continue
    except OSError: pass
    return active

def discover(codex_home, claude_home, agy_brain, cutoff, locked_convs=()):
    found = []; locked_set = set(locked_convs)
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
    for sub in ("sessions", "archived_sessions", "archived"): walk_codex(os.path.join(codex_home, sub), 0)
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
                                if f.is_symlink(): continue
                                if f.is_file(follow_symlinks=False) and f.name.lower().endswith(".jsonl"):
                                    st = f.stat(follow_symlinks=False)
                                    if st.st_mtime >= cutoff: found.append(("claude-code", f.path, "claude:" + f.name[:-6], st.st_size, st.st_mtime))
                                elif f.is_dir(follow_symlinks=False):
                                    sdir = os.path.join(f.path, "subagents")
                                    if not os.path.islink(sdir) and os.path.isdir(sdir):
                                        with os.scandir(sdir) as sfiles:
                                            for sf in sfiles:
                                                try:
                                                    if sf.is_symlink() or not sf.is_file(follow_symlinks=False) or not sf.name.lower().endswith(".jsonl"): continue
                                                    sst = sf.stat(follow_symlinks=False)
                                                    if sst.st_mtime >= cutoff: found.append(("claude-code", sf.path, "claude:" + f.name + ":sub:" + sf.name[:-6], sst.st_size, sst.st_mtime))
                                                except OSError: continue
                            except OSError: continue
                except OSError: continue
    except OSError: pass
    try:
        with os.scandir(agy_brain) as convs:
            for idx, c in enumerate(convs):
                if idx >= MAX_DIRS: break
                try:
                    if c.is_symlink() or not c.is_dir(follow_symlinks=False): continue
                    is_lk = c.name in locked_set
                    for fn in ("transcript_full.jsonl", "transcript.jsonl"):
                        fp = os.path.join(c.path, ".system_generated", "logs", fn)
                        if not os.path.islink(fp) and os.path.isfile(fp):
                            st = os.stat(fp)
                            if st.st_size > 0 and (st.st_mtime >= cutoff or is_lk):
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

def process_file(state, prov, fp, sid, size, mtime, now, is_locked=False):
    prev = state.get(fp); recent_active = mtime >= (now - ACTIVE_WIN)
    if prev is None or size < prev["offset"]:
        p = parse_lines(prov, read_tail(fp, 0, size), sid, None, False, None)
        in_open = bool(p["in_open"] or is_locked)
        active = True if is_locked else ((mtime >= (now - OPEN_TURN_WIN)) if p["in_open"] else (False if p["saw_end"] else recent_active))
        state[fp] = {"prov": prov, "offset": size, "mtime": mtime, "last_act": now if active else mtime, "sid": p["sid"], "model": p["model"], "active": active, "in_open": in_open, "turn_started": p["turn_started"], "seeded": p["cum_out"] is not None, "cum_out": p["cum_out"], "cum_tot": p["cum_tot"], "est_pending": 0}
        msg = {"provider": prov, "sessionId": p["sid"], "model": p["model"], "seedBaseline": True, "active": active, "inOpenTurn": in_open, "timestamp": int(now * 1000)}
        if prov == "codex": msg["cumulativeOutputTokens"] = p["cum_out"]; msg["cumulativeTotalTokens"] = p["cum_tot"]
        for k, f in (("turnStartedAt", "turn_started"), ("turnEndedAt", "turn_ended")):
            if p[f]: msg[k] = p[f]
        emit(msg)
    elif size > prev["offset"]:
        p = parse_lines(prov, read_tail(fp, prev["offset"], size), prev["sid"], prev["model"], prev["in_open"], prev["turn_started"])
        in_open = bool(p["in_open"] or is_locked); nxt = True if (in_open or not p["saw_end"]) else False
        prev.update({"offset": size, "mtime": max(prev["mtime"], mtime), "last_act": now, "sid": p["sid"], "model": p["model"], "active": nxt, "in_open": in_open, "turn_started": p["turn_started"]})
        msg = {"provider": prov, "sessionId": p["sid"], "model": p["model"], "active": nxt, "inOpenTurn": in_open, "timestamp": int(now * 1000)}
        do, dt = reconcile_codex(prev, p) if prov == "codex" else (p["d_out"], p["d_tot"])
        msg["deltaOutputTokens"] = do; msg["deltaTotalTokens"] = dt
        for k, f in (("turnStartedAt", "turn_started"), ("firstOutputAt", "first_out"), ("lastOutputAt", "last_out"), ("turnEndedAt", "turn_ended")):
            if p[f]: msg[k] = p[f]
        emit(msg)
    elif is_locked and not prev["active"]:
        prev["active"] = True; prev["in_open"] = True; prev["last_act"] = now
        emit({"provider": prov, "sessionId": prev["sid"], "model": prev["model"], "active": True, "inOpenTurn": True, "timestamp": int(now * 1000)})
    elif prev["active"] and not is_locked:
        win = OPEN_TURN_WIN if prev["in_open"] else ACTIVE_WIN
        if max(mtime, prev["last_act"]) < (now - win):
            prev["active"] = False; prev["in_open"] = False
            emit({"provider": prov, "sessionId": prev["sid"], "model": prev["model"], "active": False, "inOpenTurn": False, "timestamp": int(now * 1000)})

def main():
    ch, cl = os.path.expanduser(CFG.get("codexHome") or "~/.codex"), os.path.expanduser(CFG.get("claudeHome") or "~/.claude")
    ab, pd = os.path.expanduser(CFG.get("agyBrain") or "~/.gemini/antigravity-cli/brain"), os.path.expanduser(CFG.get("paseoDir") or "~/.paseo")
    state = {}; synth_active = {}
    while True:
        now = time.time(); seen = set(); locks = scan_agy_locks(ab, now)
        for prov, fp, sid, size, mtime in discover(ch, cl, ab, now - MTIME_WIN, locks):
            seen.add(fp); is_lk = prov == "agy" and sid.startswith("agy:") and sid[4:] in locks
            process_file(state, prov, fp, sid, size, mtime, now, is_lk)
        for fp in list(state.keys()):
            if fp in seen: continue
            prev = state[fp]; is_lk = prev["prov"] == "agy" and prev["sid"].startswith("agy:") and prev["sid"][4:] in locks
            if not is_lk and max(prev["mtime"], prev["last_act"]) < (now - 300.0): del state[fp]; continue
            try:
                if os.path.islink(fp): del state[fp]; continue
                st = os.lstat(fp); process_file(state, prev["prov"], fp, prev["sid"], st.st_size, st.st_mtime, now, is_lk)
            except OSError:
                if prev["active"]: prev["active"] = False; emit({"provider": prev["prov"], "sessionId": prev["sid"], "model": prev["model"], "active": False, "inOpenTurn": False, "timestamp": int(now * 1000)})
                del state[fp]
        file_active = {(v["prov"], v["sid"]) for v in state.values() if v["active"]}
        cur_synth = {("agy", "agy:" + cid): None for cid in locks}
        cur_synth.update(scan_paseo_active(pd, now))
        for key, mod in cur_synth.items():
            if key in file_active: synth_active[key] = now; continue
            last_emitted = synth_active.get(key)
            if last_emitted is None or (now - last_emitted) >= 20.0:
                synth_active[key] = now; emit({"provider": key[0], "sessionId": key[1], "model": mod, "active": True, "inOpenTurn": True, "timestamp": int(now * 1000)})
        for key in list(synth_active.keys()):
            if key not in cur_synth:
                del synth_active[key]
                if key not in file_active: emit({"provider": key[0], "sessionId": key[1], "model": None, "active": False, "inOpenTurn": False, "timestamp": int(now * 1000)})
        time.sleep(POLL_SEC)

if __name__ == "__main__":
    try: main()
    except (BrokenPipeError, KeyboardInterrupt, OSError): sys.exit(0)
`;
