import type { NextFunction, Request, Response } from "express";
import { env } from "./env.js";
import { effectiveRemoteSecurityMode, REMOTE_CSP_POLICY } from "./remoteSecurity.js";

export function securityHeaders(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  if (effectiveRemoteSecurityMode(env.host, env.remoteSecurityMode) === "remote-secure") {
    res.setHeader("Content-Security-Policy", REMOTE_CSP_POLICY);
  }
  next();
}
