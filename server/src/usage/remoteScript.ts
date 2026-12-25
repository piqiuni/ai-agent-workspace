/**
 * ADR 0028 §2.4: Bounded incremental remote Python3 usage summary script.
 *
 * - Reads `{ codex: { [id]: [mtimeMs, size] }, claude: { [id]: [mtimeMs, size] } }`
 *   from stdin so unchanged sessions are skipped on `stat` without opening files.
 * - Strictly sets `follow_symlinks=False` everywhere to prevent symlink escapes.
 * - Never returns message bodies, tool output, env vars, secrets, or raw paths
 *   (only redacted workspace basenames + numeric counters + model + rate_limits).
 */
export const REMOTE_USAGE_SYNC_SCRIPT = String.raw`
import datetime, json, os, re, sys

MAX_DEPTH = 4
MAX_PROJECTS = 2000
MAX_SCAN = 10000
MAX_CANDIDATES = 5000
CODEX_MAX_BYTES = 67108864
CODEX_OVERFLOW_HEAD = 65536
CLAUDE_MAX_BYTES = 16777216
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
    if not lines:
        return ""
    return " ".join(lines)[:120]

def valid_model(v):
    if not isinstance(v, str):
        return None
    s = v.strip()
    if not s or s.lower() in ("unknown", "null", "none"):
        return None
    return s

def extract_codex_model(rec, pl):
    info = pl.get("info") if isinstance(pl.get("info"), dict) else {}
    settings = pl.get("settings") if isinstance(pl.get("settings"), dict) else {}
    tsettings = pl.get("thread_settings") if isinstance(pl.get("thread_settings"), dict) else {}
    collab = pl.get("collaboration_mode") if isinstance(pl.get("collaboration_mode"), dict) else {}
    csettings = collab.get("settings") if isinstance(collab.get("settings"), dict) else {}
    usage = pl.get("usage") if isinstance(pl.get("usage"), dict) else {}
    cfg = pl.get("config") if isinstance(pl.get("config"), dict) else {}
    resp = pl.get("response") if isinstance(pl.get("response"), dict) else {}
    for cand in (
        pl.get("model"), pl.get("model_name"), pl.get("model_slug"), pl.get("default_model"),
        info.get("model"), info.get("model_name"), info.get("model_slug"),
        settings.get("model"), tsettings.get("model"), csettings.get("model"),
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

def parse_codex_file(fpath, fname, mtime_ms, size):
    m = UUID_RE.search(fname)
    sid = m.group(1) if m else (fname[:-6] if fname.endswith(".jsonl") else fname)
    explicit_title = ""
    user_title = ""
    cwd = model = rate_limits = None
    observed_models = []
    started = last_act = None
    task_started = task_complete = user_msgs = 0
    in_t = cached_t = write_t = out_t = reason_t = tot_t = 0
    has_sample = False

    def feed_line(raw_line):
        nonlocal sid, explicit_title, user_title, cwd, model, rate_limits, started, last_act
        nonlocal task_started, task_complete, user_msgs, in_t, cached_t, write_t, out_t, reason_t, tot_t, has_sample
        line = raw_line.decode("utf-8", errors="replace").strip() if isinstance(raw_line, (bytes, bytearray)) else raw_line.strip()
        if not line or line[0] != "{":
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
            info = pl.get("info") if isinstance(pl.get("info"), dict) else None
            if isinstance(pl.get("rate_limits"), dict):
                rate_limits = {"raw": pl["rate_limits"], "sampledAt": ts or mtime_ms}
            tu = None
            if info and isinstance(info.get("total_token_usage"), dict):
                tu = info["total_token_usage"]
            elif isinstance(pl.get("usage"), dict):
                tu = pl["usage"]
            elif nint(pl.get("input_tokens")) is not None or nint(pl.get("output_tokens")) is not None:
                tu = pl
            if tu is not None:
                has_sample = True
                in_t = nint(tu.get("input_tokens")) if nint(tu.get("input_tokens")) is not None else in_t
                cached_t = nint(tu.get("cached_input_tokens")) if nint(tu.get("cached_input_tokens")) is not None else cached_t
                cw = nint(tu.get("cache_write_input_tokens"))
                if cw is None:
                    cw = nint(tu.get("cache_creation_input_tokens"))
                write_t = cw if cw is not None else write_t
                out_t = nint(tu.get("output_tokens")) if nint(tu.get("output_tokens")) is not None else out_t
                ro = nint(tu.get("reasoning_output_tokens"))
                if ro is None:
                    ro = nint(tu.get("reasoning_tokens"))
                reason_t = ro if ro is not None else reason_t
                rtot = nint(tu.get("total_tokens"))
                tot_t = rtot if rtot is not None else (in_t + out_t)

    with open(fpath, "rb") as fh:
        if size <= CODEX_MAX_BYTES:
            for raw_line in fh:
                feed_line(raw_line)
        else:
            head_bytes = fh.read(CODEX_OVERFLOW_HEAD)
            for part in head_bytes.splitlines():
                feed_line(part)
            fh.seek(max(CODEX_OVERFLOW_HEAD, size - (CODEX_MAX_BYTES - CODEX_OVERFLOW_HEAD)))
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
        session = {
            "provider": "codex", "sessionId": sid, "title": explicit_title or user_title or "Codex session",
            "workspaceLabel": ws_label(cwd), "model": model, "models": observed_models,
            "turnCount": turns,
            "inputTokens": in_t, "cachedInputTokens": cached_t, "cacheWriteTokens": write_t,
            "outputTokens": out_t, "reasoningTokens": reason_t, "totalTokens": max(tot_t, in_t + out_t),
            "startedAt": resolved_started, "lastActivityAt": resolved_last,
            "sourceMtimeMs": mtime_ms, "sourceSize": size
        }
    return session, rate_limits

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
            if isinstance(msg.get("model"), str) and msg["model"].strip():
                model = msg["model"].strip()
                if model not in observed_models:
                    observed_models.append(model)
            usage = msg.get("usage") if isinstance(msg.get("usage"), dict) else None
            if not usage:
                continue
            mid = msg.get("id") if isinstance(msg.get("id"), str) and msg["id"].strip() else None
            rid = entry.get("requestId") if isinstance(entry.get("requestId"), str) and entry["requestId"].strip() else None
            key = ("m:" + mid) if mid else (("r:" + rid) if rid else ("l:" + str(idx)))
            by_msg[key] = (
                nint(usage.get("input_tokens")) or 0,
                nint(usage.get("cache_read_input_tokens")) or 0,
                nint(usage.get("cache_creation_input_tokens")) or 0,
                nint(usage.get("output_tokens")) or 0,
            )
    if not by_msg:
        return None
    in_t = sum(v[0] for v in by_msg.values())
    cached_t = sum(v[1] for v in by_msg.values())
    write_t = sum(v[2] for v in by_msg.values())
    out_t = sum(v[3] for v in by_msg.values())
    tot_t = in_t + cached_t + write_t + out_t
    if tot_t <= 0:
        return None
    return {
        "provider": "claude-code", "sessionId": "claude:" + native_id,
        "title": title or "Claude Code session", "workspaceLabel": ws_label(cwd), "model": model, "models": observed_models,
        "turnCount": max(user_turns, len(by_msg)),
        "inputTokens": in_t, "cachedInputTokens": cached_t, "cacheWriteTokens": write_t,
        "outputTokens": out_t, "reasoningTokens": 0, "totalTokens": tot_t,
        "startedAt": started, "lastActivityAt": last_act or mtime_ms,
        "sourceMtimeMs": mtime_ms, "sourceSize": size
    }

def main():
    codex_home = os.path.expanduser(sys.argv[1]) if len(sys.argv) > 1 and sys.argv[1] else os.path.expanduser("~/.codex")
    claude_home = os.path.expanduser(sys.argv[2]) if len(sys.argv) > 2 and sys.argv[2] else os.path.expanduser("~/.claude")
    try:
        payload = json.loads(sys.stdin.read() or "{}")
    except Exception:
        payload = {}
    codex_cursors = payload.get("codex") if isinstance(payload.get("codex"), dict) else {}
    claude_cursors = payload.get("claude") if isinstance(payload.get("claude"), dict) else {}

    sessions = []
    quotas = []
    skipped = 0
    partial = False

    codex_root = os.path.join(codex_home, "sessions")
    scanned = 0
    candidates = 0
    def walk_codex(directory, depth):
        nonlocal scanned, candidates, skipped, partial
        if depth > MAX_DEPTH or scanned >= MAX_SCAN or candidates >= MAX_CANDIDATES:
            partial = True
            return
        try:
            with os.scandir(directory) as it:
                for entry in it:
                    scanned += 1
                    if scanned > MAX_SCAN or candidates >= MAX_CANDIDATES:
                        partial = True
                        break
                    try:
                        if entry.is_symlink():
                            continue
                        if entry.is_dir(follow_symlinks=False):
                            walk_codex(entry.path, depth + 1)
                            continue
                        if not entry.is_file(follow_symlinks=False) or not entry.name.lower().endswith(".jsonl"):
                            continue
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
        except OSError:
            pass
    walk_codex(codex_root, 0)

    claude_root = claude_home if os.path.basename(claude_home).lower() == "projects" else os.path.join(claude_home, "projects")
    pcount = 0
    cscanned = 0
    ccands = 0
    try:
        with os.scandir(claude_root) as projects:
            for proj in projects:
                pcount += 1
                if pcount > MAX_PROJECTS or cscanned >= MAX_SCAN or ccands >= MAX_CANDIDATES:
                    partial = True
                    break
                try:
                    if proj.is_symlink() or not proj.is_dir(follow_symlinks=False):
                        continue
                    with os.scandir(proj.path) as entries:
                        for entry in entries:
                            cscanned += 1
                            if cscanned > MAX_SCAN or ccands >= MAX_CANDIDATES:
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

    print(json.dumps({
        "sessions": sessions,
        "quotas": quotas,
        "skippedUnchanged": skipped,
        "partial": partial
    }, ensure_ascii=False))

if __name__ == "__main__":
    main()
`;
