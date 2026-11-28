import express from "express";
import { requireUser } from "../auth.js";
import { getHost } from "../db.js";
import { env } from "../env.js";
import { connectionFor, newClientMessageId } from "../hub.js";
import { cachedSession, cachedSummary, listSessions, mapItem, mapThread, mapTurn, readSession, searchFiles, } from "../sessions.js";
import { runRemote } from "../rpc/host-connection.js";
import { agentExecForConfig, agentQueueForConfig } from "../agents.js";
export const sessionsRouter = express.Router();
const listCache = new Map();
const projectCache = new Map();
const streamBuffers = new Map();
function streamBuffer(key) {
    const existing = streamBuffers.get(key);
    if (existing)
        return existing;
    const created = { nextId: 0, events: [] };
    streamBuffers.set(key, created);
    return created;
}
function hostOr404(req, res) {
    const user = req.user;
    const host = getHost(user.id, String(req.params.id));
    if (!host) {
        res.status(404).json({ error: "host not found" });
        return null;
    }
    return { userId: user.id, host };
}
function inputItems(body) {
    const items = [];
    const text = String(body.text ?? "");
    if (text.trim())
        items.push({ type: "text", text });
    for (const attachment of body.attachments ?? []) {
        if (typeof attachment !== "object" || attachment === null)
            continue;
        const record = attachment;
        if (record.type === "localImage" && record.path) {
            items.push({ type: "localImage", path: String(record.path) });
        }
        else if (record.type === "image" && record.url) {
            items.push({ type: "image", url: String(record.url) });
        }
    }
    return items;
}
sessionsRouter.get("/:id/sessions", requireUser, async (req, res) => {
    const context = hostOr404(req, res);
    if (!context?.host)
        return;
    const connection = connectionFor(context.userId, context.host);
    const cacheKey = `${context.userId}:${context.host.id}`;
    const cached = listCache.get(cacheKey);
    const wantsLive = String(req.query.live ?? "") === "1";
    if (!wantsLive &&
        !req.query.search &&
        !req.query.cursor &&
        cached &&
        Date.now() - cached.at < 30_000) {
        res.json(cached.data);
        return;
    }
    try {
        const result = await listSessions(connection, {
            limit: Number(req.query.limit ?? 60),
            cursor: req.query.cursor ? String(req.query.cursor) : null,
            search: req.query.search ? String(req.query.search) : null,
        });
        if (wantsLive) {
            await Promise.allSettled(result.sessions.slice(0, 5).map(async (session) => {
                const turns = await connection.request("thread/turns/list", { threadId: session.id, limit: 1, sortDirection: "desc", itemsView: "summary" }, 6_000);
                const newest = (turns.data ?? [])[0];
                if (!newest)
                    return;
                const status = String(newest.status ?? "");
                if (/inprogress|running|active/i.test(status))
                    session.status = "running";
                else if (/error|fail/i.test(status))
                    session.status = "error";
                else if (/wait|pending/i.test(status))
                    session.status = "waiting";
                session.lastTurnStatus = status || null;
                const completedAt = Number(newest.completedAt ?? 0);
                if (!session.updatedAt && completedAt)
                    session.updatedAt = completedAt;
            }));
        }
        if (!req.query.search && !req.query.cursor) {
            listCache.set(cacheKey, { at: Date.now(), data: result });
        }
        res.json(result);
    }
    catch (error) {
        if (cached) {
            res.json({ ...cached.data, warning: "stale cache" });
            return;
        }
        res.status(502).json({ error: error.message });
    }
});
sessionsRouter.get("/:id/projects", requireUser, async (req, res) => {
    const context = hostOr404(req, res);
    if (!context?.host)
        return;
    const connection = connectionFor(context.userId, context.host);
    const projectKey = `${context.userId}:${context.host.id}`;
    const cachedProjects = projectCache.get(projectKey);
    if (cachedProjects && Date.now() - cachedProjects.at < 300_000) {
        res.json(cachedProjects.data);
        return;
    }
    try {
        const result = await connection.request("project/list", { limit: 100, sortDirection: "asc", sortKey: "position" }, 20_000);
        const projects = (result.data ?? []).map((entry) => {
            const record = (entry ?? {});
            return {
                id: String(record.id ?? ""),
                name: String(record.name ?? ""),
                roots: Array.isArray(record.roots) ? record.roots.map(String) : [],
            };
        });
        const payload = { projects };
        projectCache.set(projectKey, { at: Date.now(), data: payload });
        res.json(payload);
    }
    catch (error) {
        res.json({ projects: [], warning: error.message });
    }
});
sessionsRouter.get("/:id/models", requireUser, async (req, res) => {
    const context = hostOr404(req, res);
    if (!context?.host)
        return;
    const connection = connectionFor(context.userId, context.host);
    try {
        const result = await connection.request("model/list", { limit: 100, includeHidden: false }, 20_000);
        const models = (result.data ?? []).map((entry) => {
            const record = (entry ?? {});
            return {
                id: String(record.id ?? record.model ?? ""),
                displayName: String(record.displayName ?? record.id ?? ""),
                description: record.description ? String(record.description) : null,
                isDefault: record.isDefault === true,
                defaultReasoningEffort: record.defaultReasoningEffort
                    ? String(record.defaultReasoningEffort)
                    : null,
                supportedReasoningEfforts: Array.isArray(record.supportedReasoningEfforts)
                    ? record.supportedReasoningEfforts
                        .map((entry) => {
                        if (typeof entry === "string")
                            return entry;
                        const value = (entry ?? {});
                        return String(value.reasoningEffort ?? value.effort ?? value.id ?? "");
                    })
                        .filter(Boolean)
                    : [],
            };
        });
        res.json({ models });
    }
    catch (error) {
        res.json({ models: [], warning: error.message });
    }
});
sessionsRouter.get("/:id/sessions/:sid", requireUser, async (req, res) => {
    const context = hostOr404(req, res);
    if (!context?.host)
        return;
    const connection = connectionFor(context.userId, context.host);
    try {
        const result = await readSession(connection, context.host.id, String(req.params.sid), {
            turns: Number(req.query.turns ?? 20),
        });
        res.json(result);
    }
    catch (error) {
        const fallback = cachedSession(connection.host.id, String(req.params.sid));
        if (fallback) {
            res.json({ ...fallback, warning: "stale cache" });
            return;
        }
        res.status(502).json({ error: error.message });
    }
});
sessionsRouter.get("/:id/sessions/:sid/files", requireUser, async (req, res) => {
    const context = hostOr404(req, res);
    if (!context?.host)
        return;
    const connection = connectionFor(context.userId, context.host);
    const threadId = String(req.params.sid);
    const query = String(req.query.q ?? "").trim();
    const cached = cachedSession(context.host.id, threadId);
    const roots = cached?.session.cwd ? [cached.session.cwd] : [];
    if (roots.length === 0) {
        res.json({ files: [] });
        return;
    }
    try {
        const files = await searchFiles(connection, roots, query);
        res.json({ files });
    }
    catch (error) {
        res.json({ files: [], warning: error.message });
    }
});
const MAX_EXEC_OUTPUT = 200_000;
function clipOutput(value) {
    const text = (value ?? "").replace(/\u001b\[[0-9;]*m/g, "");
    return text.length > MAX_EXEC_OUTPUT ? `${text.slice(0, MAX_EXEC_OUTPUT)}\n… truncated` : text;
}
sessionsRouter.post("/:id/sessions/:sid/exec", requireUser, async (req, res) => {
    const context = hostOr404(req, res);
    if (!context?.host)
        return;
    const connection = connectionFor(context.userId, context.host);
    const threadId = String(req.params.sid);
    const body = (req.body ?? {});
    const command = String(body.command ?? "").trim();
    if (!command) {
        res.status(400).json({ error: "command is required" });
        return;
    }
    if (command.length > 20_000) {
        res.status(400).json({ error: "command is too long" });
        return;
    }
    const known = cachedSummary(context.host.id, threadId);
    const cwd = String(body.cwd ?? known?.cwd ?? "").trim();
    const started = Date.now();
    // The Windows app-server rejects command/exec (sandbox setup), so go straight
    // to the agent's PowerShell runner for hosts whose Codex home is a drive path.
    const preferAgentExec = context.host.config.kind === "agent" &&
        /^[A-Za-z]:[\\/]/.test(String(context.host.config.codexHome ?? ""));
    if (preferAgentExec) {
        try {
            const result = (await agentExecForConfig(context.host.config, command, cwd));
            res.json({
                ok: (result.exitCode ?? 0) === 0,
                exitCode: result.exitCode ?? 0,
                stdout: clipOutput(result.stdout),
                stderr: clipOutput(result.stderr),
                cwd,
                durationMs: result.durationMs ?? Date.now() - started,
            });
        }
        catch (error) {
            res.status(502).json({ error: error.message });
        }
        return;
    }
    try {
        const result = await connection.request("command/exec", { command: ["/bin/sh", "-c", command], cwd: cwd || undefined }, 120_000);
        res.json({
            ok: (result.exitCode ?? 0) === 0,
            exitCode: result.exitCode ?? 0,
            stdout: clipOutput(result.stdout),
            stderr: clipOutput(result.stderr),
            cwd,
            durationMs: Date.now() - started,
        });
    }
    catch (error) {
        if (context.host.config.kind === "agent") {
            try {
                const result = (await agentExecForConfig(context.host.config, command, cwd));
                res.json({
                    ok: (result.exitCode ?? 0) === 0,
                    exitCode: result.exitCode ?? 0,
                    stdout: clipOutput(result.stdout),
                    stderr: clipOutput(result.stderr),
                    cwd,
                    durationMs: result.durationMs ?? Date.now() - started,
                });
                return;
            }
            catch {
                /* fall through to the original transport error */
            }
        }
        res.status(502).json({ error: error.message });
    }
});
/**
 * Live stream. Snapshots are authoritative reads; notifications are forwarded
 * so the client can render token deltas between snapshots.
 */
sessionsRouter.get("/:id/sessions/:sid/stream", requireUser, async (req, res) => {
    const context = hostOr404(req, res);
    if (!context?.host)
        return;
    const user = req.user;
    const hostId = context.host.id;
    const threadId = String(req.params.sid);
    const connection = connectionFor(user.id, context.host);
    res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
    });
    const buffer = streamBuffer(`${user.id}:${hostId}:${threadId}`);
    const lastEventId = Number(req.headers["last-event-id"] ?? 0);
    if (Number.isFinite(lastEventId) && lastEventId > 0) {
        for (const entry of buffer.events) {
            if (entry.id > lastEventId)
                res.write(entry.raw);
        }
    }
    const send = (event, data) => {
        buffer.nextId += 1;
        const raw = `id: ${buffer.nextId}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
        buffer.events.push({ id: buffer.nextId, raw });
        if (buffer.events.length > 200)
            buffer.events.shift();
        res.write(raw);
    };
    let metaSession = cachedSummary(hostId, threadId);
    const unsubscribe = connection.subscribe((event) => {
        if (!("method" in event))
            return;
        const candidate = event;
        const params = candidate.params ?? {};
        const touched = String(params.threadId ?? "") === threadId;
        if (!touched) {
            const thread = params.thread;
            if (!thread || String(thread.id ?? "") !== threadId)
                return;
        }
        if (candidate.id !== undefined) {
            send("request", candidate);
            return;
        }
        const method = candidate.method;
        if (method.startsWith("item/")) {
            const item = params.item;
            if (item && typeof item === "object") {
                send("item", {
                    turnId: String(params.turnId ?? ""),
                    item: mapItem(item, hostId, metaSession?.cwd ?? null),
                });
                return;
            }
        }
        if (method.startsWith("turn/")) {
            send("turn", { turnId: String(params.turnId ?? ""), status: method.slice(5) });
            return;
        }
        send("notification", { method, params });
    });
    let lastSignature = "";
    let lastTurnId = "";
    let lastStatus = "";
    let lastFullAt = 0;
    let lastTurnIds = "";
    let lastTurns = new Map();
    let closed = false;
    let failures = 0;
    const fullSnapshot = async (turns = 8, timelineLimit, live = true) => {
        const result = await readSession(connection, hostId, threadId, {
            turns,
            live,
            fresh: true,
            timelineLimit,
            session: metaSession,
        });
        if (!metaSession)
            metaSession = result.session;
        const signature = JSON.stringify(result.turns.map((turn) => [turn.id, turn.status, turn.items.length]));
        lastFullAt = Date.now();
        lastTurnId = result.turns.at(-1)?.id ?? "";
        const statusChanged = result.session.status !== lastStatus;
        lastStatus = result.session.status;
        if (statusChanged)
            send("status", { threadId, status: result.session.status });
        if (signature === lastSignature)
            return;
        lastSignature = signature;
        const ids = result.turns.map((turn) => turn.id).join("|");
        if (ids === lastTurnIds) {
            // Same turns, new items: ship only the turns that changed. Full
            // snapshots every tick were the main payload cost on long sessions.
            const changed = result.turns.filter((turn) => JSON.stringify(turn) !== lastTurns.get(turn.id));
            if (changed.length > 0)
                send("patch", { session: result.session, turns: changed });
            lastTurns = new Map(result.turns.map((turn) => [turn.id, JSON.stringify(turn)]));
            return;
        }
        lastTurnIds = ids;
        lastTurns = new Map(result.turns.map((turn) => [turn.id, JSON.stringify(turn)]));
        send("snapshot", result);
    };
    const tick = async () => {
        if (closed)
            return;
        try {
            await fullSnapshot();
            failures = 0;
        }
        catch (error) {
            failures += 1;
            // A transient agent timeout is not worth a red banner in the UI; the
            // next tick usually recovers. Only a persistent failure is reported.
            if (failures >= 3) {
                send("warning", { message: error.message });
                failures = 0;
            }
        }
    };
    if (metaSession) {
        send("meta", { session: metaSession });
    }
    else {
        try {
            const meta = await connection.request("thread/read", { threadId }, 20_000);
            metaSession = mapThread(meta?.thread);
            send("meta", { session: metaSession });
        }
        catch {
            /* the full snapshot below will surface the error */
        }
    }
    try {
        await fullSnapshot(8);
    }
    catch (error) {
        send("warning", { message: error.message });
    }
    let timer = null;
    const schedule = () => {
        timer = setTimeout(async () => {
            if (closed)
                return;
            await tick();
            if (!closed)
                schedule();
        }, lastStatus === "running" ? 2500 : 8_000);
    };
    schedule();
    req.on("close", () => {
        closed = true;
        if (timer)
            clearTimeout(timer);
        unsubscribe();
    });
});
sessionsRouter.get("/:id/sessions/:sid/items/:turnId", requireUser, async (req, res) => {
    const context = hostOr404(req, res);
    if (!context?.host)
        return;
    const connection = connectionFor(context.userId, context.host);
    try {
        const result = await connection.request("thread/turns/list", {
            threadId: String(req.params.sid),
            limit: 100,
            sortDirection: "desc",
            itemsView: "full",
        }, 60_000);
        const row = (result.data ?? []).find((turn) => String(turn.id) === String(req.params.turnId));
        if (!row) {
            res.status(404).json({ error: "turn not found" });
            return;
        }
        res.json(mapTurn(row, context.host.id, null));
    }
    catch (error) {
        res.status(502).json({ error: error.message });
    }
});
async function activeTurnId(connection, threadId) {
    try {
        const result = await connection.request("thread/turns/list", { threadId, limit: 2, sortDirection: "desc", itemsView: "summary" }, 12_000);
        const newest = (result.data ?? [])[0];
        if (!newest)
            return null;
        const status = String(newest.status ?? "");
        if (/inprogress|running|active/i.test(status))
            return String(newest.id ?? "");
        return null;
    }
    catch {
        // The stream already cached the transcript; use it if the live query is
        // slow rather than failing the send with a transport timeout.
        const cached = cachedSession(connection.host.id, threadId);
        const newest = cached?.turns.at(-1);
        if (newest && /inprogress|running|active/i.test(newest.status))
            return newest.id;
        return null;
    }
}
sessionsRouter.post("/:id/sessions/:sid/messages", requireUser, async (req, res) => {
    const context = hostOr404(req, res);
    if (!context?.host)
        return;
    const connection = connectionFor(context.userId, context.host);
    const threadId = String(req.params.sid);
    const body = (req.body ?? {});
    const items = inputItems(body);
    if (!items.length) {
        res.status(400).json({ error: "message is empty" });
        return;
    }
    const mode = String(body.mode ?? "auto");
    const clientId = newClientMessageId();
    const hasAttachments = items.some((item) => String(item.type ?? "") !== "text");
    try {
        const runningTurnId = await activeTurnId(connection, threadId);
        if (runningTurnId && (mode === "steer" || hasAttachments)) {
            await connection.request("turn/steer", {
                threadId,
                expectedTurnId: runningTurnId,
                clientUserMessageId: clientId,
                input: items,
            });
            res.json({ ok: true, mode: "steer", turnId: runningTurnId });
            return;
        }
        if (runningTurnId) {
            const queued = await queueMessage(connection, context.host, threadId, clientId, items, String(body.text ?? ""));
            if (!queued) {
                res.status(502).json({ error: "could not queue the message" });
                return;
            }
            res.json({ ok: true, mode: "queue", queued, turnId: runningTurnId });
            return;
        }
        try {
            await connection.request("thread/resume", { threadId }, 30_000);
        }
        catch (error) {
            const message = error.message;
            if (/active writer/i.test(message)) {
                const queued = await queueMessage(connection, context.host, threadId, clientId, items, String(body.text ?? ""));
                if (!queued) {
                    res.status(502).json({ error: "could not queue the message" });
                    return;
                }
                res.json({ ok: true, mode: "queue", queued, detail: "session is open in another client" });
                return;
            }
            throw error;
        }
        const turnParams = {
            threadId,
            clientUserMessageId: clientId,
            input: items,
        };
        if (body.model)
            turnParams.model = String(body.model);
        if (body.effort)
            turnParams.effort = String(body.effort);
        const permission = String(body.permission ?? "");
        if (permission === "full") {
            turnParams.approvalPolicy = "never";
            turnParams.sandboxPolicy = { type: "dangerFullAccess" };
        }
        else if (permission === "workspace") {
            turnParams.approvalPolicy = "on-request";
            turnParams.sandboxPolicy = { type: "workspaceWrite", networkAccess: false };
        }
        else if (permission === "readonly") {
            turnParams.approvalPolicy = "on-request";
            turnParams.sandboxPolicy = { type: "readOnly" };
        }
        const turn = await connection.request("turn/start", turnParams, 180_000);
        res.json({ ok: true, mode: "start", turnId: turn?.turn?.id ?? null });
    }
    catch (error) {
        res.status(502).json({ error: error.message });
    }
});
async function queueMessage(connection, host, threadId, clientId, items, text) {
    const textOnly = !items.some((item) => String(item.type ?? "") !== "text");
    // Agent hosts have their own CODEX_HOME and daemon queue. Run the CLI on
    // that machine first; the hub's private app-server queue is not shared with
    // the desktop/VSCode process that owns the running turn.
    if (host.config.kind === "agent" && textOnly && text.trim()) {
        try {
            const result = await agentQueueForConfig(host.config, threadId, text);
            if (result?.ok)
                return true;
        }
        catch {
            /* try the in-process queue below */
        }
    }
    try {
        await connection.request("thread/queue/add", {
            threadId,
            clientUserMessageId: clientId,
            input: items,
        });
        return true;
    }
    catch {
        /* fall through to the CLI queue, which the desktop app drains too */
    }
    if (!textOnly || !text.trim()) {
        return false;
    }
    if (host.config.kind === "agent")
        return false;
    const bin = host.config.codexBin || env.codexBin;
    const result = runRemote(host.config, [bin, "queue", "--thread", threadId, "--message", text, "--resume"], 90_000);
    return result.ok;
}
sessionsRouter.post("/:id/sessions/:sid/interrupt", requireUser, async (req, res) => {
    const context = hostOr404(req, res);
    if (!context?.host)
        return;
    const connection = connectionFor(context.userId, context.host);
    const threadId = String(req.params.sid);
    const body = (req.body ?? {});
    try {
        let turnId = String(body.turnId ?? "");
        if (!turnId)
            turnId = (await activeTurnId(connection, threadId)) ?? "";
        if (!turnId) {
            res.status(409).json({ error: "no running turn" });
            return;
        }
        try {
            await connection.request("turn/interrupt", { threadId, turnId }, 60_000);
        }
        catch (error) {
            if (!/active writer|thread not found|not loaded/i.test(error.message))
                throw error;
            await connection.request("thread/resume", { threadId }, 30_000);
            await connection.request("turn/interrupt", { threadId, turnId }, 60_000);
        }
        res.json({ ok: true, turnId });
    }
    catch (error) {
        res.status(502).json({ error: error.message });
    }
});
//# sourceMappingURL=sessions.js.map