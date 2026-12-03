import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { parseConversationIdentityKey } from "../contracts.js";
import { getHost, listHosts } from "../db.js";
import { buildSessionRelations } from "../sessionRelations.js";
import { availabilityForHost } from "./tasks.js";

export const sessionRelationsRouter = express.Router();

function userIdOf(req: Request): string {
  return (req as AuthenticatedRequest).user!.id;
}

/**
 * Read-only, current-user relation neighborhood. This route never opens a Host
 * connection, probes a Provider, or mutates archive/runtime/Worktree state.
 */
sessionRelationsRouter.get("/relations", requireUser, (req: Request, res: Response) => {
  const userId = userIdOf(req);
  const identityKey = typeof req.query.identityKey === "string"
    ? req.query.identityKey.trim()
    : "";
  if (!identityKey || identityKey.length > 2_048) {
    res.status(400).json({ error: "identityKey is invalid", code: "validation_failed" });
    return;
  }
  const identity = parseConversationIdentityKey(identityKey);
  if (!identity) {
    res.status(400).json({ error: "identityKey is invalid", code: "validation_failed" });
    return;
  }
  if (!getHost(userId, identity.hostId)) {
    res.status(404).json({ error: "conversation host not found", code: "not_found" });
    return;
  }
  const hosts = listHosts(userId);
  const now = Date.now();
  const availability = new Map(
    hosts.map((host) => [host.id, availabilityForHost(userId, host, now)]),
  );
  res.json(
    buildSessionRelations({
      userId,
      identityKey,
      hosts: new Map(hosts.map((host) => [host.id, host])),
      availability,
      now,
    }),
  );
});
