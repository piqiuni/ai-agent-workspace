import express, { type Request, type Response } from "express";

import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { isValidScopeId, isValidScopeType } from "../secretBundleCrypto.js";
import {
  createSecretBundle,
  fetchSecretBundleEnvelope,
  getOwnerSecretBundle,
  listOwnerSecretBundles,
  rekeySecretBundle,
  type SecretBundleFailure,
} from "../secretBundleService.js";

/**
 * ADR 0024 SecretBundle v1 HTTP router (`/api/secret-bundles`).
 *
 * - Every route enforces `Cache-Control: no-store`.
 * - Owner read-only metadata routes require `requireUser` and never return
 *   ciphertext, wrapped keys, or raw signatures.
 * - Device-signed routes verify Ed25519 transcripts and never depend on, set,
 *   or modify `ch_session` cookies.
 */
export const secretBundlesRouter = express.Router();

secretBundlesRouter.use((_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

function sendFailure(res: Response, failure: SecretBundleFailure): void {
  const payload: Record<string, unknown> = {
    error: failure.error,
    code: failure.code,
  };
  if (failure.currentRevision !== undefined) {
    payload.currentRevision = failure.currentRevision;
  }
  if (failure.currentKeyEpoch !== undefined) {
    payload.currentKeyEpoch = failure.currentKeyEpoch;
  }
  res.status(failure.httpStatus).json(payload);
}

function headerValue(req: Request, name: string): string {
  const value = req.headers[name];
  if (Array.isArray(value)) return String(value[0] ?? "").trim();
  return typeof value === "string" ? value.trim() : "";
}

function parseOptionalPositiveIntQuery(raw: unknown): { ok: true; value: number } | { ok: false } {
  if (raw === undefined || raw === "") return { ok: true, value: 0 };
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) return { ok: false };
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return { ok: false };
  return { ok: true, value: parsed };
}

function parseIssuedAtHeader(raw: string): number {
  if (!/^\d+$/.test(raw)) return -1;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : -1;
}

secretBundlesRouter.get("/", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const scopeTypeRaw = typeof req.query.scopeType === "string" ? req.query.scopeType : undefined;
  const scopeIdRaw = typeof req.query.scopeId === "string" ? req.query.scopeId : undefined;
  if (scopeTypeRaw !== undefined && !isValidScopeType(scopeTypeRaw)) {
    res.status(400).json({ error: "invalid scopeType filter", code: "secret_bundle_scope_invalid" });
    return;
  }
  if (scopeIdRaw !== undefined && !isValidScopeId(scopeIdRaw)) {
    res.status(400).json({ error: "invalid scopeId filter", code: "secret_bundle_scope_invalid" });
    return;
  }
  const bundles = listOwnerSecretBundles(user.id, {
    scopeType: scopeTypeRaw,
    scopeId: scopeIdRaw,
  });
  res.json({ bundles });
});

secretBundlesRouter.post("/", (req: Request, res: Response) => {
  const result = createSecretBundle(req.body);
  if (!result.ok) {
    sendFailure(res, result);
    return;
  }
  const { ok: _ok, ...responseBody } = result;
  res.status(201).json(responseBody);
});

secretBundlesRouter.post("/:bundleId/rekey", (req: Request, res: Response) => {
  const result = rekeySecretBundle(String(req.params.bundleId), req.body);
  if (!result.ok) {
    sendFailure(res, result);
    return;
  }
  const { ok: _ok, ...responseBody } = result;
  res.status(200).json(responseBody);
});

secretBundlesRouter.get("/:bundleId/envelope", (req: Request, res: Response) => {
  const revisionQuery = parseOptionalPositiveIntQuery(req.query.revision);
  if (!revisionQuery.ok) {
    res.status(400).json({
      error: "revision query parameter must be a non-negative integer",
      code: "secret_bundle_revision_invalid",
    });
    return;
  }
  const result = fetchSecretBundleEnvelope({
    bundleId: String(req.params.bundleId),
    revision: revisionQuery.value,
    deviceId: headerValue(req, "x-device-id"),
    signature: headerValue(req, "x-device-signature"),
    nonce: headerValue(req, "x-device-nonce"),
    issuedAt: parseIssuedAtHeader(headerValue(req, "x-device-issued-at")),
  });
  if (!result.ok) {
    sendFailure(res, result);
    return;
  }
  const { ok: _ok, ...responseBody } = result;
  res.status(200).json(responseBody);
});

secretBundlesRouter.get("/:bundleId", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const result = getOwnerSecretBundle(user.id, String(req.params.bundleId));
  if (!result.ok) {
    sendFailure(res, result);
    return;
  }
  res.json({ bundle: result.bundle });
});
