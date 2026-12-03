import express, { type Request, type Response } from "express";
import { IDEMPOTENCY_KEY_HEADER } from "../contracts.js";
import {
  type DelegationCapabilityBinding,
  issueDelegationCapability,
  reserveDelegationCapabilityIssuance,
  takeDelegationCapability,
  verifyDelegationControlSecret,
} from "../delegationCapability.js";
import { findUserById, getAgent, getHost } from "../db.js";
import {
  createDelegationPlan,
  DelegationPlanError,
  delegationPlanErrorPayload,
  publicDelegation,
} from "../delegationPlanCreation.js";
import { forbiddenPlanEntryField } from "../delegationPlanEntryContract.js";
import { sourceSessionIsKnown } from "../sourceSessionOwnership.js";
import {
  beginIdempotencyOperation,
  normalizeIdempotencyKey,
} from "../idempotency.js";

export const internalDelegationsRouter = express.Router();

function normalizeAddress(address: string): string {
  const value = address.trim().toLowerCase();
  return value.startsWith("::ffff:") ? value.slice("::ffff:".length) : value;
}

function isLoopbackAddress(address: string): boolean {
  const value = normalizeAddress(address);
  return value === "::1" || value === "[::1]" || value === "localhost" || /^127(?:\.\d{1,3}){3}$/.test(value);
}

function isLoopbackHostHeader(hostHeader: string): boolean {
  if (!hostHeader.trim()) return false;
  try {
    const hostname = new URL(`http://${hostHeader}`).hostname;
    return isLoopbackAddress(hostname.replace(/^\[|\]$/g, ""));
  } catch {
    return false;
  }
}

/**
 * Bearer-only, direct-loopback entry for the CLI plan slice. Forwarded headers
 * are rejected so a local tunnel process cannot relabel an external request.
 */
function isDirectLoopback(req: Request): boolean {
  if (req.headers["x-forwarded-for"] !== undefined || req.headers.forwarded !== undefined) {
    return false;
  }
  const remote = req.socket.remoteAddress ?? "";
  if (!isLoopbackAddress(remote)) return false;
  return isLoopbackHostHeader(String(req.headers.host ?? ""));
}

function bearer(req: Request): string {
  const header = String(req.headers.authorization ?? "");
  return header.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : "";
}

function hasControlCharacters(value: string): boolean {
  return /[\u0000-\u001f]/.test(value);
}

function rejectedField(res: Response, field: string): void {
  res.status(400).json({
    error: `body field is not allowed: ${field}`,
    code: "validation_failed",
    field,
  });
}

function rejectForbiddenFields(res: Response, body: Record<string, unknown>): boolean {
  if (!body.target || typeof body.target !== "object" || Array.isArray(body.target)) {
    res.status(400).json({ error: "target is required", code: "validation_failed" });
    return true;
  }
  const rejection = forbiddenPlanEntryField(body);
  if (rejection) {
    rejectedField(res, rejection.field);
    return true;
  }
  return false;
}

const CAPABILITY_BINDING_FIELDS = [
  "userId",
  "sourceAgentId",
  "sourceHostId",
  "sourceSessionId",
] as const;

function rejectedCapabilityField(res: Response, field: string, error: string): void {
  res.status(400).json({
    error,
    code: "validation_failed",
    field: field.slice(0, 100),
  });
}

function capabilityField(value: unknown, maximum: number): string | null {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= maximum &&
    !hasControlCharacters(value)
    ? value
    : null;
}

function capabilityBindingOf(
  res: Response,
  body: Record<string, unknown>,
): DelegationCapabilityBinding | null {
  for (const key of Object.keys(body)) {
    if (!(CAPABILITY_BINDING_FIELDS as readonly string[]).includes(key)) {
      rejectedCapabilityField(res, key, `body field is not allowed: ${key.slice(0, 100)}`);
      return null;
    }
  }
  const userId = capabilityField(body.userId, 100);
  if (!userId) {
    rejectedCapabilityField(res, "userId", "userId is invalid");
    return null;
  }
  const sourceAgentId = capabilityField(body.sourceAgentId, 100);
  if (!sourceAgentId) {
    rejectedCapabilityField(res, "sourceAgentId", "sourceAgentId is invalid");
    return null;
  }
  const sourceHostId = capabilityField(body.sourceHostId, 100);
  if (!sourceHostId) {
    rejectedCapabilityField(res, "sourceHostId", "sourceHostId is invalid");
    return null;
  }
  const sourceSessionId = capabilityField(body.sourceSessionId, 512);
  if (!sourceSessionId) {
    rejectedCapabilityField(res, "sourceSessionId", "sourceSessionId is invalid");
    return null;
  }
  return { userId, sourceAgentId, sourceHostId, sourceSessionId };
}

internalDelegationsRouter.post("/delegation-capabilities", (req: Request, res: Response) => {
  if (!isDirectLoopback(req)) {
    res.status(403).json({
      error: "internal delegation capability entry is loopback-only",
      code: "forbidden",
    });
    return;
  }

  const control = bearer(req);
  if (!control || hasControlCharacters(control) || !verifyDelegationControlSecret(control)) {
    res.status(401).json({ error: "invalid control secret", code: "unauthenticated" });
    return;
  }

  const body = (req.body ?? {}) as Record<string, unknown>;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    res.status(400).json({ error: "body must be an object", code: "validation_failed" });
    return;
  }
  const binding = capabilityBindingOf(res, body);
  if (!binding) return;

  const user = findUserById(binding.userId);
  if (!user) {
    res.status(403).json({ error: "unknown user", code: "forbidden" });
    return;
  }
  const agent = getAgent(binding.sourceAgentId);
  if (!agent || agent.userId !== user.id || agent.revoked) {
    res.status(403).json({ error: "source agent is not owned by user", code: "forbidden" });
    return;
  }
  const host = getHost(user.id, binding.sourceHostId);
  if (!host) {
    res.status(403).json({ error: "source host is not owned by user", code: "forbidden" });
    return;
  }
  if (!sourceSessionIsKnown(user.id, host.id, binding.sourceSessionId)) {
    res.status(403).json({
      error: "source session ownership is not verified",
      code: "forbidden",
    });
    return;
  }

  if (!reserveDelegationCapabilityIssuance()) {
    res.status(429).json({
      error: "delegation capability issuance is rate limited",
      code: "rate_limited",
    });
    return;
  }

  try {
    const issued = issueDelegationCapability(binding);
    res.status(201).json({
      filePath: issued.filePath,
      nonce: issued.nonce,
      expiresAt: issued.expiresAt,
      aclUnverified: issued.aclUnverified,
    });
  } catch {
    // Never echo a path, nonce or filesystem error from the issuer.
    res.status(500).json({ error: "delegation capability issuance failed", code: "internal_error" });
  }
});

internalDelegationsRouter.post("/delegation-plans", (req: Request, res: Response) => {
  if (!isDirectLoopback(req)) {
    res.status(403).json({ error: "internal delegation entry is loopback-only", code: "forbidden" });
    return;
  }

  const token = bearer(req);
  if (!token || hasControlCharacters(token)) {
    res.status(401).json({ error: "invalid capability token", code: "unauthenticated" });
    return;
  }
  const binding = takeDelegationCapability(token);
  if (!binding) {
    res.status(401).json({ error: "invalid capability token", code: "unauthenticated" });
    return;
  }

  const rawOperationId = String(req.get(IDEMPOTENCY_KEY_HEADER) ?? "").trim();
  if (!rawOperationId) {
    res.status(400).json({
      error: `${IDEMPOTENCY_KEY_HEADER} is required`,
      code: "invalid_operation_id",
    });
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
  if (!beginIdempotencyOperation(binding.userId, operationId, req, res)) return;

  const body = (req.body ?? {}) as Record<string, unknown>;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    res.status(400).json({ error: "body must be an object", code: "validation_failed" });
    return;
  }
  if (rejectForbiddenFields(res, body)) return;

  try {
    const delegation = createDelegationPlan({
      userId: binding.userId,
      sourceAgentId: binding.sourceAgentId,
      sourceHostId: binding.sourceHostId,
      sourceSessionId: binding.sourceSessionId,
      body,
    });
    res.status(201).json({
      delegation: {
        ...publicDelegation(delegation),
        executionMode: "preview_only",
        requiresUserConfirmation: true,
      },
      executionMode: "preview_only",
      requiresUserConfirmation: true,
    });
  } catch (error) {
    if (error instanceof DelegationPlanError) {
      res.status(error.status).json(delegationPlanErrorPayload(error));
      return;
    }
    throw error;
  }
});
