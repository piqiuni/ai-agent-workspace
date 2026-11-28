import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { getHost } from "../db.js";
import { pendingRequestsFor, respondToRequest } from "../hub.js";

export const requestsRouter = express.Router();

requestsRouter.get("/:id/requests", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const host = getHost(user.id, String(req.params.id));
  if (!host) {
    res.status(404).json({ error: "host not found" });
    return;
  }
  res.json({ requests: pendingRequestsFor(user.id, host.id) });
});

requestsRouter.post("/:id/requests/:requestId", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const host = getHost(user.id, String(req.params.id));
  if (!host) {
    res.status(404).json({ error: "host not found" });
    return;
  }
  const result = (req.body ?? {}) as Record<string, unknown>;
  const ok = respondToRequest(user.id, host.id, String(req.params.requestId), result);
  if (!ok) {
    res.status(404).json({ error: "request is no longer pending" });
    return;
  }
  res.json({ ok: true });
});

/**
 * Approval decision for a server request raised inside a session. The UI uses
 * the session-scoped path so a decision can never be applied to a request from
 * another thread.
 */
requestsRouter.post(
  "/:id/sessions/:sid/approvals/:requestId",
  requireUser,
  (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    const host = getHost(user.id, String(req.params.id));
    if (!host) {
      res.status(404).json({ error: "host not found" });
      return;
    }
    const decision = String((req.body ?? {}).decision ?? "");
    if (!["approved", "denied", "approve", "deny", "accept", "decline"].includes(decision)) {
      res.status(400).json({ error: "decision must be approved or denied" });
      return;
    }
    const normalized = /^(approve|accept)/.test(decision) ? "approved" : "denied";
    const ok = respondToRequest(
      user.id,
      host.id,
      String(req.params.requestId),
      { decision: normalized },
      String(req.params.sid),
    );
    if (!ok) {
      res.status(404).json({ error: "request is no longer pending" });
      return;
    }
    res.json({ ok: true, decision: normalized });
  },
);
