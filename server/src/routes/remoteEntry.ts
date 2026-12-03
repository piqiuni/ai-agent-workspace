import express, { type Request, type Response } from "express";
import { requireUser } from "../auth.js";
import { env } from "../env.js";
import { describeRemoteEntry } from "../remoteEntry.js";

export const remoteEntryRouter = express.Router();

remoteEntryRouter.get("/", requireUser, (_req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  res.json(
    describeRemoteEntry({
      host: env.host,
      port: env.port,
      sessionTtlMs: env.sessionTtlMs,
      configuredSecurityMode: env.remoteSecurityMode,
    }),
  );
});
