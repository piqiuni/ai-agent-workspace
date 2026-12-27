import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { getHost } from "../db.js";
import { disabledHostPayload, isHostDisabled } from "../hostDisabled.js";
import {
  importLocalPaseoForHost,
  importPaseoSnapshotForHost,
} from "../sessions/paseoImport.js";
import { fetchRemotePaseoSnapshot } from "../sessions/remotePaseoSessions.js";
import { invalidateSessionListCache } from "./sessions.js";
import { withTaskWorkspaceFence } from "../taskWorkspaceWorktrees.js";

export const paseoImportRouter = express.Router();

/**
 * Zero-destructive migration helper: reads `~/.paseo/agents/*\/*.json` on a
 * local Host (strictly read-only), registers missing workspaces in Sovrel,
 * and associates Paseo custom titles with their canonical native sessions.
 */
paseoImportRouter.post("/:id/import-paseo", requireUser, async (req: Request, res: Response) => {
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
  if (host.config.kind !== "local" && host.config.kind !== "ssh") {
    res.status(409).json({
      error: "Paseo import is only supported for local and ssh hosts",
      code: "conflict",
    });
    return;
  }

  try {
    if (host.config.kind === "ssh") {
      const snapshot = await fetchRemotePaseoSnapshot(host.config, { fresh: true });
      await withTaskWorkspaceFence(() => {
        const result = importPaseoSnapshotForHost(user.id, host, snapshot, {
          verifyExistsOnDisk: false,
        });
        invalidateSessionListCache(user.id, host.id);
        res.json(result);
      });
      return;
    }
    await withTaskWorkspaceFence(() => {
      const result = importLocalPaseoForHost(user.id, host);
      invalidateSessionListCache(user.id, host.id);
      res.json(result);
    });
  } catch (error) {
    res.status(500).json({
      error: (error as Error).message || "Failed to import Paseo data",
      code: "internal_error",
    });
  }
});
