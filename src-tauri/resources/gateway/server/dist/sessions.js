import { readRolloutTail, readRolloutWindow, scanRollout } from "./rollout.js";
const MEDIA_EXTENSIONS = {
    png: "image",
    jpg: "image",
    jpeg: "image",
    gif: "image",
    webp: "image",
    bmp: "image",
    svg: "image",
    avif: "image",
    mp4: "video",
    webm: "video",
    mov: "video",
    m4v: "video",
    mkv: "video",
    mp3: "audio",
    wav: "audio",
    m4a: "audio",
    ogg: "audio",
    flac: "audio",
    pdf: "file",
};
export const MEDIA_MIME = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    bmp: "image/bmp",
    svg: "image/svg+xml",
    avif: "image/avif",
    mp4: "video/mp4",
    webm: "video/webm",
    mov: "video/quicktime",
    m4v: "video/x-m4v",
    mkv: "video/x-matroska",
    mp3: "audio/mpeg",
    wav: "audio/wav",
    m4a: "audio/mp4",
    ogg: "audio/ogg",
    flac: "audio/flac",
    pdf: "application/pdf",
};
export function extensionOf(value) {
    const match = /\.([A-Za-z0-9]{1,5})(?:[?#].*)?$/.exec(value.trim());
    return match ? match[1].toLowerCase() : "";
}
export function mediaKindOf(value) {
    const kind = MEDIA_EXTENSIONS[extensionOf(value)];
    return kind ?? null;
}
function mediaUrl(hostId, mediaPath, cwd) {
    const params = new URLSearchParams({ path: mediaPath });
    if (cwd)
        params.set("cwd", cwd);
    return `/api/hosts/${encodeURIComponent(hostId)}/media?${params.toString()}`;
}
function looksLikePath(value) {
    return /^(?:[A-Za-z]:[\\/]|\/|~\/|file:\/\/)/.test(value.trim());
}
function collectMedia(value, hostId, cwd, out, depth = 0) {
    if (depth > 6 || value == null)
        return;
    if (typeof value === "string") {
        const trimmed = value.trim();
        if (!trimmed)
            return;
        // Tool output often carries several paths in one string, or a shell command
        // with the produced file at the end. Treating the whole blob as one path
        // produced URLs with newlines and 404 cards in the UI.
        const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
        if (lines.length > 1) {
            for (const line of lines)
                collectMedia(line, hostId, cwd, out, depth + 1);
            return;
        }
        const kind = mediaKindOf(trimmed);
        if (kind) {
            if (/^https?:\/\//i.test(trimmed)) {
                out.push({ kind, url: trimmed, name: trimmed.split("/").pop() ?? trimmed, mime: MEDIA_MIME[extensionOf(trimmed)] });
                return;
            }
            const path = trimmed.startsWith("file://") ? trimmed.slice(7) : trimmed;
            if (path.startsWith("//"))
                return;
            if (!looksLikePath(path) && !path.startsWith("."))
                return;
            out.push({
                kind,
                url: mediaUrl(hostId, path, cwd),
                path,
                name: path.split(/[\\/]/).pop() ?? path,
                mime: MEDIA_MIME[extensionOf(path)],
            });
            return;
        }
        if (trimmed.length < 8000) {
            for (const token of trimmed.match(MEDIA_PATH_TOKEN) ?? []) {
                collectMedia(token, hostId, cwd, out, depth + 1);
            }
        }
        return;
    }
    if (Array.isArray(value)) {
        for (const entry of value)
            collectMedia(entry, hostId, cwd, out, depth + 1);
        return;
    }
    if (typeof value === "object") {
        for (const entry of Object.values(value)) {
            collectMedia(entry, hostId, cwd, out, depth + 1);
        }
    }
}
const MEDIA_PATH_TOKEN = /(?<![A-Za-z0-9+.:/-])(?:[A-Za-z]:[\\/]|\/|~\/|\.{1,2}\/)[^\s"'`<>|]+?\.(?:png|jpe?g|gif|webp|bmp|svg|avif|mp4|webm|mov|m4v|mkv|mp3|wav|m4a|ogg|flac|pdf)/gi;
function textOfContent(content) {
    if (typeof content === "string")
        return content;
    if (Array.isArray(content)) {
        const parts = [];
        for (const entry of content) {
            if (typeof entry === "string")
                parts.push(entry);
            else if (entry && typeof entry === "object") {
                const record = entry;
                if (typeof record.text === "string")
                    parts.push(record.text);
                else if (typeof record.content === "string")
                    parts.push(record.content);
            }
        }
        return parts.join("\n");
    }
    return "";
}
function normalizeItemType(type) {
    return type ? `${type.charAt(0).toLowerCase()}${type.slice(1)}` : "unknown";
}
export function mapItem(raw, hostId, cwd) {
    const record = (raw ?? {});
    const type = normalizeItemType(String(record.type ?? "unknown"));
    const collected = [];
    collectMedia(record, hostId, cwd, collected);
    const seen = new Set();
    const media = collected.filter((entry) => {
        if (seen.has(entry.url))
            return false;
        seen.add(entry.url);
        return true;
    });
    let text = null;
    if (type === "agentMessage" || type === "userMessage" || type === "reasoning") {
        text = textOfContent(record.content) || (typeof record.text === "string" ? record.text : null);
        if (!text && Array.isArray(record.summary_text))
            text = record.summary_text.join("\n");
    }
    else if (type === "commandExecution") {
        const command = record.command;
        text = Array.isArray(command) ? command.map(String).join(" ") : String(command ?? "");
    }
    else if (type === "webSearch") {
        text = String(record.action?.query ?? record.query ?? "");
    }
    else if (type === "mcpToolCall") {
        text = `${String(record.server ?? "")} · ${String(record.tool ?? "")}`;
    }
    else if (typeof record.text === "string") {
        text = record.text;
    }
    return {
        id: String(record.id ?? `${type}-${Math.random().toString(36).slice(2)}`),
        type,
        text,
        media,
        raw,
    };
}
export function mapTurn(raw, hostId, cwd) {
    const record = (raw ?? {});
    const items = Array.isArray(record.items) ? record.items : [];
    const startedAt = normalizeEpoch(record.startedAt);
    const completedAt = normalizeEpoch(record.completedAt);
    return {
        id: String(record.id ?? ""),
        status: String(record.status ?? "unknown"),
        startedAt,
        completedAt,
        durationMs: Number.isFinite(Number(record.durationMs)) ? Number(record.durationMs) : null,
        items: items.map((item) => mapItem(item, hostId, cwd)),
        error: record.error ? String(record.error.message ?? record.error) : null,
    };
}
function secondsToMs(value) {
    const seconds = Number(value);
    if (!Number.isFinite(seconds) || seconds <= 0)
        return null;
    return seconds > 1e11 ? seconds : Math.round(seconds * 1000);
}
/** The protocol mixes epoch seconds (threads) and epoch milliseconds (turns). */
export function normalizeEpoch(value) {
    const raw = Number(value);
    if (!Number.isFinite(raw) || raw <= 0)
        return null;
    return raw >= 1e11 ? Math.round(raw) : Math.round(raw * 1000);
}
export function normalizeStatus(value) {
    const text = JSON.stringify(value ?? "").toLowerCase();
    if (/wait|approval|pending/.test(text))
        return "waiting";
    if (/error|fail/.test(text))
        return "error";
    if (/active|running|inprogress/.test(text))
        return "running";
    if (/idle|notloaded|completed/.test(text))
        return "idle";
    return "unknown";
}
export function mapThread(raw) {
    const record = (raw ?? {});
    const preview = typeof record.preview === "string" ? record.preview : null;
    const nativeProjectId = typeof record.nativeProjectId === "string" && record.nativeProjectId
        ? record.nativeProjectId
        : typeof record.projectId === "string" && record.projectId
            ? record.projectId
            : null;
    const name = typeof record.name === "string" ? record.name.trim() : "";
    const title = name || (preview ? preview.split("\n")[0].slice(0, 120) : "Untitled session");
    return {
        id: String(record.id ?? record.sessionId ?? ""),
        title: title || "Untitled session",
        cwd: typeof record.cwd === "string" ? record.cwd : null,
        nativeProjectId,
        projectId: nativeProjectId,
        source: typeof record.source === "string" ? record.source : null,
        updatedAt: secondsToMs(record.updatedAt ?? record.recencyAt),
        createdAt: secondsToMs(record.createdAt),
        status: normalizeStatus(record.status),
        model: typeof record.model === "string" ? record.model : null,
        reasoningEffort: typeof record.reasoningEffort === "string" ? record.reasoningEffort : null,
        preview,
        liveOwner: null,
        ownership: "unknown",
        rolloutPath: typeof record.path === "string" ? record.path : null,
    };
}
const summaryCache = new Map();
export function cachedSummary(hostId, threadId) {
    return summaryCache.get(`${hostId}:${threadId}`) ?? null;
}
export async function listSessions(connection, options) {
    const limit = Math.min(Math.max(Number(options.limit || 60), 1), 200);
    const result = await connection.request("thread/list", {
        limit,
        cursor: options.cursor ?? null,
        sortKey: "updated_at",
        sortDirection: "desc",
        useStateDbOnly: false,
        searchTerm: options.search?.trim() || null,
    }, 90_000);
    const rows = Array.isArray(result?.data) ? result.data : [];
    const sessions = rows.map(mapThread).filter((session) => session.id);
    for (const session of sessions) {
        const known = cachedSession(connection.host.id, session.id);
        session.lastTurnStatus = known?.turns.at(-1)?.status ?? null;
        summaryCache.set(`${connection.host.id}:${session.id}`, session);
    }
    if (connection.host.config.kind !== "agent") {
        try {
            const loaded = await connection.request("thread/loaded/list", {}, 10_000);
            const loadedIds = new Set((loaded.data ?? []).map((id) => String(id)));
            for (const session of sessions) {
                if (loadedIds.has(session.id)) {
                    session.liveOwner = "hub";
                    session.ownership = "hub-owned";
                }
            }
        }
        catch {
            /* the loaded list is only an ownership hint */
        }
    }
    return { sessions, nextCursor: result?.nextCursor ?? null };
}
/** File mentions for the composer. The app-server owns the workspace index, so
 * this works for ssh and agent hosts without a second copy of the repo here. */
export async function searchFiles(connection, roots, query, limit = 40) {
    const cleaned = roots.filter(Boolean);
    if (cleaned.length === 0)
        return [];
    const result = await connection.request("fuzzyFileSearch", { query, roots: cleaned, limit: Math.min(Math.max(limit, 1), 100) }, 12_000);
    const hits = [];
    for (const entry of result.files ?? []) {
        const record = (entry ?? {});
        const path = typeof record.path === "string" ? record.path : "";
        if (!path)
            continue;
        if (/(^|\/)\.git(\/|$)/.test(path) || /(^|\/)node_modules(\/|$)/.test(path))
            continue;
        hits.push({
            path,
            root: typeof record.root === "string" ? record.root : cleaned[0],
            name: typeof record.file_name === "string" ? record.file_name : path.split("/").pop() ?? path,
        });
        if (hits.length >= limit)
            break;
    }
    return hits;
}
const sessionCache = new Map();
const TAIL_BYTES = 768 * 1024;
/**
 * Reading the rollout through the app-server avoids spawning a fresh SSH
 * connection per poll; on slow hosts that handshake costs more than the file.
 */
async function tailRolloutViaRpc(connection, filePath, bytes = TAIL_BYTES) {
    const quoted = filePath.replace(/'/g, `'\\''`);
    const result = await connection.request("command/exec", { command: ["/bin/sh", "-c", `tail -c ${bytes} -- '${quoted}'`] }, 20_000);
    if (result.exitCode !== 0)
        throw new Error("command/exec cannot read the rollout");
    return result.stdout ?? "";
}
/**
 * Start at the task_started line of the N-th last turn, then read to EOF.
 * A plain byte tail starts mid-item and is why transcripts looked like they
 * began in the middle of a sentence.
 */
async function rolloutTurnWindow(connection, filePath, turns) {
    const quoted = filePath.replace(/'/g, `'\\''`);
    const script = `o=$(grep -b '"type":"task_started"' -- '${quoted}' | tail -n ${turns} | head -n 1 | cut -d: -f1); ` +
        `if [ -n "$o" ]; then tail -c +$((o+1)) -- '${quoted}'; ` +
        `else tail -c 2097152 -- '${quoted}'; fi | tail -c 12582912`;
    const result = await connection.request("command/exec", { command: ["/bin/sh", "-c", script] }, 40_000);
    if (result.exitCode !== 0)
        throw new Error("command/exec cannot read the rollout");
    return result.stdout ?? "";
}
export function cachedSession(hostId, threadId) {
    return sessionCache.get(`${hostId}:${threadId}`)?.value ?? null;
}
export async function readSession(connection, hostId, threadId, options = {}) {
    const startedAt = Date.now();
    const cacheKey = `${hostId}:${threadId}`;
    const cached = sessionCache.get(cacheKey);
    if (!options.fresh && cached && Date.now() - cached.at < (options.live ? 2500 : 60_000)) {
        return cached.value;
    }
    const limit = Math.min(Math.max(Number(options.turns || 20), 1), 100);
    let warning = null;
    const known = options.session ?? cachedSummary(hostId, threadId);
    let session = known ? { ...known } : null;
    let rolloutPath = session?.rolloutPath ?? "";
    // The header arrives first on the SSE path, so it is not read twice. A
    // desktop-owned thread is often not loaded in the private app-server, where
    // thread/read fails with "thread not loaded"; the list summary and the
    // rollout timeline are enough to keep the console readable.
    if (!session) {
        try {
            const read = await connection.request("thread/read", { threadId }, 20_000);
            session = mapThread(read?.thread);
            rolloutPath = session.rolloutPath ?? "";
            summaryCache.set(`${hostId}:${threadId}`, session);
        }
        catch (error) {
            if (!session) {
                warning = error.message;
                session = {
                    id: threadId,
                    title: "Untitled session",
                    cwd: null,
                    nativeProjectId: null,
                    projectId: null,
                    source: null,
                    updatedAt: null,
                    createdAt: null,
                    status: "unknown",
                    model: null,
                    reasoningEffort: null,
                    preview: null,
                    liveOwner: null,
                    ownership: "unknown",
                    rolloutPath: null,
                };
            }
        }
    }
    // The rollout file is the fastest source: the agent tails it in one hop,
    // while thread/timeline/list re-scans the whole thread inside the
    // app-server (11s on long threads). Timeline stays as the fallback.
    let mapped = [];
    let source = "empty";
    if (rolloutPath) {
        let tail = "";
        const windowsPath = /^[A-Za-z]:[\\/]/.test(rolloutPath);
        if (!windowsPath) {
            try {
                tail = await rolloutTurnWindow(connection, rolloutPath, Math.min(limit, 4));
            }
            catch {
                tail = "";
            }
        }
        if (!tail) {
            tail = await readRolloutWindow(connection.host.config, rolloutPath, Math.min(limit, 4));
            if (!tail) {
                tail = await readRolloutTail(connection.host.config, rolloutPath, TAIL_BYTES);
            }
        }
        if (tail) {
            const live = scanRollout(tail, hostId, session.cwd, Math.max(limit * 60, 800));
            if (live.running)
                session.status = "running";
            mapped = live.turns.slice(-limit).map((turn) => ({
                id: turn.id,
                status: turn.status,
                startedAt: turn.startedAt,
                completedAt: turn.completedAt,
                durationMs: turn.startedAt && turn.completedAt
                    ? Math.max(0, turn.completedAt - turn.startedAt)
                    : null,
                items: turn.items,
                error: null,
            }));
            if (mapped.length)
                source = "rollout";
        }
    }
    if (mapped.length === 0) {
        source = "timeline";
        const timeline = await connection
            .request("thread/timeline/list", { threadId, limit: options.timelineLimit ?? Math.max(limit * 250, 1500) }, 20_000)
            .catch(() => null);
        const turnOrder = [];
        const itemsByTurn = new Map();
        const metaByTurn = new Map();
        for (const entry of timeline?.data ?? []) {
            const turnId = String(entry?.turnId ?? "");
            if (!turnId)
                continue;
            if (!turnOrder.includes(turnId))
                turnOrder.push(turnId);
            if (entry.type === "item" && entry.item) {
                const bucket = itemsByTurn.get(turnId) ?? [];
                bucket.push(entry.item);
                itemsByTurn.set(turnId, bucket);
                continue;
            }
            if (entry.type === "turnStarted" || entry.type === "turnCompleted") {
                const meta = metaByTurn.get(turnId) ?? {};
                if (entry.type === "turnStarted")
                    meta.startedAt = normalizeEpoch(entry.startedAt);
                else {
                    meta.status = String(entry.status ?? "completed");
                    meta.completedAt = normalizeEpoch(entry.completedAt);
                    meta.durationMs = Number.isFinite(Number(entry.durationMs))
                        ? Number(entry.durationMs)
                        : null;
                    const failure = entry.error;
                    meta.error = entry.error ? String(failure?.message ?? entry.error) : null;
                    if (entry.startedAt)
                        meta.startedAt = normalizeEpoch(entry.startedAt);
                }
                metaByTurn.set(turnId, meta);
            }
        }
        mapped = turnOrder.map((id) => {
            const items = itemsByTurn.get(id) ?? [];
            const meta = metaByTurn.get(id) ?? {};
            const first = items[0];
            const startedAt = meta.startedAt ?? normalizeEpoch(first?.startedAtMs) ?? normalizeEpoch(first?.completedAtMs);
            return {
                id,
                status: meta.status ?? "completed",
                startedAt,
                completedAt: meta.completedAt ?? null,
                durationMs: meta.durationMs ?? null,
                items: items.map((item) => mapItem(item, hostId, session.cwd)),
                error: meta.error ?? null,
            };
        });
        if (mapped.length === 0) {
            try {
                const turns = await connection.request("thread/turns/list", { threadId, limit, sortDirection: "desc", itemsView: "summary" }, 8_000);
                mapped = (turns.data ?? []).map((turn) => mapTurn(turn, hostId, session.cwd)).reverse();
                if (mapped.length)
                    source = "turns";
            }
            catch {
                warning = "transcript unavailable for this thread";
            }
        }
    }
    const newest = mapped.at(-1);
    if (newest && /inprogress|running|active/i.test(newest.status))
        session.status = "running";
    process.stdout.write(`[session] ${threadId.slice(0, 8)} source=${source} turns=${mapped.length} ` +
        `items=${mapped.reduce((total, turn) => total + turn.items.length, 0)} ` +
        `${Date.now() - startedAt}ms\n`);
    const cachedSummaryEntry = summaryCache.get(`${hostId}:${threadId}`);
    if (cachedSummaryEntry)
        cachedSummaryEntry.lastTurnStatus = mapped.at(-1)?.status ?? null;
    const value = { session, turns: mapped, nextCursor: null, warning };
    sessionCache.set(cacheKey, { at: Date.now(), value });
    return value;
}
//# sourceMappingURL=sessions.js.map