import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { getHost, listHosts, type HostRow } from "../db.js";
import {
  providerCapabilityDescriptor,
  providerCapabilityDescriptors,
} from "../providers.js";
import { PROVIDER_IDS, type ProviderId } from "../contracts.js";
import { hostProviderEnabled } from "../hostProviderEnablement.js";

export const providersRouter = express.Router();

function describeHost(host: HostRow, sessionId: string | null = null) {
  return providerCapabilityDescriptors(host, { sessionId }).map((descriptor) => ({
    hostId: host.id,
    ...descriptor,
  }));
}

providersRouter.get("/", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const hostId = typeof req.query.hostId === "string" ? req.query.hostId.trim() : "";
  if (hostId) {
    const host = getHost(user.id, hostId);
    if (!host) {
      res.status(404).json({ error: "host not found", code: "not_found" });
      return;
    }
    const sessionId =
      typeof req.query.sessionId === "string" ? req.query.sessionId.trim() || null : null;
    res.json({
      hostId,
      providers: describeHost(host, sessionId),
    });
    return;
  }
  res.json({
    providers: listHosts(user.id).flatMap((host) => describeHost(host)),
  });
});

providersRouter.get("/:provider", requireUser, (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const provider = String(req.params.provider) as ProviderId;
  if (!PROVIDER_IDS.includes(provider)) {
    res.status(404).json({ error: "provider not found", code: "not_found" });
    return;
  }
  const hostId = typeof req.query.hostId === "string" ? req.query.hostId.trim() : "";
  const sessionId =
    typeof req.query.sessionId === "string" ? req.query.sessionId.trim() || null : null;
  if (!hostId) {
    res.status(400).json({ error: "hostId is required", code: "validation_failed" });
    return;
  }
  const host = getHost(user.id, hostId);
  if (!host) {
    res.status(404).json({ error: "host not found", code: "not_found" });
    return;
  }
  if (host.config.enabled !== false && !hostProviderEnabled(host.config, provider)) {
    res.status(409).json({
      error: `${provider} is disabled for this Host`,
      code: "provider_disabled",
      kind: "provider-disabled",
    });
    return;
  }
  res.json({
    hostId,
    ...providerCapabilityDescriptor(host, provider, { sessionId }),
  });
});
