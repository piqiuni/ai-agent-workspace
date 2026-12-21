import express, { type Request, type RequestHandler, type Response } from "express";

import { type AuthenticatedRequest } from "../auth.js";
import type { MobileGatewayIdentity } from "../mobile/gateway/identity.js";
import type { MobileIdentityService } from "../mobile/identity/service.js";
import type {
  MobileGrant,
  MobileIdentityResult,
  MobileRoute,
} from "../mobile/identity/types.js";

export interface MobileIdentityRouterOptions {
  readonly service: MobileIdentityService;
  readonly requireOwner: RequestHandler;
  readonly csrfProtection: RequestHandler;
  readonly gateway: Pick<
    MobileGatewayIdentity,
    "gatewayId" | "displayName" | "publicBundle" | "keyFingerprint"
  >;
  readonly enabled: () => boolean;
}

function ownerId(req: Request): string {
  return (req as AuthenticatedRequest).user!.id;
}

function recordBody(req: Request): Record<string, unknown> {
  const value = req.body as unknown;
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function finish<T>(res: Response, result: MobileIdentityResult<T>, successStatus = 200): void {
  if (!result.ok) {
    res.status(result.error.httpStatus).json({
      error: result.error.message,
      code: result.error.code,
      retryable: result.error.retryable,
    });
    return;
  }
  res.status(successStatus).json(result);
}

export function createMobileIdentityRouter(
  options: MobileIdentityRouterOptions,
): express.Router {
  const router = express.Router();
  router.use(options.requireOwner);
  router.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  router.get("/gateway", (_req, res) => {
    res.json({
      enabled: options.enabled(),
      gateway: {
        id: options.gateway.gatewayId,
        displayName: options.gateway.displayName,
        keyFingerprint: options.gateway.keyFingerprint,
        publicBundle: options.gateway.publicBundle,
      },
    });
  });

  router.post("/pairing-intents", options.csrfProtection, (req, res) => {
    const body = recordBody(req);
    finish(
      res,
      options.service.createPairingIntent({
        userId: ownerId(req),
        gatewayDisplayName: options.gateway.displayName,
        gatewayPublicBundle: options.gateway.publicBundle,
        routes: body.routes as readonly MobileRoute[],
        requestedGrants: body.requestedGrants as readonly MobileGrant[],
        ttlMs: body.ttlMs as number | undefined,
        operationId: body.operationId as string | undefined,
      }),
      201,
    );
  });

  router.get("/pairing-requests", (req, res) => {
    finish(res, options.service.listPendingPairingRequests(ownerId(req)));
  });

  router.post("/pairing-requests/:id/approve", options.csrfProtection, (req, res) => {
    const body = recordBody(req);
    finish(
      res,
      options.service.approvePairingRequest({
        requestId: String(req.params.id),
        actorUserId: ownerId(req),
        approvedGrants: body.approvedGrants,
        operationId: body.operationId as string | undefined,
      }),
    );
  });

  router.post("/pairing-requests/:id/deny", options.csrfProtection, (req, res) => {
    const body = recordBody(req);
    finish(
      res,
      options.service.denyPairingRequest({
        requestId: String(req.params.id),
        actorUserId: ownerId(req),
        operationId: body.operationId as string | undefined,
      }),
    );
  });

  router.get("/devices", (req, res) => {
    finish(res, options.service.listDevices(ownerId(req)));
  });

  router.post("/devices/:id/revoke", options.csrfProtection, (req, res) => {
    const body = recordBody(req);
    finish(
      res,
      options.service.revokeDevice({
        deviceId: String(req.params.id),
        actorUserId: ownerId(req),
        operationId: body.operationId as string | undefined,
      }),
    );
  });

  return router;
}
