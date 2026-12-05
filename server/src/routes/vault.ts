import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { isPlainObject } from "../vault/integrity.js";
import {
  exportVaultBundle,
  previewVaultRestore,
  restoreVaultBundle,
  type VaultServiceOptions,
} from "../vault/service.js";
import { VAULT_MAX_BYTES, VaultError, type VaultRestoreSections } from "../vault/types.js";

/**
 * Sovrel Vault sanitized backup & preview/restore routes (`/api/vault`).
 *
 * Security invariants:
 * - Every route requires an authenticated user (`requireUser`) and sets
 *   `Cache-Control: no-store`.
 * - Every endpoint is a `POST` route protected by global `csrfProtection`.
 * - Enforces a strict 2 MiB payload cap, schema validation, SHA-256 integrity
 *   verification, and rejects any credential/secret keys or values.
 */
export interface VaultRouterDeps {
  serviceOptions?: VaultServiceOptions;
}

const PREVIEW_ENVELOPE_KEYS = new Set<string>(["bundle"]);
const RESTORE_ENVELOPE_KEYS = new Set<string>(["bundle", "sections", "overwriteExisting"]);

function checkContentLengthLimit(req: Request): void {
  const rawLength = req.headers["content-length"];
  if (typeof rawLength === "string") {
    const parsed = Number(rawLength);
    if (Number.isFinite(parsed) && parsed > VAULT_MAX_BYTES) {
      throw new VaultError(
        413,
        "payload_too_large",
        `Vault request exceeds maximum size of ${VAULT_MAX_BYTES} bytes (2 MiB)`,
      );
    }
  }
}

function sendVaultError(res: Response, error: unknown, fallbackMessage: string): void {
  if (error instanceof VaultError) {
    res.status(error.status).json({
      error: error.message,
      code: error.code,
      ...error.extra,
    });
    return;
  }
  res.status(500).json({
    error: fallbackMessage,
    code: "internal_error",
  });
}

export function createVaultRouter(deps: VaultRouterDeps = {}): express.Router {
  const router = express.Router();
  const options = deps.serviceOptions ?? {};

  router.post("/export", requireUser, (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const user = (req as AuthenticatedRequest).user!;
    try {
      const result = exportVaultBundle(user.id, options);
      res.status(200).json(result);
    } catch (error) {
      sendVaultError(res, error, "Unable to export vault backup");
    }
  });

  router.post("/preview", requireUser, (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const user = (req as AuthenticatedRequest).user!;
    try {
      checkContentLengthLimit(req);
      if (!isPlainObject(req.body)) {
        throw new VaultError(
          400,
          "invalid_request",
          'Request body must be a JSON object containing "bundle"',
        );
      }
      const keys = Object.keys(req.body);
      if (
        !Object.prototype.hasOwnProperty.call(req.body, "bundle") ||
        req.body.bundle === undefined ||
        keys.some((key) => !PREVIEW_ENVELOPE_KEYS.has(key))
      ) {
        throw new VaultError(
          400,
          "invalid_request",
          'Request body must contain only the "bundle" field',
        );
      }
      const preview = previewVaultRestore(user.id, req.body.bundle, options);
      res.status(200).json(preview);
    } catch (error) {
      sendVaultError(res, error, "Unable to preview vault restore");
    }
  });

  router.post("/restore", requireUser, (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const user = (req as AuthenticatedRequest).user!;
    try {
      checkContentLengthLimit(req);
      if (!isPlainObject(req.body)) {
        throw new VaultError(400, "invalid_request", "Request body must be a JSON object");
      }
      for (const key of Object.keys(req.body)) {
        if (!RESTORE_ENVELOPE_KEYS.has(key)) {
          throw new VaultError(
            400,
            "invalid_request",
            `Request body contains unsupported field "${key}"`,
          );
        }
      }
      if (!Object.prototype.hasOwnProperty.call(req.body, "bundle") || req.body.bundle === undefined) {
        throw new VaultError(400, "invalid_request", 'Request body must include "bundle"');
      }
      const report = restoreVaultBundle(
        user.id,
        {
          bundle: req.body.bundle,
          sections: req.body.sections as VaultRestoreSections | undefined,
          overwriteExisting: req.body.overwriteExisting as boolean | undefined,
        },
        options,
      );
      res.status(200).json(report);
    } catch (error) {
      sendVaultError(res, error, "Unable to restore vault backup");
    }
  });

  return router;
}

export const vaultRouter = createVaultRouter();
