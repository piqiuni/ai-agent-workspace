import express, { type Request, type Response } from "express";
import { requireUser } from "../auth.js";
import { env } from "../env.js";
import { describeRemoteEntry } from "../remoteEntry.js";

export const remoteEntryRouter = express.Router();

function firstHeader(req: Request, name: string): string | null {
  const value = req.headers[name];
  if (value === undefined) return null;
  return String(value).split(",")[0]?.trim() || null;
}

remoteEntryRouter.get("/", requireUser, (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  res.json(
    describeRemoteEntry({
      host: env.host,
      port: env.port,
      sessionTtlMs: env.sessionTtlMs,
      configuredSecurityMode: env.remoteSecurityMode,
      request: {
        protocol: req.protocol,
        forwardedProto: firstHeader(req, "x-forwarded-proto"),
        forwardedHost: firstHeader(req, "x-forwarded-host"),
        trustedProxies: req.app.get("trust proxy") !== false,
      },
    }),
  );
});
