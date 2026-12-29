import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { getHost } from "../db.js";
import { connectionFor } from "../hub.js";
import { listSessions } from "../sessions.js";
import {
  cleanupDeviceStorage,
  DeviceStorageError,
  inspectDeviceStorage,
} from "../deviceStorage.js";
import {
  executeStoragePolicy,
  previewStoragePolicy,
  StoragePolicyError,
} from "../storagePolicy.js";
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

async function activeSessionIds(userId: string, host: NonNullable<ReturnType<typeof getHost>>): Promise<string[]> {
  if (host.config.kind !== "local") return [];
  try {
    const result = await listSessions(connectionFor(userId, host), {
      limit: 200,
      requestTimeoutMs: 8_000,
    });
    return result.sessions
      .filter((session) => /running|waiting|inprogress|active/i.test(session.status ?? ""))
      .map((session) => session.id);
  } catch {
    return [];
  }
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

deviceStorageRouter.post("/:id/storage/policy/preview", async (req, res) => {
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
    const body = (req.body ?? {}) as { policy?: unknown };
    const active = await activeSessionIds(userId, host);
    res.json(previewStoragePolicy(host, body.policy, { activeSessionIds: active }));
  } catch (error) {
    if (error instanceof StoragePolicyError) {
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    }
    sendError(res, error);
  }
});

deviceStorageRouter.post("/:id/storage/policy/execute", async (req, res) => {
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
    const body = (req.body ?? {}) as {
      policy?: unknown;
      confirmed?: boolean;
      doubleConfirmed?: boolean;
    };
    const active = await activeSessionIds(userId, host);
    const result = executeStoragePolicy(host, body.policy, {
      confirmed: body.confirmed,
      doubleConfirmed: body.doubleConfirmed,
      activeSessionIds: active,
    });
    const report = await inspectDeviceStorage(host, { refresh: true });
    res.json({ ...result, report });
  } catch (error) {
    if (error instanceof StoragePolicyError) {
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    }
    sendError(res, error);
  }
});
