import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { getHost } from "../db.js";
import {
  cleanupDeviceStorage,
  DeviceStorageError,
  inspectDeviceStorage,
} from "../deviceStorage.js";
import { disabledHostPayload, isHostDisabled } from "../hostDisabled.js";

export const deviceStorageRouter = express.Router();
deviceStorageRouter.use(requireUser);

function userIdOf(req: Request): string {
  return (req as AuthenticatedRequest).user!.id;
}

function sendError(res: Response, error: unknown): void {
  if (error instanceof DeviceStorageError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  res.status(502).json({
    error: error instanceof Error ? error.message : "Device storage inspection failed",
    code: "storage_error",
  });
}

deviceStorageRouter.get("/:id/storage", async (req, res) => {
  try {
    const userId = userIdOf(req);
    const host = getHost(userId, String(req.params.id ?? ""));
    if (!host) {
      res.status(404).json({ error: "host not found", code: "not_found" });
      return;
    }
    if (isHostDisabled(host.config)) {
      res.status(409).json(disabledHostPayload());
      return;
    }
    const refresh = req.query.refresh === "1" || req.query.refresh === "true";
    const report = await inspectDeviceStorage(host, { refresh });
    res.json(report);
  } catch (error) {
    sendError(res, error);
  }
});

deviceStorageRouter.post("/:id/storage/cleanup", async (req, res) => {
  try {
    const userId = userIdOf(req);
    const host = getHost(userId, String(req.params.id ?? ""));
    if (!host) {
      res.status(404).json({ error: "host not found", code: "not_found" });
      return;
    }
    if (isHostDisabled(host.config)) {
      res.status(409).json(disabledHostPayload());
      return;
    }
    const body = (req.body ?? {}) as { categoryIds?: unknown };
    const categoryIds = Array.isArray(body.categoryIds)
      ? body.categoryIds.map((v) => String(v))
      : [];
    const result = await cleanupDeviceStorage(host, categoryIds);
    res.json(result);
  } catch (error) {
    sendError(res, error);
  }
});
