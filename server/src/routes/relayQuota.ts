import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  deleteRelayQuotaMonitor,
  listRelayQuotas,
  refreshRelayQuota,
  RelayQuotaError,
  updateRelayQuotaMonitor,
} from "../usage/relayQuota.js";

export const relayQuotaRouter = express.Router();

relayQuotaRouter.use(requireUser);
relayQuotaRouter.use((_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

function userId(req: Request): string {
  return (req as AuthenticatedRequest).user!.id;
}

function sendError(res: Response, error: unknown): void {
  if (error instanceof RelayQuotaError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  res.status(500).json({
    error: "Relay quota operation failed",
    code: "internal_error",
  });
}

relayQuotaRouter.get("/", (req, res) => {
  try {
    res.json(listRelayQuotas(userId(req)));
  } catch (error) {
    sendError(res, error);
  }
});

relayQuotaRouter.post("/", (req, res) => {
  try {
    const monitor = updateRelayQuotaMonitor(userId(req), req.body);
    res.status(201).json({ monitor, ...listRelayQuotas(userId(req)) });
  } catch (error) {
    sendError(res, error);
  }
});

relayQuotaRouter.delete("/:id", (req, res) => {
  try {
    deleteRelayQuotaMonitor(userId(req), String(req.params.id ?? ""));
    res.json(listRelayQuotas(userId(req)));
  } catch (error) {
    sendError(res, error);
  }
});

relayQuotaRouter.post("/:id/refresh", async (req, res) => {
  try {
    const snapshot = await refreshRelayQuota(userId(req), String(req.params.id ?? ""));
    res.json({ snapshot, ...listRelayQuotas(userId(req)) });
  } catch (error) {
    sendError(res, error);
  }
});
