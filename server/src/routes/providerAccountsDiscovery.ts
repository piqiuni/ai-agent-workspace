import express, { type NextFunction, type Request, type Response } from "express";
import type { AuthenticatedRequest } from "../auth.js";
import {
  discoverLocalCliCandidates,
  importLocalCliCandidate,
  resyncRelayStationFromCli,
  type LocalCliDiscoveryOptions,
} from "../accounts/localCliDiscovery.js";
import type { RelayStationsOptions } from "../accounts/relayStations.js";
import { ProviderAccountError } from "../accounts/types.js";
import { isDirectLoopbackRequest } from "./modelGateway.js";

export interface ProviderAccountsDiscoveryDeps {
  relayOptions?: RelayStationsOptions;
  discoveryOptions?: LocalCliDiscoveryOptions;
}

function requireDirectLoopback(req: Request, res: Response, next: NextFunction): void {
  if (!isDirectLoopbackRequest(req)) {
    res.status(403).json({
      error: "Local CLI discovery and import require a direct loopback request",
      code: "loopback_required",
    });
    return;
  }
  next();
}

function sendError(res: Response, error: unknown): void {
  if (error instanceof ProviderAccountError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  res.status(500).json({
    error: (error as Error).message || "local CLI discovery failed",
    code: "internal_error",
  });
}

function scopedDiscoveryOpts(
  req: Request,
  deps: ProviderAccountsDiscoveryDeps,
): LocalCliDiscoveryOptions {
  const userId = (req as AuthenticatedRequest).user!.id;
  return {
    ...deps.relayOptions,
    ...deps.discoveryOptions,
    ...(deps.discoveryOptions?.codexHome ? { codexHome: deps.discoveryOptions.codexHome } : {}),
    ...(deps.discoveryOptions?.claudeHome ? { claudeHome: deps.discoveryOptions.claudeHome } : {}),
    ownerUserId: userId,
  };
}

export function createProviderAccountsDiscoveryRouter(
  deps: ProviderAccountsDiscoveryDeps = {},
): express.Router {
  const router = express.Router();

  router.get("/relays/discover-local", requireDirectLoopback, (req: Request, res: Response) => {
    try {
      res.json(discoverLocalCliCandidates(scopedDiscoveryOpts(req, deps)));
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/relays/import-local", requireDirectLoopback, (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const candidateId = typeof body.candidateId === "string" ? body.candidateId : "";
    try {
      const result = importLocalCliCandidate(candidateId, scopedDiscoveryOpts(req, deps));
      res.status(201).json(result);
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/relays/:id/resync-local", requireDirectLoopback, (req: Request, res: Response) => {
    const stationId = String(req.params.id);
    try {
      const result = resyncRelayStationFromCli(stationId, scopedDiscoveryOpts(req, deps));
      res.json(result);
    } catch (error) {
      sendError(res, error);
    }
  });

  return router;
}
