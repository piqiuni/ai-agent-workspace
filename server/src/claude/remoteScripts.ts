export const REMOTE_SCAN = String.raw`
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
        cwd = title = first_user = preview = model = None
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
            raw_model = message.get("model")
            if isinstance(raw_model, str):
                cand_model = raw_model.strip()
                if cand_model and not (cand_model.startswith("<") and cand_model.endswith(">")):
                    model = cand_model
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
            "status": "unknown", "model": model, "reasoningEffort": None,
            "preview": preview, "liveOwner": None, "ownership": "linked-readonly",
            "rolloutPath": None, "lastTurnStatus": None, "provider": "claude-code"
        })
    except OSError:
        pass
print(json.dumps({"sessions": result}, ensure_ascii=False))
`;

export const REMOTE_FIND = String.raw`
import json, os, sys

home = os.path.expanduser(sys.argv[1])
native = sys.argv[2]
root = home if os.path.basename(home).lower() == "projects" else os.path.join(home, "projects")
wanted = native + ".jsonl"
found = None
scanned = 0
try:
    with os.scandir(root) as projects:
        for project_index, project in enumerate(projects):
            if project_index >= 2000 or scanned >= 10000:
                break
            try:
                if not project.is_dir(follow_symlinks=False):
                    continue
                with os.scandir(project.path) as entries:
                    for entry in entries:
                        scanned += 1
                        if scanned >= 10000:
                            break
                        if entry.name != wanted or not entry.is_file(follow_symlinks=False):
                            continue
                        try:
                            stat = entry.stat(follow_symlinks=False)
                        except OSError:
                            continue
                        found = {"path": entry.path, "updatedAt": int(stat.st_mtime * 1000), "size": stat.st_size}
                        break
                if found:
                    break
            except OSError:
                pass
except OSError:
    pass
print(json.dumps({"found": found}))
`;
