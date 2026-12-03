import express, { type Request, type Response } from "express";

import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { csrfProtection } from "../csrf.js";
import {
  approvePairingRequest,
  denyPairingRequest,
  listDevices,
  listPendingPairingRequests,
  revokeDevice,
  type RegistryFailure,
} from "../deviceRegistry.js";

/**
 * Owner-only D1 surfaces. Session is established by `requireUser`; mutating
 * requests also pass the server's CSRF boundary. Device clients never send a
 * session cookie here, and no handler creates one.
 */
export const devicesRouter = express.Router();

function fail(res: Response, result: RegistryFailure<400 | 403 | 404 | 409>): void {
  res.status(result.httpStatus).json({ error: result.error, code: result.code });
}

devicesRouter.get("/device-pairing/requests", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  res.setHeader("Cache-Control", "no-store");
  res.json({ requests: listPendingPairingRequests(user.id) });
});

devicesRouter.post("/device-pairing/requests/:id/approve", requireUser, csrfProtection, (req, res) => {
  const user = (req as AuthenticatedRequest).user!;
  res.setHeader("Cache-Control", "no-store");
  const result = approvePairingRequest({
    requestId: String(req.params.id),
    actorUserId: user.id,
    approvedScope: req.body?.approvedScope,
  });
  if (!result.ok) return fail(res, result);
  res.json(result);
});

devicesRouter.post("/device-pairing/requests/:id/deny", requireUser, csrfProtection, (req, res) => {
  const user = (req as AuthenticatedRequest).user!;
  res.setHeader("Cache-Control", "no-store");
  const result = denyPairingRequest({
    requestId: String(req.params.id),
    actorUserId: user.id,
  });
  if (!result.ok) return fail(res, result);
  res.json(result);
});

devicesRouter.get("/devices", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  res.setHeader("Cache-Control", "no-store");
  res.json(listDevices(user.id));
});

devicesRouter.post("/devices/:id/revoke", requireUser, csrfProtection, (req, res) => {
  const user = (req as AuthenticatedRequest).user!;
  res.setHeader("Cache-Control", "no-store");
  const result = revokeDevice({
    deviceId: String(req.params.id),
    actorUserId: user.id,
  });
  if (!result.ok) return fail(res, result);
  res.json(result);
});
