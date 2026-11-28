import crypto from "node:crypto";
import { loadSecret } from "./env.js";
import { completeIdempotencyOperation, getIdempotencyOperation, insertIdempotencyOperation, markIdempotencyOperationUnknown, pruneIdempotencyOperations, } from "./db.js";
import { IDEMPOTENCY_KEY_HEADER, supportsIdempotency } from "./contracts.js";
const OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RETENTION_MS = 30 * 24 * 60 * 60_000;
const activeOperations = new Set();
const requestHashKey = crypto
    .createHmac("sha256", loadSecret())
    .update("codex-hub:idempotency-request-hash:v1")
    .digest();
let lastPruneAt = 0;
function activeKey(userId, operationId) {
    return `${userId}:${operationId}`;
}
function canonical(value) {
    if (Array.isArray(value))
        return value.map(canonical);
    if (value && typeof value === "object") {
        if (Buffer.isBuffer(value))
            return { bufferSha256: crypto.createHash("sha256").update(value).digest("hex") };
        return Object.fromEntries(Object.entries(value)
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([key, entry]) => [key, canonical(entry)]));
    }
    return value;
}
function requestHash(req) {
    const payload = JSON.stringify([
        req.method.toUpperCase(),
        req.originalUrl,
        canonical(req.body ?? null),
    ]);
    return crypto.createHmac("sha256", requestHashKey).update(payload).digest("hex");
}
function respondConflict(res, operationId, code, message) {
    res.status(409).json({
        error: message,
        code,
        operationId,
        ...(code === "operation_outcome_unknown" ? { state: "outcome_unknown" } : {}),
    });
}
export function idempotencyContract(req, res, next) {
    const contentType = req.get("content-type") ?? "";
    if (!supportsIdempotency(req.method, req.path) ||
        (contentType !== "" && !/^application\/(?:[\w.-]+\+)?json(?:;|$)/i.test(contentType)) ||
        !req.user) {
        next();
        return;
    }
    const operationId = String(req.get(IDEMPOTENCY_KEY_HEADER) ?? "").trim();
    if (!operationId) {
        next();
        return;
    }
    if (!OPERATION_ID.test(operationId)) {
        res.status(400).json({
            error: `${IDEMPOTENCY_KEY_HEADER} must be a UUID`,
            code: "invalid_operation_id",
        });
        return;
    }
    const userId = req.user.id;
    const canonicalId = operationId.toLowerCase();
    const key = activeKey(userId, canonicalId);
    const hash = requestHash(req);
    let existing = getIdempotencyOperation(userId, canonicalId);
    if (!existing) {
        const now = Date.now();
        if (now - lastPruneAt > 60_000) {
            pruneIdempotencyOperations(now - RETENTION_MS);
            lastPruneAt = now;
        }
        if (!insertIdempotencyOperation(userId, canonicalId, hash)) {
            existing = getIdempotencyOperation(userId, canonicalId);
        }
        else {
            activeOperations.add(key);
            res.setHeader(IDEMPOTENCY_KEY_HEADER, canonicalId);
            let completed = false;
            const sendJson = res.json.bind(res);
            res.json = ((body) => {
                if (!completed) {
                    try {
                        completeIdempotencyOperation(userId, canonicalId, res.statusCode, JSON.stringify(body ?? null));
                    }
                    finally {
                        completed = true;
                        activeOperations.delete(key);
                    }
                }
                return sendJson(body);
            });
            res.once("close", () => {
                if (completed)
                    return;
                markIdempotencyOperationUnknown(userId, canonicalId);
                activeOperations.delete(key);
            });
            next();
            return;
        }
    }
    if (!existing || existing.requestHash !== hash) {
        respondConflict(res, canonicalId, "idempotency_key_reused", `${IDEMPOTENCY_KEY_HEADER} was already used for a different request`);
        return;
    }
    if (existing.state === "completed" && existing.responseStatus !== null && existing.responseJson) {
        res.setHeader(IDEMPOTENCY_KEY_HEADER, canonicalId);
        res.setHeader("Idempotency-Replayed", "true");
        res.status(existing.responseStatus).json(JSON.parse(existing.responseJson));
        return;
    }
    if (existing.state === "pending" && activeOperations.has(key)) {
        res.setHeader(IDEMPOTENCY_KEY_HEADER, canonicalId);
        res.setHeader("Retry-After", "1");
        res.status(202).json({
            operationId: canonicalId,
            state: "in_progress",
            code: "operation_in_progress",
        });
        return;
    }
    if (existing.state === "pending") {
        markIdempotencyOperationUnknown(userId, canonicalId);
    }
    respondConflict(res, canonicalId, "operation_outcome_unknown", "The earlier operation may have reached its target; it was not replayed");
}
//# sourceMappingURL=idempotency.js.map