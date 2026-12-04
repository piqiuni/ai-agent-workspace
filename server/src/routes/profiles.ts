import express, { type Request, type Response } from "express";

import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { csrfProtection } from "../csrf.js";
import {
  bindProfileToHost,
  createProfile,
  deleteProfile,
  getProfile,
  listProfiles,
  unbindProfileFromHost,
  updateProfile,
  type ProfileStoreFailure,
} from "../profileStore.js";

/**
 * ADR 0024 §5: Owner-authenticated ProfileV1 CRUD and Host binding routes.
 * All responses disable HTTP caching (`Cache-Control: no-store`).
 */
export const profilesRouter = express.Router();

function sendFailure(res: Response, failure: ProfileStoreFailure): void {
  res.status(failure.httpStatus).json({
    error: failure.error,
    code: failure.code,
    ...(failure.field ? { field: failure.field } : {}),
    ...(failure.classification ? { classification: failure.classification } : {}),
    ...(failure.conflict ? { conflict: failure.conflict } : {}),
  });
}

profilesRouter.get("/", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  res.setHeader("Cache-Control", "no-store");
  res.json({ profiles: listProfiles(user.id) });
});

profilesRouter.post("/", requireUser, csrfProtection, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  res.setHeader("Cache-Control", "no-store");
  const result = createProfile(user.id, req.body);
  if (!result.ok) {
    sendFailure(res, result);
    return;
  }
  res.status(201).json({ profile: result.profile });
});

profilesRouter.get("/:id", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  res.setHeader("Cache-Control", "no-store");
  const result = getProfile(user.id, String(req.params.id));
  if (!result.ok) {
    sendFailure(res, result);
    return;
  }
  res.json({ profile: result.profile });
});

profilesRouter.put("/:id", requireUser, csrfProtection, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  res.setHeader("Cache-Control", "no-store");
  const result = updateProfile(user.id, String(req.params.id), req.body);
  if (!result.ok) {
    sendFailure(res, result);
    return;
  }
  res.json({
    profile: result.profile,
    unchanged: result.unchanged,
    ...(result.converged ? { converged: true } : {}),
  });
});

profilesRouter.delete("/:id", requireUser, csrfProtection, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  res.setHeader("Cache-Control", "no-store");
  const result = deleteProfile(user.id, String(req.params.id));
  if (!result.ok) {
    sendFailure(res, result);
    return;
  }
  res.json({ deleted: result.deleted, profileId: result.profileId });
});

profilesRouter.post(
  "/:id/bindings",
  requireUser,
  csrfProtection,
  (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    res.setHeader("Cache-Control", "no-store");
    const result = bindProfileToHost(user.id, String(req.params.id), req.body);
    if (!result.ok) {
      sendFailure(res, result);
      return;
    }
    res.status(201).json({ binding: result.binding, profile: result.profile });
  },
);

profilesRouter.delete(
  "/:id/bindings/:hostId",
  requireUser,
  csrfProtection,
  (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    res.setHeader("Cache-Control", "no-store");
    const result = unbindProfileFromHost(
      user.id,
      String(req.params.id),
      String(req.params.hostId),
    );
    if (!result.ok) {
      sendFailure(res, result);
      return;
    }
    res.json({
      unbound: result.unbound,
      profileId: result.profileId,
      hostId: result.hostId,
      profile: result.profile,
    });
  },
);
