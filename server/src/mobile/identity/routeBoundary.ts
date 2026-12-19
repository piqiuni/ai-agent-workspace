import { Router, type Request, type RequestHandler, type Response } from "express";

import type {
  CreatePairingIntentInput,
  MobileIdentityService,
} from "./service.js";
import type {
  GatewayPublicBundle,
  MobileGrant,
  MobileIdentityResult,
  MobileRoute,
} from "./types.js";

export interface MobileIdentityRouteOptions {
  service: MobileIdentityService;
  requireOwner: RequestHandler;
  csrfProtection: RequestHandler;
  enabled?: () => boolean;
}

type OwnerRequest = Request & { user?: { id?: string } };

function bodyRecord(request: Request): Record<string, unknown> {
  return typeof request.body === "object" && request.body !== null && !Array.isArray(request.body)
    ? request.body as Record<string, unknown>
    : {};
}

function ownerId(request: Request): string | null {
  const id = (request as OwnerRequest).user?.id;
  return typeof id === "string" && id.trim() ? id : null;
}

function send<T>(response: Response, result: MobileIdentityResult<T>, status = 200): void {
  if (result.ok) {
    response.status(status).json(result.value);
    return;
  }
  response.status(result.error.httpStatus).json({
    error: result.error.message,
    code: result.error.code,
    retryable: result.error.retryable,
  });
}

/**
 * Not mounted by this Issue. Future integration must provide the existing
 * owner-authentication and CSRF middleware instead of inventing a second auth
 * path. Device redeem is intentionally public and device-signed.
 */
export function createMobileIdentityRouter(options: MobileIdentityRouteOptions): Router {
  const router = Router();
  const enabled = options.enabled ?? (() => process.env.SOVREL_MOBILE_IDENTITY === "1");
  const owner = [options.requireOwner, options.csrfProtection];

  router.use((_request, response, next) => {
    if (!enabled()) {
      response.status(404).json({ error: "not found", code: "not_found" });
      return;
    }
    next();
  });

  router.post("/pairing-intents", ...owner, (request, response) => {
    const userId = ownerId(request);
    const body = bodyRecord(request);
    if (!userId) {
      response.status(401).json({ error: "authentication required", code: "unauthenticated" });
      return;
    }
    const input: CreatePairingIntentInput = {
      userId,
      gatewayDisplayName: body.gatewayDisplayName as string,
      gatewayPublicBundle: body.gatewayPublicBundle as GatewayPublicBundle,
      routes: (Array.isArray(body.routes) ? body.routes : []) as MobileRoute[],
      requestedGrants: (Array.isArray(body.requestedGrants)
        ? body.requestedGrants
        : []) as MobileGrant[],
      pairingCode: typeof body.pairingCode === "string" ? body.pairingCode : undefined,
      ttlMs: typeof body.ttlMs === "number" ? body.ttlMs : undefined,
      operationId: typeof body.operationId === "string" ? body.operationId : undefined,
    };
    send(response, options.service.createPairingIntent(input), 201);
  });

  router.post("/pairing-requests/redeem", (request, response) => {
    const body = bodyRecord(request);
    send(response, options.service.redeemPairingRequest({
      bootstrap: body.bootstrap,
      devicePublicBundle: body.devicePublicBundle,
      platform: body.platform as "ios" | "android" | undefined,
      displayLabel: typeof body.displayLabel === "string" ? body.displayLabel : undefined,
      requestedGrants: body.requestedGrants,
      nonce: body.nonce,
      issuedAt: body.issuedAt,
      signature: body.signature,
    }), 201);
  });

  router.get("/pairing-requests", ...owner, (request, response) => {
    const userId = ownerId(request);
    if (!userId) {
      response.status(401).json({ error: "authentication required", code: "unauthenticated" });
      return;
    }
    send(response, options.service.listPendingPairingRequests(userId));
  });

  router.post("/pairing-requests/:id/approve", ...owner, (request, response) => {
    const userId = ownerId(request);
    const body = bodyRecord(request);
    if (!userId) {
      response.status(401).json({ error: "authentication required", code: "unauthenticated" });
      return;
    }
    send(response, options.service.approvePairingRequest({
      requestId: request.params.id ?? "",
      actorUserId: userId,
      approvedGrants: body.approvedGrants,
      operationId: typeof body.operationId === "string" ? body.operationId : undefined,
    }));
  });

  router.post("/pairing-requests/:id/deny", ...owner, (request, response) => {
    const userId = ownerId(request);
    const body = bodyRecord(request);
    if (!userId) {
      response.status(401).json({ error: "authentication required", code: "unauthenticated" });
      return;
    }
    send(response, options.service.denyPairingRequest({
      requestId: request.params.id ?? "",
      actorUserId: userId,
      operationId: typeof body.operationId === "string" ? body.operationId : undefined,
    }));
  });

  router.get("/devices", ...owner, (request, response) => {
    const userId = ownerId(request);
    if (!userId) {
      response.status(401).json({ error: "authentication required", code: "unauthenticated" });
      return;
    }
    send(response, options.service.listDevices(userId));
  });

  router.post("/devices/:id/revoke", ...owner, (request, response) => {
    const userId = ownerId(request);
    const body = bodyRecord(request);
    if (!userId) {
      response.status(401).json({ error: "authentication required", code: "unauthenticated" });
      return;
    }
    send(response, options.service.revokeDevice({
      deviceId: request.params.id ?? "",
      actorUserId: userId,
      operationId: typeof body.operationId === "string" ? body.operationId : undefined,
    }));
  });

  router.get("/audit", ...owner, (request, response) => {
    const userId = ownerId(request);
    if (!userId) {
      response.status(401).json({ error: "authentication required", code: "unauthenticated" });
      return;
    }
    const limit = Number(request.query.limit ?? 100);
    send(response, options.service.listAudit(userId, Number.isFinite(limit) ? limit : 100));
  });

  return router;
}
