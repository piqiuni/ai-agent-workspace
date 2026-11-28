import fs from "node:fs";
import { mapItem } from "./sessions.js";
import { runRemote } from "./rpc/host-connection.js";
import { agentTailForConfig, agentWindowForConfig } from "./agents.js";
// One tail read drives both the transcript and each SSE tick; 384 KiB covers
// several turns of typical sessions and keeps the control-plane stall short.
const TAIL_BYTES = 384 * 1024;
export async function readRolloutTail(config, filePath, bytes = TAIL_BYTES) {
    if (!filePath)
        return "";
    if (config.kind === "agent") {
        try {
            return await agentTailForConfig(config, filePath, bytes);
        }
        catch {
            return "";
        }
    }
    if (config.kind === "ssh") {
        const result = runRemote(config, ["tail", "-c", String(bytes), filePath], 15_000);
        return result.ok ? result.stdout : "";
    }
    try {
        const handle = fs.openSync(filePath, "r");
        const size = fs.fstatSync(handle).size;
        const length = Math.min(size, bytes);
        const buffer = Buffer.alloc(length);
        fs.readSync(handle, buffer, 0, length, size - length);
        fs.closeSync(handle);
        return buffer.toString("utf8");
    }
    catch {
        return "";
    }
}
/** Start at the N-th last task_started line. Works without a POSIX shell. */
export async function readRolloutWindow(config, filePath, turns) {
    if (!filePath)
        return "";
    if (config.kind === "agent") {
        try {
            return await agentWindowForConfig(config, filePath, turns);
        }
        catch {
            return "";
        }
    }
    if (config.kind === "ssh") {
        const script = `o=$(grep -b '"type":"task_started"' -- "${filePath}" | tail -n ${turns} | head -n 1 | cut -d: -f1); ` +
            `if [ -n "$o" ]; then tail -c +$((o+1)) -- "${filePath}"; else tail -c 2097152 -- "${filePath}"; fi | tail -c 12582912`;
        const result = runRemote(config, ["sh", "-c", script], 30_000);
        return result.ok ? result.stdout : "";
    }
    try {
        const whole = fs.readFileSync(filePath, "utf8");
        const marker = '"type":"task_started"';
        let searchFrom = whole.length;
        let boundary = -1;
        for (let found = 0; found < turns; found += 1) {
            const previous = whole.lastIndexOf(marker, searchFrom - 1);
            if (previous < 0)
                break;
            boundary = previous;
            searchFrom = previous;
        }
        if (boundary >= 0) {
            const lineStart = whole.lastIndexOf("\n", boundary) + 1;
            return whole.slice(lineStart);
        }
        return whole.slice(-2 * 1024 * 1024);
    }
    catch {
        return "";
    }
}
/**
 * The desktop app and the CLI append every item to a rollout JSONL file as it
 * happens. Reading the tail is the only fully non-intrusive way to follow a
 * turn that another app-server owns, so it drives live progress.
 */
export function scanRollout(text, hostId, cwd, maxItems = 400) {
    const lines = text.split(/\r?\n/);
    const turns = new Map();
    let activeTurnId = null;
    let lastTurnId = null;
    let lastEventAt = null;
    let lastCompleteOrdinal = -Infinity;
    let lastContentOrdinal = -Infinity;
    const ensureTurn = (turnId) => {
        const existing = turns.get(turnId);
        if (existing)
            return existing;
        const created = {
            id: turnId,
            running: false,
            status: "completed",
            items: [],
            lastEventAt: null,
            startedAt: null,
            completedAt: null,
        };
        turns.set(turnId, created);
        return created;
    };
    for (const line of lines) {
        if (!line || line[0] !== "{")
            continue;
        let record;
        try {
            record = JSON.parse(line);
        }
        catch {
            continue;
        }
        const timestamp = Date.parse(String(record.timestamp ?? ""));
        const ordinal = Number(record.ordinal);
        if (Number.isFinite(timestamp))
            lastEventAt = Math.max(lastEventAt ?? 0, timestamp);
        const payload = record.payload;
        if (!payload)
            continue;
        if (record.type !== "event_msg" && record.type !== "response_item")
            continue;
        const payloadType = String(payload.type ?? "");
        const turnId = String(payload.turn_id ?? payload.turn_attribution?.turn_id ?? "");
        if (payloadType === "task_started" && turnId) {
            activeTurnId = turnId;
            lastTurnId = turnId;
            const turn = ensureTurn(turnId);
            turn.running = true;
            turn.status = "inProgress";
            turn.lastEventAt = timestamp;
            turn.startedAt = Number.isFinite(timestamp) ? timestamp : null;
            continue;
        }
        if (payloadType === "task_complete" && turnId) {
            const turn = ensureTurn(turnId);
            turn.running = false;
            turn.status = "completed";
            turn.lastEventAt = timestamp;
            turn.completedAt = Number.isFinite(timestamp) ? timestamp : null;
            if (activeTurnId === turnId)
                activeTurnId = null;
            if (Number.isFinite(ordinal))
                lastCompleteOrdinal = Math.max(lastCompleteOrdinal, ordinal);
            continue;
        }
        if (payloadType === "turn_aborted" && turnId) {
            const turn = ensureTurn(turnId);
            turn.running = false;
            turn.status = "interrupted";
            turn.lastEventAt = timestamp;
            turn.completedAt = Number.isFinite(timestamp) ? timestamp : null;
            if (activeTurnId === turnId)
                activeTurnId = null;
            if (Number.isFinite(ordinal))
                lastCompleteOrdinal = Math.max(lastCompleteOrdinal, ordinal);
            continue;
        }
        // Assistant commentary is written as a normal response item before the
        // matching item_completed record. Reading it directly makes an in-flight
        // turn visible at message granularity instead of "nothing until it ends".
        if (payloadType === "message") {
            const role = String(payload.role ?? "");
            if (role !== "assistant" && role !== "user")
                continue;
            const itemTurnId = turnId || activeTurnId || lastTurnId;
            if (!itemTurnId)
                continue;
            const turn = ensureTurn(itemTurnId);
            const mapped = mapItem({
                type: role === "assistant" ? "AgentMessage" : "UserMessage",
                id: payload.id,
                content: payload.content,
            }, hostId, cwd);
            const sameUserText = /userMessage/i.test(mapped.type) &&
                turn.items.some((entry) => /userMessage/i.test(entry.type) &&
                    (entry.text ?? '').trim() === (mapped.text ?? '').trim());
            if (mapped.id && !sameUserText && !turn.items.some((entry) => entry.id === mapped.id)) {
                turn.items.push(mapped);
                if (turn.items.length > maxItems)
                    turn.items.splice(0, turn.items.length - maxItems);
                turn.lastEventAt = timestamp;
                if (Number.isFinite(ordinal))
                    lastContentOrdinal = Math.max(lastContentOrdinal, ordinal);
            }
            continue;
        }
        if (payloadType === "item_completed" && payload.item) {
            const item = payload.item;
            const itemTurnId = turnId || activeTurnId;
            if (!itemTurnId)
                continue;
            const turn = ensureTurn(itemTurnId);
            const mapped = mapItem(item, hostId, cwd);
            if (turn.items.some((entry) => entry.id === mapped.id))
                continue;
            if (/userMessage/i.test(mapped.type) &&
                turn.items.some((entry) => /userMessage/i.test(entry.type) &&
                    (entry.text ?? '').trim() === (mapped.text ?? '').trim())) {
                continue;
            }
            turn.items.push(mapped);
            turn.lastEventAt = timestamp;
            if (Number.isFinite(ordinal))
                lastContentOrdinal = Math.max(lastContentOrdinal, ordinal);
            if (turn.items.length > maxItems)
                turn.items.splice(0, turn.items.length - maxItems);
        }
    }
    const ordered = [...turns.values()].sort((left, right) => (left.lastEventAt ?? 0) - (right.lastEventAt ?? 0));
    // A tail window can start after task_started, so absence of task_complete is
    // also evidence of an in-flight turn.
    const running = activeTurnId !== null ||
        (lastContentOrdinal > lastCompleteOrdinal && lastContentOrdinal > -Infinity);
    return {
        running,
        turnId: activeTurnId ?? lastTurnId,
        lastEventAt,
        turns: ordered,
    };
}
//# sourceMappingURL=rollout.js.map