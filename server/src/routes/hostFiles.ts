import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { getHost } from "../db.js";
import { disabledHostPayload, isHostDisabled } from "../hostDisabled.js";
import { HostFilesError, listHostDirectoryEntries } from "../hostFiles.js";
import { noteHostReachable } from "../workspaceAutoVerify.js";

export const hostFilesRouter = express.Router();

hostFilesRouter.get("/:id/files", requireUser, async (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const host = getHost(user.id, String(req.params.id));
  if (!host) {
    res.status(404).json({ error: "host not found", code: "not_found" });
    return;
  }
  if (isHostDisabled(host.config)) {
    res.status(409).json(disabledHostPayload());
    return;
  }
  const requestedPath = typeof req.query.path === "string" ? req.query.path : undefined;
  const query = typeof req.query.q === "string" ? req.query.q : undefined;
  const rawLimit = Number(req.query.limit ?? 200);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 200;

  try {
    const listing = await listHostDirectoryEntries(host.config, requestedPath, { query, limit });
    if (host.config.kind === "ssh") {
      noteHostReachable(user.id, host.id);
    }
    res.json(listing);
  } catch (error) {
    if (error instanceof HostFilesError) {
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    }
    res.status(502).json({ error: (error as Error).message || "failed to list files", code: "upstream_failed" });
  }
});
