import express, { type NextFunction, type Request, type Response } from "express";
import type { AuthenticatedRequest } from "../auth.js";
import type { ClaudeAccountsOptions } from "../accounts/claudeAccounts.js";
import {
  applyCliWriteback,
  listCliWritebackBackups,
  previewCliWriteback,
  rollbackCliWriteback,
  type CliWritebackOptions,
} from "../accounts/cliWriteback.js";
import type { CodexAccountsOptions } from "../accounts/codexAccounts.js";
import {
  bindNewApiToken,
  fetchNewApiOverview,
  fetchNewApiPricing,
  listNewApiTokens,
} from "../accounts/newApiAdapter.js";
import {
  resolveRelayStationCredential,
  setRelayStationManagementCredential,
  type RelayStationsOptions,
  type RelayTargetId,
} from "../accounts/relayStations.js";
import { ProviderAccountError } from "../accounts/types.js";
import { isDirectLoopbackRequest } from "./modelGateway.js";

export interface ProviderAccountsRelayOpsDeps {
  relayOptions?: RelayStationsOptions;
  codexOptions?: CodexAccountsOptions;
  claudeOptions?: ClaudeAccountsOptions;
  cliWritebackOptions?: CliWritebackOptions;
}

function requireDirectLoopback(req: Request, res: Response, next: NextFunction): void {
  if (!isDirectLoopbackRequest(req)) {
    res.status(403).json({
      error: "Local CLI config writeback and rollback require a direct loopback request",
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
    error: (error as Error).message || "relay operation failed",
    code: "internal_error",
  });
}

function scopedRelayOpts(req: Request, deps: ProviderAccountsRelayOpsDeps): RelayStationsOptions {
  return {
    ...deps.relayOptions,
    codexOptions: deps.codexOptions,
    claudeOptions: deps.claudeOptions,
    ownerUserId: (req as AuthenticatedRequest).user!.id,
  };
}

function scopedWritebackOpts(req: Request, deps: ProviderAccountsRelayOpsDeps): CliWritebackOptions {
  return {
    ...deps.relayOptions,
    ...deps.cliWritebackOptions,
    codexOptions: deps.codexOptions ?? deps.cliWritebackOptions?.codexOptions,
    claudeOptions: deps.claudeOptions ?? deps.cliWritebackOptions?.claudeOptions,
    ownerUserId: (req as AuthenticatedRequest).user!.id,
  };
}

function assertStationLoopbackIfPrivate(
  req: Request,
  res: Response,
  stationId: string,
  opts: RelayStationsOptions,
): boolean {
  const { networkClass } = resolveRelayStationCredential(stationId, opts);
  if ((networkClass === "loopback" || networkClass === "owner-private") && !isDirectLoopbackRequest(req)) {
    res.status(403).json({
      error: "Loopback and owner-private relay stations require a direct loopback request",
      code: "loopback_required",
    });
    return false;
  }
  return true;
}

export function createProviderAccountsRelayOpsRouter(
  deps: ProviderAccountsRelayOpsDeps = {},
): express.Router {
  const router = express.Router();

  // Static CLI writeback backup/rollback routes (always direct-loopback gated).
  router.get("/relays/cli-writeback/backups", requireDirectLoopback, (req: Request, res: Response) => {
    try {
      res.json(listCliWritebackBackups(scopedWritebackOpts(req, deps)));
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/relays/cli-writeback/rollback", requireDirectLoopback, (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      res.json(
        rollbackCliWriteback(
          {
            backupId: typeof body.backupId === "string" ? body.backupId : "",
            confirmed: body.confirmed === true,
          },
          scopedWritebackOpts(req, deps),
        ),
      );
    } catch (error) {
      sendError(res, error);
    }
  });

  // Dual-credential separation: management token stored separately from runtime API key.
  router.put("/relays/:id/management-credential", (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const stationId = String(req.params.id);
    const opts = scopedRelayOpts(req, deps);
    try {
      if (!assertStationLoopbackIfPrivate(req, res, stationId, opts)) return;
      res.json(
        setRelayStationManagementCredential(
          stationId,
          {
            managementUserId:
              body.managementUserId === null || typeof body.managementUserId === "string"
                ? body.managementUserId
                : undefined,
            managementToken:
              body.managementToken === null || typeof body.managementToken === "string"
                ? body.managementToken
                : undefined,
            clear: body.clear === true,
          },
          opts,
        ),
      );
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/relays/:id/newapi/overview", async (req: Request, res: Response) => {
    const stationId = String(req.params.id);
    const opts = scopedRelayOpts(req, deps);
    try {
      if (!assertStationLoopbackIfPrivate(req, res, stationId, opts)) return;
      res.json(await fetchNewApiOverview(stationId, opts));
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/relays/:id/newapi/pricing", async (req: Request, res: Response) => {
    const stationId = String(req.params.id);
    const opts = scopedRelayOpts(req, deps);
    try {
      if (!assertStationLoopbackIfPrivate(req, res, stationId, opts)) return;
      res.json(await fetchNewApiPricing(stationId, opts));
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/relays/:id/newapi/tokens", async (req: Request, res: Response) => {
    const stationId = String(req.params.id);
    const opts = scopedRelayOpts(req, deps);
    const pageRaw = req.query.p !== undefined ? Number(req.query.p) : undefined;
    const sizeRaw = req.query.size !== undefined ? Number(req.query.size) : undefined;
    try {
      if (!assertStationLoopbackIfPrivate(req, res, stationId, opts)) return;
      res.json(await listNewApiTokens(stationId, { ...opts, page: pageRaw, size: sizeRaw }));
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/relays/:id/newapi/tokens/:tokenId/bind", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const stationId = String(req.params.id);
    const tokenId = String(req.params.tokenId);
    const opts = scopedRelayOpts(req, deps);
    try {
      if (!assertStationLoopbackIfPrivate(req, res, stationId, opts)) return;
      const result = await bindNewApiToken(stationId, tokenId, {
        ...opts,
        mode: body.mode === "create_sibling" ? "create_sibling" : "update",
        name: typeof body.name === "string" ? body.name : undefined,
        targets: Array.isArray(body.targets) ? (body.targets as RelayTargetId[]) : undefined,
      });
      res.status(result.status).json({
        mode: result.mode,
        station: result.station,
        stations: result.stations,
        agyRelay: result.agyRelay,
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  // Safe local CLI config writeback preview & CAS apply (always direct-loopback gated).
  router.post("/relays/:id/cli-writeback/preview", requireDirectLoopback, (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const stationId = String(req.params.id);
    try {
      res.json(
        previewCliWriteback(
          stationId,
          Array.isArray(body.targets) ? (body.targets as RelayTargetId[]) : [],
          scopedWritebackOpts(req, deps),
        ),
      );
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/relays/:id/cli-writeback/apply", requireDirectLoopback, (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const stationId = String(req.params.id);
    try {
      res.json(
        applyCliWriteback(
          stationId,
          {
            targets: Array.isArray(body.targets) ? (body.targets as RelayTargetId[]) : [],
            expectedDigests:
              body.expectedDigests && typeof body.expectedDigests === "object" && !Array.isArray(body.expectedDigests)
                ? (body.expectedDigests as Record<string, string>)
                : undefined,
            confirmed: body.confirmed === true,
          },
          scopedWritebackOpts(req, deps),
        ),
      );
    } catch (error) {
      sendError(res, error);
    }
  });

  return router;
}
