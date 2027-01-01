import express, { type Request, type Response } from "express";

import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { sessionProjectionResponse } from "./registry.js";
import { hostOr404 } from "../routes/sessions/shared.js";

export const sessionProjectionRouter = express.Router();

sessionProjectionRouter.get(
  "/:id/sessions/:sid/projection",
  requireUser,
  (req: Request, res: Response) => {
    const context = hostOr404(req, res);
    if (!context?.host) return;
    const cursor = Number(String(req.query.cursor ?? "0"));
    if (!Number.isSafeInteger(cursor) || cursor < 0) {
      res.status(400).json({ error: "cursor is invalid", code: "validation_failed" });
      return;
    }
    const projection = sessionProjectionResponse(
      (req as AuthenticatedRequest).user!.id,
      context.host.id,
      String(req.params.sid),
      cursor,
    );
    if (!projection) {
      res.status(404).json({ error: "session projection is unavailable", code: "not_found" });
      return;
    }
    res.set("Cache-Control", "no-store").json({
      channel: "session-projection",
      ...projection,
    });
  },
);
