import type { UsageCursorMap } from "./types.js";

/**
 * ADR 0028 §2.4 + R2 Track 4: Bounded incremental remote Python usage summary script.
 *
 * - Supports embedded base64 cursor payload (when piped via stdin by `collectorRemote.ts`)
 *   and falls back to reading JSON cursors from `sys.stdin` (for direct `-c` invocations).
 * - Uses O(1) Head(64KB) + Tail(256KB) fast reader for Codex `.jsonl > 320KB`, skipping
 *   giant `response_item` payloads once `user_title` is captured.
 * - Walks `~/.codex/sessions`, `~/.codex/archived_sessions`, `~/.codex/archived`
 *   (sorting YYYY/MM/DD descending), read-only Codex SQLite fallback, `~/.claude/projects`,
 *   and `~/.gemini/antigravity-cli/brain`.
 * - Enforces a 22s soft deadline returning valid partial JSON so cursors persist incrementally.
 * - Strictly sets `follow_symlinks=False` everywhere to prevent symlink escapes.
 */
const REMOTE_USAGE_SYNC_SCRIPT_SRC = String.raw`
import base64, datetime, json, os, re, sqlite3, sys, time

MAX_DEPTH = 4
MAX_PROJECTS = 2000
MAX_SCAN = 10000
MAX_CANDIDATES = 5000
CODEX_FAST_HEAD = 65536
CODEX_FAST_TAIL = 262144
CODEX_FAST_THRESHOLD = CODEX_FAST_HEAD + CODEX_FAST_TAIL
CLAUDE_MAX_BYTES = 16777216
AGY_MAX_BYTES = 16777216
SOFT_DEADLINE_SEC = 22.0
UUID_RE = re.compile(r'([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$', re.I)
INTERNAL_TAGS = (
    r'chat-history-summary|chat_history_summary|CONTEXT_SUMMARY|SYSTEM_MESSAGE|'
    r'ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|EPHEMERAL_MESSAGE|environment_context|'
    r'user_instructions|instructions|permissions\s+instructions|collaboration_mode|'
    r'system_instruction|AGENTS_MD|turn_aborted|skill|attached_files|image|'
    r'system-reminder|local-command-caveat|local-command-stdout|local-command-stderr|'
    r'command-name|command-message|command-args'
)
SYS_XML_RE = re.compile(r'<(' + INTERNAL_TAGS + r')\b[^>]*>[\s\S]*?</\1\s*>', re.I)
USER_REQ_BLOCK_RE = re.compile(r'<USER_REQUEST\b[^>]*>([\s\S]*?)</USER_REQUEST\s*>', re.I)
USER_REQ_TAG_RE = re.compile(r'</?USER_REQUEST\b[^>]*>', re.I)
SYS_LEAD_CLOSE_RE = re.compile(r'^\s*</(?:' + INTERNAL_TAGS + r')\s*>', re.I)
SYS_STRAY_CLOSE_RE = re.compile(r'</(?:' + INTERNAL_TAGS + r')\s*>', re.I)
SYS_LEAD_OPEN_RE = re.compile(r'^\s*<(?:' + INTERNAL_TAGS + r')\b[^>]*>[\s\S]*$', re.I)
SYS_OPEN_RE = re.compile(r'^<\s*(?:' + INTERNAL_TAGS + r')\b[^>]*>', re.I)
AGENTS_MD_RE = re.compile(r'^#\s*AGENTS\.md\s+instructions\b', re.I)

def to_ms(v):
    if isinstance(v, (int, float)) and v > 0:
        return int(round(v * 1000)) if v < 100000000000 else int(round(v))
    if isinstance(v, str) and v.strip():
        try:
            return int(round(datetime.datetime.fromisoformat(v.strip().replace("Z", "+00:00")).timestamp() * 1000))
        except Exception:
            return None
    return None

def nint(v):
    return int(round(v)) if isinstance(v, (int, float)) and not isinstance(v, bool) and v >= 0 else None

def ws_label(raw):
    if not isinstance(raw, str) or not raw.strip():
        return None
    norm = raw.strip().replace("\\", "/").rstrip("/")
    base = os.path.basename(norm)
    if not base or base in (".", "..") or re.match(r'^[A-Za-z]:$', base):
        return None
    return base[:80]

def strip_paired_xml(text):
    cur = text
    for _ in range(4):
        nxt = SYS_XML_RE.sub(" ", cur)
        if nxt == cur:
            break
        cur = nxt
    return cur

def clip_title(raw):
    if not isinstance(raw, str):
        return ""
    cleaned = strip_paired_xml(raw)
    ur = USER_REQ_BLOCK_RE.search(cleaned)
    if ur is not None:
        cleaned = strip_paired_xml(ur.group(1))
    cleaned = USER_REQ_TAG_RE.sub(" ", cleaned)
    cleaned = SYS_STRAY_CLOSE_RE.sub(" ", cleaned)
    while SYS_LEAD_CLOSE_RE.match(cleaned):
        cleaned = SYS_LEAD_CLOSE_RE.sub("", cleaned, count=1)
    cleaned = SYS_LEAD_OPEN_RE.sub("", cleaned).strip()
    if not cleaned or AGENTS_MD_RE.match(cleaned):
        return ""
    lines = [
        l.strip() for l in cleaned.splitlines()
        if l.strip() and not l.strip().startswith("<") and not SYS_OPEN_RE.match(l.strip()) and not AGENTS_MD_RE.match(l.strip())
    ]
    return " ".join(lines)[:120] if lines else ""

def valid_model(v):
    if not isinstance(v, str):
        return None
    s = v.strip()
    return None if not s or s.lower() in ("unknown", "null", "none") else s[:128]

def extract_codex_model(rec, pl):
    info = pl.get("info") if isinstance(pl.get("info"), dict) else {}
    bi = pl.get("base_instructions") if isinstance(pl.get("base_instructions"), dict) else {}
    prov = bi.get("provenance") if isinstance(bi.get("provenance"), dict) else {}
    st = pl.get("state") if isinstance(pl.get("state"), dict) else {}
    scollab = st.get("collaboration_mode") if isinstance(st.get("collaboration_mode"), dict) else {}
    settings = pl.get("settings") if isinstance(pl.get("settings"), dict) else {}
    tsettings = pl.get("thread_settings") if isinstance(pl.get("thread_settings"), dict) else {}
    collab = pl.get("collaboration_mode") if isinstance(pl.get("collaboration_mode"), dict) else {}
    csettings = collab.get("settings") if isinstance(collab.get("settings"), dict) else {}
    usage = pl.get("usage") if isinstance(pl.get("usage"), dict) else {}
    cfg = pl.get("config") if isinstance(pl.get("config"), dict) else {}
    resp = pl.get("response") if isinstance(pl.get("response"), dict) else {}
    for cand in (
        pl.get("model"), pl.get("model_name"), pl.get("model_slug"), pl.get("default_model"),
        prov.get("model"), scollab.get("model"), collab.get("model"), csettings.get("model"),
        info.get("model"), info.get("model_name"), info.get("model_slug"),
        settings.get("model"), tsettings.get("model"),
        usage.get("model"), cfg.get("model"), resp.get("model"),
        rec.get("model"), rec.get("model_name"), rec.get("model_slug"),
    ):
        m = valid_model(cand)
        if m:
            return m
    return None

def extract_user_text(content):
    if isinstance(content, str):
        return clip_title(content)
    if isinstance(content, list):
        for part in content:
            if isinstance(part, str):
                t = clip_title(part)
                if t:
                    return t
            elif isinstance(part, dict):
                t = clip_title(part.get("text") or part.get("input_text") or part.get("content") or "")
                if t:
                    return t
    return ""

def bump_slice(bm, sm, it, cr, cw, ot, rt, tt):
    if tt <= 0 and it <= 0 and ot <= 0: return
    k = sm or "unknown"
    sl = bm.get(k)
    if sl is None:
        sl = {"model": k, "turnCount": 0, "inputTokens": 0, "cachedInputTokens": 0, "cacheWriteTokens": 0, "outputTokens": 0, "reasoningTokens": 0, "totalTokens": 0}
        bm[k] = sl
    sl["turnCount"] += 1; sl["inputTokens"] += it; sl["cachedInputTokens"] += cr
    sl["cacheWriteTokens"] += cw; sl["outputTokens"] += ot; sl["reasoningTokens"] += rt; sl["totalTokens"] += tt

def finish_slices(bm, fallback):
    raw = sorted(bm.values(), key=lambda x: (-x["totalTokens"], x["model"]))
    mu = raw if any(s["model"] != "unknown" for s in raw) else []
    return mu, next((s["model"] for s in mu if s["model"] != "unknown"), fallback)

def parse_codex_file(fpath, fname, mtime_ms, size):
    m = UUID_RE.search(fname)
    sid = m.group(1) if m else (fname[:-6] if fname.endswith(".jsonl") else fname)
    explicit_title = ""
    user_title = ""
    cwd = model = rate_limits = None
    observed_models = []
    by_model = {}
    started = last_act = None
    task_started = task_complete = user_msgs = 0
    in_t = cached_t = write_t = out_t = reason_t = tot_t = 0
    has_sample = False

    def add_slice(s_model, d_in, d_cached, d_write, d_out, d_reason, d_tot):
        bump_slice(by_model, s_model, d_in, d_cached, d_write, d_out, d_reason, d_tot)

    def feed_line(raw_line):
        nonlocal sid, explicit_title, user_title, cwd, model, rate_limits, started, last_act
        nonlocal task_started, task_complete, user_msgs, in_t, cached_t, write_t, out_t, reason_t, tot_t, has_sample
        line = raw_line.decode("utf-8", errors="replace").strip() if isinstance(raw_line, (bytes, bytearray)) else raw_line.strip()
        if not line or line[0] != "{":
            return
        if (
            user_title and '"response_item"' in line and '"token_count"' not in line
            and '"token_usage_record"' not in line and '"session_meta"' not in line
            and '"turn_context"' not in line and '"thread_settings_applied"' not in line
        ):
            return
        try:
            rec = json.loads(line)
        except Exception:
            return
        if not isinstance(rec, dict):
            return
        ts = to_ms(rec.get("timestamp"))
        if ts:
            started = ts if started is None else min(started, ts)
            last_act = ts if last_act is None else max(last_act, ts)
        pl = rec.get("payload")
        rt = str(rec.get("type") or "")
        if not isinstance(pl, dict):
            dm = valid_model(rec.get("model") or rec.get("model_name") or rec.get("model_slug"))
            if dm:
                model = dm
                if dm not in observed_models:
                    observed_models.append(dm)
            if rt == "task_started":
                task_started += 1
            elif rt == "task_complete":
                task_complete += 1
            return
        pts = to_ms(pl.get("timestamp"))
        if pts:
            started = pts if started is None else min(started, pts)
            last_act = pts if last_act is None else max(last_act, pts)
        dm = extract_codex_model(rec, pl)
        if dm:
            model = dm
            if dm not in observed_models:
                observed_models.append(dm)
        pt = str(pl.get("type") or "")
        if rt == "session_meta" or pt == "session_meta":
            if isinstance(pl.get("id"), str) and pl["id"].strip():
                sid = pl["id"].strip()
            if isinstance(pl.get("cwd"), str) and pl["cwd"].strip():
                cwd = pl["cwd"].strip()
            if not explicit_title and isinstance(pl.get("title"), str):
                explicit_title = clip_title(pl["title"])
            return
        if rt in ("turn_context", "thread_settings_applied") or pt in ("turn_context", "thread_settings_applied"):
            if not cwd and isinstance(pl.get("cwd"), str) and pl["cwd"].strip():
                cwd = pl["cwd"].strip()
            return
        if rt == "task_started" or pt == "task_started":
            task_started += 1
            return
        if rt == "task_complete" or pt == "task_complete":
            task_complete += 1
            return
        if (pt == "message" and pl.get("role") == "user") or pt == "user_message" or rt == "user_message":
            cand = extract_user_text(pl.get("content") if pl.get("content") is not None else (pl.get("message") or pl.get("text")))
            if cand:
                user_msgs += 1
                if not user_title:
                    user_title = cand
            return
        if pt in ("token_count", "token_usage_record") or rt == "token_usage_record":
            if isinstance(pl.get("rate_limits"), dict):
                rate_limits = {"raw": pl["rate_limits"], "sampledAt": ts or mtime_ms}
            is_rec = pt == "token_usage_record" or rt == "token_usage_record"
            info = pl.get("info") if isinstance(pl.get("info"), dict) else None
            tu = None
            if is_rec:
                for k in ("thread_token_usage", "turn_token_usage", "usage"):
                    if isinstance(pl.get(k), dict):
                        tu = pl[k]
                        break
            elif info and isinstance(info.get("total_token_usage"), dict):
                tu = info["total_token_usage"]
            else:
                for k in ("thread_token_usage", "turn_token_usage", "usage"):
                    if isinstance(pl.get(k), dict):
                        tu = pl[k]
                        break
            if tu is None and (nint(pl.get("input_tokens")) is not None or nint(pl.get("output_tokens")) is not None):
                tu = pl
            if tu is not None:
                has_sample = True
                nin = nint(tu.get("input_tokens"))
                nc = nint(tu.get("cached_input_tokens"))
                cw = nint(tu.get("cache_write_input_tokens"))
                if cw is None:
                    cw = nint(tu.get("cache_creation_input_tokens"))
                nout = nint(tu.get("output_tokens"))
                ro = nint(tu.get("reasoning_output_tokens"))
                if ro is None:
                    ro = nint(tu.get("reasoning_tokens"))
                rtot = nint(tu.get("total_tokens"))
                nxt_in = nin if nin is not None else in_t
                nxt_cached = nc if nc is not None else cached_t
                nxt_write = cw if cw is not None else write_t
                nxt_out = nout if nout is not None else out_t
                nxt_reason = ro if ro is not None else reason_t
                nxt_tot = rtot if rtot is not None else (nxt_in + nxt_out)
                add_slice(model, max(0, nxt_in - in_t), max(0, nxt_cached - cached_t), max(0, nxt_write - write_t), max(0, nxt_out - out_t), max(0, nxt_reason - reason_t), max(0, nxt_tot - tot_t, max(0, nxt_in - in_t) + max(0, nxt_out - out_t)))
                in_t, cached_t, write_t, out_t, reason_t, tot_t = nxt_in, nxt_cached, nxt_write, nxt_out, nxt_reason, nxt_tot

    with open(fpath, "rb") as fh:
        if size <= CODEX_FAST_THRESHOLD:
            for raw_line in fh:
                feed_line(raw_line)
        else:
            head_bytes = fh.read(CODEX_FAST_HEAD)
            for part in head_bytes.splitlines():
                feed_line(part)
            fh.seek(max(CODEX_FAST_HEAD, size - CODEX_FAST_TAIL))
            fh.readline()
            for raw_line in fh:
                feed_line(raw_line)

    if not has_sample and not rate_limits:
        return None, None
    turns = task_started if task_started > 0 else (user_msgs if user_msgs > 0 else (task_complete if task_complete > 0 else (1 if has_sample else 0)))
    resolved_last = last_act or mtime_ms
    resolved_started = min(started, resolved_last) if started is not None else None
    session = None
    if tot_t > 0 or in_t > 0 or out_t > 0:
        model_usage, dom_model = finish_slices(by_model, model)
        session = {
            "provider": "codex", "sessionId": sid, "title": explicit_title or user_title or "Codex session",
            "workspaceLabel": ws_label(cwd), "model": dom_model, "models": observed_models, "modelUsage": model_usage,
            "turnCount": turns,
            "inputTokens": in_t, "cachedInputTokens": cached_t, "cacheWriteTokens": write_t,
            "outputTokens": out_t, "reasoningTokens": reason_t, "totalTokens": max(tot_t, in_t + out_t),
            "startedAt": resolved_started, "lastActivityAt": resolved_last,
            "sourceMtimeMs": mtime_ms, "sourceSize": size
        }
    return session, rate_limits

def find_highest_sqlite(codex_home, prefix):
    pat = re.compile(r'^' + prefix + r'_(\d+)\.sqlite$', re.I)
    best = None
    best_num = -1
    try:
        for e in os.scandir(codex_home):
            if e.is_symlink() or not e.is_file(follow_symlinks=False):
                continue
            m = pat.match(e.name)
            if m:
                n = int(m.group(1))
                if n >= best_num:
                    best_num = n
                    best = e.path
    except OSError:
        return None
    return best

def collect_codex_sqlite(codex_home, codex_cursors, sessions):
    state_db = find_highest_sqlite(codex_home, "state")
    if not state_db:
        return 0
    by_sid = {s["sessionId"]: s for s in sessions}
    turn_counts = {}
    hist_db = find_highest_sqlite(codex_home, "thread_history")
    if hist_db:
        try:
            hconn = sqlite3.connect("file:" + hist_db + "?mode=ro", uri=True, timeout=2.0)
            for tid, cnt in hconn.execute("SELECT thread_id, COUNT(*) FROM thread_turns GROUP BY thread_id"):
                if tid and cnt:
                    turn_counts[str(tid)] = int(cnt)
            hconn.close()
        except Exception:
            pass
    skipped = 0
    try:
        conn = sqlite3.connect("file:" + state_db + "?mode=ro", uri=True, timeout=2.0)
        cols = {str(r[1]) for r in conn.execute("PRAGMA table_info(threads)")}
        if "id" not in cols or "tokens_used" not in cols:
            conn.close()
            return 0
        def col(c):
            return c if c in cols else ("NULL AS " + c)
        sql = "SELECT id, tokens_used, %s, %s, %s, %s, %s, %s, %s, %s, %s FROM threads WHERE tokens_used > 0" % (
            col("model"), col("cwd"), col("title"), col("name"), col("first_user_message"),
            col("created_at"), col("created_at_ms"), col("updated_at"), col("updated_at_ms"),
        )
        for row in conn.execute(sql):
            sid = str(row[0] or "").strip()
            tok = nint(row[1]) or 0
            if not sid or tok <= 0:
                continue
            model = valid_model(row[2])
            turns = turn_counts.get(sid, 1)
            ex = by_sid.get(sid)
            if ex is not None:
                if not ex.get("model") and model:
                    ex["model"] = model
                    if model not in ex["models"]:
                        ex["models"].append(model)
                if turns > ex.get("turnCount", 0):
                    ex["turnCount"] = turns
                continue
            updated_ms = to_ms(row[10] if row[10] is not None else row[9]) or int(time.time() * 1000)
            started_ms = to_ms(row[8] if row[8] is not None else row[7])
            cur = codex_cursors.get(sid)
            if isinstance(cur, list) and len(cur) == 2 and cur[0] == updated_ms and cur[1] == tok:
                skipped += 1
                continue
            title = clip_title(row[4] or row[5] or row[6] or "") or "Codex session"
            sessions.append({
                "provider": "codex", "sessionId": sid, "title": title,
                "workspaceLabel": ws_label(row[3]), "model": model, "models": [model] if model else [],
                "turnCount": max(1, turns),
                "inputTokens": tok, "cachedInputTokens": 0, "cacheWriteTokens": 0,
                "outputTokens": 0, "reasoningTokens": 0, "totalTokens": tok,
                "startedAt": started_ms, "lastActivityAt": updated_ms,
                "sourceMtimeMs": updated_ms, "sourceSize": tok
            })
        conn.close()
    except Exception:
        pass
    return skipped

def parse_claude_file(fpath, native_id, mtime_ms, size):
    by_msg = {}
    model = cwd = None
    observed_models = []
    title = ""
    started = last_act = None
    user_turns = 0
    with open(fpath, "rb") as fh:
        if size > CLAUDE_MAX_BYTES:
            fh.seek(size - CLAUDE_MAX_BYTES)
            fh.readline()
        for idx, raw_line in enumerate(fh):
            line = raw_line.decode("utf-8", errors="replace").strip()
            if not line or line[0] != "{":
                continue
            try:
                entry = json.loads(line)
            except Exception:
                continue
            if not isinstance(entry, dict):
                continue
            if isinstance(entry.get("cwd"), str) and entry["cwd"].strip():
                cwd = entry["cwd"].strip()
            for tk in ("customTitle", "slug", "title", "summary"):
                if isinstance(entry.get(tk), str) and entry[tk].strip():
                    title = clip_title(entry[tk])
                    break
            ts = to_ms(entry.get("timestamp", entry.get("createdAt", entry.get("created_at"))))
            if ts:
                started = ts if started is None else min(started, ts)
                last_act = ts if last_act is None else max(last_act, ts)
            msg = entry.get("message") if isinstance(entry.get("message"), dict) else {}
            role = str(msg.get("role", entry.get("type", ""))).lower()
            if role == "user" and entry.get("isMeta") is not True:
                user_turns += 1
                continue
            if role != "assistant":
                continue
            msg_model = msg.get("model").strip() if isinstance(msg.get("model"), str) and msg["model"].strip() else None
            if msg_model:
                model = msg_model
                if msg_model not in observed_models:
                    observed_models.append(msg_model)
            usage = msg.get("usage") if isinstance(msg.get("usage"), dict) else None
            if not usage:
                continue
            mid = msg.get("id") if isinstance(msg.get("id"), str) and msg["id"].strip() else None
            rid = entry.get("requestId") if isinstance(entry.get("requestId"), str) and entry["requestId"].strip() else None
            key = ("m:" + mid) if mid else (("r:" + rid) if rid else ("l:" + str(idx)))
            prev_m = by_msg[key][4] if key in by_msg else None
            by_msg[key] = (
                nint(usage.get("input_tokens")) or 0,
                nint(usage.get("cache_read_input_tokens")) or 0,
                nint(usage.get("cache_creation_input_tokens")) or 0,
                nint(usage.get("output_tokens")) or 0,
                msg_model or prev_m or model,
            )
    if not by_msg:
        return None
    by_model = {}
    for v in by_msg.values():
        bump_slice(by_model, v[4], v[0], v[1], v[2], v[3], 0, v[0] + v[1] + v[2] + v[3])
    model_usage, dom_model = finish_slices(by_model, model)
    in_t = sum(v[0] for v in by_msg.values())
    cached_t = sum(v[1] for v in by_msg.values())
    write_t = sum(v[2] for v in by_msg.values())
    out_t = sum(v[3] for v in by_msg.values())
    tot_t = in_t + cached_t + write_t + out_t
    if tot_t <= 0:
        return None
    return {
        "provider": "claude-code", "sessionId": "claude:" + native_id,
        "title": title or "Claude Code session", "workspaceLabel": ws_label(cwd), "model": dom_model, "models": observed_models, "modelUsage": model_usage,
        "turnCount": max(user_turns, len(by_msg)),
        "inputTokens": in_t, "cachedInputTokens": cached_t, "cacheWriteTokens": write_t,
        "outputTokens": out_t, "reasoningTokens": 0, "totalTokens": tot_t,
        "startedAt": started, "lastActivityAt": last_act or mtime_ms,
        "sourceMtimeMs": mtime_ms, "sourceSize": size
    }

def parse_agy_file(fpath, cid, mtime_ms, size):
    model = ws = title = user_title = None
    observed_models = []
    by_model = {}
    started = last_act = None
    model_turns = user_turns = in_t = cr_t = cw_t = out_t = reason_t = dtot = 0
    with open(fpath, "rb") as fh:
        if size > AGY_MAX_BYTES:
            fh.seek(size - AGY_MAX_BYTES)
            fh.readline()
        for raw_line in fh:
            line = raw_line.decode("utf-8", errors="replace").strip()
            if not line or line[0] != "{":
                continue
            try:
                obj = json.loads(line)
            except Exception:
                continue
            if not isinstance(obj, dict):
                continue
            ts = to_ms(obj.get("created_at") if obj.get("created_at") is not None else obj.get("timestamp"))
            if ts:
                started = ts if started is None else min(started, ts)
                last_act = ts if last_act is None else max(last_act, ts)
            if not ws:
                w = obj.get("workspace") or obj.get("cwd") or obj.get("project_path")
                if isinstance(w, str) and w.strip():
                    ws = ws_label(w)
            if not title and isinstance(obj.get("title"), str):
                title = clip_title(obj["title"]) or None
            src = str(obj.get("source") or "").upper()
            tp = str(obj.get("type") or "").upper()
            if src in ("USER_EXPLICIT", "USER") or tp == "USER_INPUT":
                user_turns += 1
                if not user_title and isinstance(obj.get("content"), str):
                    user_title = clip_title(obj["content"]) or None
            rm = valid_model(obj.get("model") or obj.get("model_name"))
            if rm:
                model = rm
                if rm not in observed_models:
                    observed_models.append(rm)
            it = nint(obj.get("input_tokens") if obj.get("input_tokens") is not None else obj.get("inputTokens")) or 0
            cr = nint(obj.get("cache_read_tokens") if obj.get("cache_read_tokens") is not None else obj.get("cached_input_tokens")) or 0
            cw = nint(obj.get("cache_write_tokens") if obj.get("cache_write_tokens") is not None else obj.get("cache_creation_input_tokens")) or 0
            ot = nint(obj.get("output_tokens") if obj.get("output_tokens") is not None else obj.get("outputTokens")) or 0
            rt = nint(obj.get("reasoning_tokens") if obj.get("reasoning_tokens") is not None else obj.get("reasoning_output_tokens")) or 0
            tt = nint(obj.get("total_tokens") if obj.get("total_tokens") is not None else obj.get("totalTokens")) or 0
            if it > 0 or cr > 0 or cw > 0 or ot > 0 or tt > 0:
                row_tot = max(tt, it + cr + cw + ot)
                model_turns += 1; in_t += it; cr_t += cr; cw_t += cw; out_t += ot; reason_t += rt; dtot += row_tot
                bump_slice(by_model, rm or model, it, cr, cw, ot, rt, row_tot)
    total = max(dtot, in_t + cr_t + cw_t + out_t)
    if total <= 0:
        return None
    model_usage, dom_model = finish_slices(by_model, model)
    return {
        "provider": "agy", "sessionId": "agy:" + cid,
        "title": title or user_title or ("AGY session " + cid[:8]),
        "workspaceLabel": ws, "model": dom_model, "models": observed_models, "modelUsage": model_usage,
        "turnCount": max(model_turns, user_turns, 1),
        "inputTokens": in_t, "cachedInputTokens": cr_t, "cacheWriteTokens": cw_t,
        "outputTokens": out_t, "reasoningTokens": reason_t, "totalTokens": total,
        "startedAt": started, "lastActivityAt": last_act or mtime_ms,
        "sourceMtimeMs": mtime_ms, "sourceSize": size
    }

def load_cursor_payload():
    embedded = globals().get("_EMBEDDED_PAYLOAD_B64")
    if isinstance(embedded, str) and embedded:
        try:
            return json.loads(base64.b64decode(embedded).decode("utf-8"))
        except Exception:
            return {}
    try:
        return json.loads(sys.stdin.read() or "{}")
    except Exception:
        return {}

def main():
    codex_home = os.path.expanduser(sys.argv[1]) if len(sys.argv) > 1 and sys.argv[1] else os.path.expanduser("~/.codex")
    claude_home = os.path.expanduser(sys.argv[2]) if len(sys.argv) > 2 and sys.argv[2] else os.path.expanduser("~/.claude")
    agy_brain = os.path.expanduser(sys.argv[3]) if len(sys.argv) > 3 and sys.argv[3] else os.path.expanduser("~/.gemini/antigravity-cli/brain")
    payload = load_cursor_payload()
    codex_cursors = payload.get("codex") if isinstance(payload.get("codex"), dict) else {}
    claude_cursors = payload.get("claude") if isinstance(payload.get("claude"), dict) else {}
    agy_cursors = payload.get("agy") if isinstance(payload.get("agy"), dict) else {}

    deadline = time.monotonic() + SOFT_DEADLINE_SEC
    sessions = []
    quotas = []
    skipped = 0
    partial = False
    scanned = 0
    candidates = 0

    def walk_codex(directory, depth):
        nonlocal scanned, candidates, skipped, partial
        if depth > MAX_DEPTH or scanned >= MAX_SCAN or candidates >= MAX_CANDIDATES or time.monotonic() >= deadline:
            if time.monotonic() >= deadline or scanned >= MAX_SCAN or candidates >= MAX_CANDIDATES:
                partial = True
            return
        try:
            with os.scandir(directory) as it:
                entries = list(it)
        except OSError:
            return
        dirs = []
        files = []
        for entry in entries:
            scanned += 1
            if scanned > MAX_SCAN:
                partial = True
                break
            try:
                if entry.is_symlink():
                    continue
                if entry.is_dir(follow_symlinks=False):
                    dirs.append(entry)
                elif entry.is_file(follow_symlinks=False) and entry.name.lower().endswith(".jsonl"):
                    files.append(entry)
            except OSError:
                continue
        files.sort(key=lambda e: e.name, reverse=True)
        for entry in files:
            if candidates >= MAX_CANDIDATES or time.monotonic() >= deadline:
                partial = True
                return
            try:
                candidates += 1
                st = entry.stat(follow_symlinks=False)
                mtime_ms = int(round(st.st_mtime * 1000))
                m = UUID_RE.search(entry.name)
                cid = m.group(1) if m else entry.name[:-6]
                cur = codex_cursors.get(cid)
                if isinstance(cur, list) and len(cur) == 2 and cur[0] == mtime_ms and cur[1] == st.st_size:
                    skipped += 1
                    continue
                sess, rl = parse_codex_file(entry.path, entry.name, mtime_ms, st.st_size)
                if sess:
                    mcur = codex_cursors.get(sess["sessionId"])
                    if isinstance(mcur, list) and len(mcur) == 2 and mcur[0] == mtime_ms and mcur[1] == st.st_size:
                        skipped += 1
                    else:
                        sessions.append(sess)
                if rl:
                    quotas.append(rl)
            except OSError:
                continue
        dirs.sort(key=lambda e: e.name, reverse=True)
        for sub in dirs:
            if time.monotonic() >= deadline:
                partial = True
                return
            walk_codex(sub.path, depth + 1)

    for root_name in ("sessions", "archived_sessions", "archived"):
        if time.monotonic() >= deadline:
            partial = True
            break
        walk_codex(os.path.join(codex_home, root_name), 0)

    if time.monotonic() < deadline:
        skipped += collect_codex_sqlite(codex_home, codex_cursors, sessions)

    claude_root = claude_home if os.path.basename(claude_home).lower() == "projects" else os.path.join(claude_home, "projects")
    pcount = cscanned = ccands = 0
    try:
        with os.scandir(claude_root) as projects:
            for proj in projects:
                pcount += 1
                if pcount > MAX_PROJECTS or cscanned >= MAX_SCAN or ccands >= MAX_CANDIDATES or time.monotonic() >= deadline:
                    partial = True
                    break
                try:
                    if proj.is_symlink() or not proj.is_dir(follow_symlinks=False):
                        continue
                    with os.scandir(proj.path) as entries:
                        for entry in entries:
                            cscanned += 1
                            if cscanned > MAX_SCAN or ccands >= MAX_CANDIDATES or time.monotonic() >= deadline:
                                partial = True
                                break
                            try:
                                if entry.is_symlink() or not entry.is_file(follow_symlinks=False) or not entry.name.lower().endswith(".jsonl"):
                                    continue
                                native_id = entry.name[:-6]
                                if not native_id:
                                    continue
                                ccands += 1
                                st = entry.stat(follow_symlinks=False)
                                mtime_ms = int(round(st.st_mtime * 1000))
                                sid = "claude:" + native_id
                                cur = claude_cursors.get(sid)
                                if isinstance(cur, list) and len(cur) == 2 and cur[0] == mtime_ms and cur[1] == st.st_size:
                                    skipped += 1
                                    continue
                                sess = parse_claude_file(entry.path, native_id, mtime_ms, st.st_size)
                                if sess:
                                    sessions.append(sess)
                            except OSError:
                                continue
                except OSError:
                    continue
    except OSError:
        pass

    acount = 0
    try:
        with os.scandir(agy_brain) as convs:
            for conv in convs:
                acount += 1
                if acount > MAX_CANDIDATES or time.monotonic() >= deadline:
                    partial = True
                    break
                try:
                    if conv.is_symlink() or not conv.is_dir(follow_symlinks=False):
                        continue
                    logs = os.path.join(conv.path, ".system_generated", "logs")
                    for fn in ("transcript_full.jsonl", "transcript.jsonl"):
                        fp = os.path.join(logs, fn)
                        try:
                            if os.path.islink(fp) or not os.path.isfile(fp):
                                continue
                            st = os.stat(fp)
                            if st.st_size <= 0:
                                continue
                            mtime_ms = int(round(st.st_mtime * 1000))
                            sid = "agy:" + conv.name
                            cur = agy_cursors.get(sid)
                            if isinstance(cur, list) and len(cur) == 2 and cur[0] == mtime_ms and cur[1] == st.st_size:
                                skipped += 1
                                break
                            sess = parse_agy_file(fp, conv.name, mtime_ms, st.st_size)
                            if sess:
                                sessions.append(sess)
                            break
                        except OSError:
                            continue
                except OSError:
                    continue
    except OSError:
        pass

    print(json.dumps({
        "sessions": sessions,
        "quotas": quotas,
        "skippedUnchanged": skipped,
        "partial": partial
    }, ensure_ascii=False))

if __name__ == "__main__":
    main()
`;

export const REMOTE_USAGE_SYNC_SCRIPT = REMOTE_USAGE_SYNC_SCRIPT_SRC.split("\n")
  .map((line) => {
    const match = line.match(/^( +)(.*)$/);
    return match ? `${" ".repeat(Math.floor(match[1]!.length / 2))}${match[2]}` : line;
  })
  .filter((line) => line.trim().length > 0)
  .join("\n");
export function buildRemoteUsageSyncScript(
  codexCursors: UsageCursorMap,
  claudeCursors: UsageCursorMap,
  agyCursors: UsageCursorMap = {},
): string {
  const payloadB64 = Buffer.from(
    JSON.stringify({ codex: codexCursors, claude: claudeCursors, agy: agyCursors }),
    "utf8",
  ).toString("base64");
  return `_EMBEDDED_PAYLOAD_B64 = "${payloadB64}"\n${REMOTE_USAGE_SYNC_SCRIPT}`;
}
