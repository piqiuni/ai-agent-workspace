import express, { type Request, type RequestHandler, type Response } from "express";

import { type AuthenticatedRequest } from "../../auth.js";
import { requestUsesHttps } from "../../csrf.js";
import {
  SshAuthorizedKeyProvisionerError,
  type SshAuthorizedKeyBindingInput,
  type SshDeviceAuthorizedKeyRequest,
  type SshOwnerAuthorizedKeyRequest,
  type SshPairingAuthorizedKeyRequest,
  type SshAuthorizedKeyProvisioner,
} from "./authorizedKeys.js";

const MAX_BODY_BYTES = 64 * 1024;

export interface SshAuthorizedKeyRouterOptions {
  readonly provisioner: SshAuthorizedKeyProvisioner;
  readonly requireOwner: RequestHandler;
  readonly csrfProtection: RequestHandler;
}

function body(req: Request): Record<string, unknown> {
  const value = req.body as unknown;
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function bindingFromBody(value: Record<string, unknown>): SshAuthorizedKeyBindingInput {
  return {
    gatewayId: value.gatewayId as string,
    deviceId: value.deviceId as string,
    bootstrapDigest: value.bootstrapDigest as string,
    route: value.route,
    routeHandle: value.routeHandle as string,
    keyHandle: value.keyHandle as string,
    publicKey: value.publicKey as string,
  } as SshAuthorizedKeyBindingInput;
}

function pairingRequest(value: Record<string, unknown>): SshPairingAuthorizedKeyRequest {
  return {
    ...bindingFromBody(value),
    bootstrap: value.bootstrap,
    devicePublicBundle: value.devicePublicBundle,
    requestedGrants: Array.isArray(value.requestedGrants) ? value.requestedGrants : [],
    nonce: value.nonce as string,
    issuedAt: value.issuedAt as number,
    signature: value.signature as string,
    mutationSignature: value.mutationSignature as string,
  } as SshPairingAuthorizedKeyRequest;
}

function deviceRequest(
  value: Record<string, unknown>,
  action: "upsert" | "remove",
): SshDeviceAuthorizedKeyRequest {
  return {
    ...bindingFromBody(value),
    action,
    nonce: value.nonce as string,
    issuedAt: value.issuedAt as number,
    signature: value.signature as string,
  } as SshDeviceAuthorizedKeyRequest;
}

function ownerRequest(
  value: Record<string, unknown>,
  req: Request,
): SshOwnerAuthorizedKeyRequest {
  return {
    ...bindingFromBody(value),
    actorUserId: (req as AuthenticatedRequest).user!.id,
    operationId: typeof value.operationId === "string" ? value.operationId : undefined,
  };
}

function finish<T>(res: Response, operation: () => T): void {
  try {
    res.json({ ok: true, result: operation() });
  } catch (error) {
    if (error instanceof SshAuthorizedKeyProvisionerError) {
      res.status(error.httpStatus).json({
        ok: false,
        error: error.message,
        code: error.code,
        retryable: error.retryable,
      });
      return;
    }
    res.status(500).json({
      ok: false,
      error: "SSH authorized key provisioning failed",
      code: "ssh_key_provisioning_failed",
      retryable: true,
    });
  }
}

function isLoopback(remoteAddress: string | undefined): boolean {
  return (
    remoteAddress === "127.0.0.1" ||
    remoteAddress === "::ffff:127.0.0.1" ||
    remoteAddress === "::1"
  );
}

export function createSshAuthorizedKeyRouter(
  options: SshAuthorizedKeyRouterOptions,
): express.Router {
  const router = express.Router();
  router.use((req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    const length = Number(req.headers["content-length"] ?? 0);
    if (Number.isFinite(length) && length > MAX_BODY_BYTES) {
      res.status(413).json({
        ok: false,
        code: "invalid_request",
        error: "request body is too large",
        retryable: false,
      });
      return;
    }
    next();
  });

  const requireProofTransport = (
    req: Request,
    res: Response,
    next: () => void,
  ): void => {
    if (!requestUsesHttps(req) && !isLoopback(req.socket.remoteAddress)) {
      res.status(426).json({
        ok: false,
        code: "forbidden",
        error: "HTTPS is required for remote SSH key provisioning",
        retryable: false,
      });
      return;
    }
    next();
  };

  router.post("/pairing/upsert", requireProofTransport, (req, res) => {
    finish(res, () => options.provisioner.upsertForPairing(pairingRequest(body(req))));
  });
  router.post("/pairing/remove", requireProofTransport, (req, res) => {
    finish(res, () => options.provisioner.removeForPairing(pairingRequest(body(req))));
  });
  router.post("/device/upsert", requireProofTransport, (req, res) => {
    finish(res, () => options.provisioner.upsertForDevice(deviceRequest(body(req), "upsert")));
  });
  router.post("/device/remove", requireProofTransport, (req, res) => {
    finish(res, () => options.provisioner.removeForDevice(deviceRequest(body(req), "remove")));
  });
  router.post("/device/cleanup", requireProofTransport, (req, res) => {
    finish(res, () => options.provisioner.cleanupForDevice(deviceRequest(body(req), "remove")));
  });

  router.get("/", options.requireOwner, (req, res) => {
    const userId = (req as AuthenticatedRequest).user!.id;
    finish(res, () => options.provisioner.listForOwner(userId));
  });
  router.post("/owner/upsert", options.requireOwner, options.csrfProtection, (req, res) => {
    finish(res, () => options.provisioner.upsertForOwner(ownerRequest(body(req), req)));
  });
  router.post("/owner/remove", options.requireOwner, options.csrfProtection, (req, res) => {
    finish(res, () => options.provisioner.removeForOwner(ownerRequest(body(req), req)));
  });
  router.delete("/:routeHandle", options.requireOwner, options.csrfProtection, (req, res) => {
    const value = body(req);
    finish(res, () =>
      options.provisioner.removeRouteForOwner({
        actorUserId: (req as AuthenticatedRequest).user!.id,
        routeHandle: String(req.params.routeHandle),
        operationId: typeof value.operationId === "string" ? value.operationId : undefined,
      }),
    );
  });
  return router;
}
