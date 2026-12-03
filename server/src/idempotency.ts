import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import type { AuthenticatedRequest } from "./auth.js";
import { loadSecret } from "./env.js";
import {
  completeIdempotencyOperation,
  getIdempotencyOperation,
  insertIdempotencyOperation,
  markIdempotencyOperationUnknown,
  pruneIdempotencyOperations,
} from "./db.js";
import { IDEMPOTENCY_KEY_HEADER, supportsIdempotency } from "./contracts.js";

const OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RETENTION_MS = 30 * 24 * 60 * 60_000;
const activeOperations = new Set<string>();
const requestHashKey = crypto
  .createHmac("sha256", loadSecret())
  .update("codex-hub:idempotency-request-hash:v1")
  .digest();
let lastPruneAt = 0;

function activeKey(userId: string, operationId: string): string {
  return `${userId}:${operationId}`;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    if (Buffer.isBuffer(value)) return { bufferSha256: crypto.createHash("sha256").update(value).digest("hex") };
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, canonical(entry)]),
    );
  }
  return value;
}

function requestHash(req: Request): string {
  const payload = JSON.stringify([
    req.method.toUpperCase(),
    req.originalUrl,
    canonical(req.body ?? null),
  ]);
  return crypto.createHmac("sha256", requestHashKey).update(payload).digest("hex");
}

/** Lower-case UUID form used as the operation key, or null for invalid input. */
export function normalizeIdempotencyKey(value: unknown): string | null {
  const candidate = String(value ?? "").trim();
  return OPERATION_ID.test(candidate) ? candidate.toLowerCase() : null;
}

export function idempotencyRequestHash(req: Request): string {
  return requestHash(req);
}

function respondConflict(
  res: Response,
  operationId: string,
  code: "idempotency_key_reused" | "operation_outcome_unknown",
  message: string,
): void {
  res.status(409).json({
    error: message,
    code,
    operationId,
    ...(code === "operation_outcome_unknown" ? { state: "outcome_unknown" } : {}),
  });
}

/**
 * Register or replay one operation. Returns true when the caller may proceed
 * and false when a response has already been sent. Exported for bearer-only
 * internal routes that authenticate without a browser session cookie.
 */
export function beginIdempotencyOperation(
  userId: string,
  operationId: string,
  req: Request,
  res: Response,
): boolean {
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
    } else {
      activeOperations.add(key);
      res.setHeader(IDEMPOTENCY_KEY_HEADER, canonicalId);
      let completed = false;
      const sendJson = res.json.bind(res);
      res.json = ((body: unknown) => {
        if (!completed) {
          try {
            completeIdempotencyOperation(
              userId,
              canonicalId,
              res.statusCode,
              JSON.stringify(body ?? null),
            );
          } finally {
            completed = true;
            activeOperations.delete(key);
          }
        }
        return sendJson(body);
      }) as Response["json"];
      res.once("close", () => {
        if (completed) return;
        markIdempotencyOperationUnknown(userId, canonicalId);
        activeOperations.delete(key);
      });
      return true;
    }
  }

  if (!existing || existing.requestHash !== hash) {
    respondConflict(
      res,
      canonicalId,
      "idempotency_key_reused",
      `${IDEMPOTENCY_KEY_HEADER} was already used for a different request`,
    );
    return false;
  }

  if (existing.state === "completed" && existing.responseStatus !== null && existing.responseJson) {
    res.setHeader(IDEMPOTENCY_KEY_HEADER, canonicalId);
    res.setHeader("Idempotency-Replayed", "true");
    res.status(existing.responseStatus).json(JSON.parse(existing.responseJson) as unknown);
    return false;
  }

  if (existing.state === "pending" && activeOperations.has(key)) {
    res.setHeader(IDEMPOTENCY_KEY_HEADER, canonicalId);
    res.setHeader("Retry-After", "1");
    res.status(202).json({
      operationId: canonicalId,
      state: "in_progress",
      code: "operation_in_progress",
    });
    return false;
  }

  if (existing.state === "pending") {
    markIdempotencyOperationUnknown(userId, canonicalId);
  }
  respondConflict(
    res,
    canonicalId,
    "operation_outcome_unknown",
    "The earlier operation may have reached its target; it was not replayed",
  );
  return false;
}

export function idempotencyContract(req: Request, res: Response, next: NextFunction): void {
  const contentType = req.get("content-type") ?? "";
  if (
    !supportsIdempotency(req.method, req.path) ||
    (contentType !== "" && !/^application\/(?:[\w.-]+\+)?json(?:;|$)/i.test(contentType)) ||
    !(req as AuthenticatedRequest).user
  ) {
    next();
    return;
  }

  const rawOperationId = String(req.get(IDEMPOTENCY_KEY_HEADER) ?? "").trim();
  if (!rawOperationId) {
    next();
    return;
  }
  const operationId = normalizeIdempotencyKey(rawOperationId);
  if (!operationId) {
    res.status(400).json({
      error: `${IDEMPOTENCY_KEY_HEADER} must be a UUID`,
      code: "invalid_operation_id",
    });
    return;
  }

  const userId = (req as AuthenticatedRequest).user!.id;
  if (beginIdempotencyOperation(userId, operationId, req, res)) next();
}
