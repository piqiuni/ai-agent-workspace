import express, { type Request, type Response } from "express";
import { requireUser } from "../auth.js";
import {
  readSshConfigHosts,
  SshConfigImportError,
} from "../sshConfigImport.js";

export const sshConfigRouter = express.Router();

/**
 * Read-only inventory of importable SSH aliases on the Gateway machine.
 *
 * The location comes from CODEX_HUB_SSH_CONFIG or the OS default; callers
 * cannot choose an arbitrary path. No key material is read, no Host is
 * created, and no SSH connection is attempted.
 */
sshConfigRouter.get("/hosts", requireUser, (_req: Request, res: Response) => {
  try {
    res.json(readSshConfigHosts());
  } catch (error) {
    if (error instanceof SshConfigImportError) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    res.status(500).json({ error: "SSH config could not be read" });
  }
});
