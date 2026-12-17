import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import type { ProviderId } from "../contracts.js";
import {
  createScheduledTask,
  deleteScheduledTask,
  getHost,
  getScheduledTask,
  listHosts,
  listScheduledTaskRuns,
  listScheduledTasks,
  updateScheduledTask,
} from "../db.js";
import { previewCodexAutomations, importCodexAutomations } from "../schedules/codexAutomationsImport.js";
import {
  computeNextRunAt,
  ScheduleExpressionError,
  validateScheduleSpec,
  type ScheduleKind,
} from "../schedules/cron.js";
import { triggerScheduleNow } from "../schedules/engine.js";

export const schedulesRouter = express.Router();
schedulesRouter.use(requireUser);

const VALID_PROVIDERS = new Set<ProviderId>(["codex", "agy", "claude-code"]);
const VALID_KINDS = new Set<ScheduleKind>(["cron", "rrule", "interval"]);

function userIdOf(req: Request): string {
  return (req as AuthenticatedRequest).user!.id;
}

function sendError(res: Response, error: unknown): void {
  if (error instanceof ScheduleExpressionError) {
    res.status(400).json({ error: error.message, code: "invalid_schedule" });
    return;
  }
  const errObj = error as { status?: number; code?: string; message?: string } | null;
  const status = typeof errObj?.status === "number" ? errObj.status : 500;
  const code = typeof errObj?.code === "string" ? errObj.code : "schedule_error";
  res.status(status).json({ error: errObj?.message || "Schedule operation failed", code });
}

function resolveImportHost(userId: string, rawHostId?: unknown) {
  const hostId = typeof rawHostId === "string" ? rawHostId.trim() : "";
  if (hostId) {
    const host = getHost(userId, hostId);
    if (!host) return { error: "Host not found", host: null };
    return { error: null, host };
  }
  const allHosts = listHosts(userId);
  const local = allHosts.find((h) => h.config.kind === "local") ?? allHosts[0] ?? null;
  if (!local) return { error: "No hosts configured", host: null };
  return { error: null, host: local };
}

schedulesRouter.get("/", (req, res) => {
  const schedules = listScheduledTasks(userIdOf(req));
  res.json({ schedules, total: schedules.length });
});

schedulesRouter.post("/", (req, res) => {
  try {
    const userId = userIdOf(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const hostId = typeof body.hostId === "string" ? body.hostId.trim() : "";
    const provider = typeof body.provider === "string" ? body.provider.trim() : "";
    const cwd = typeof body.cwd === "string" ? body.cwd.trim() : "";
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    const scheduleKind = typeof body.scheduleKind === "string" ? body.scheduleKind.trim() : "cron";
    const scheduleExpr = typeof body.scheduleExpr === "string" ? body.scheduleExpr.trim() : "";
    const timezone = typeof body.timezone === "string" ? body.timezone.trim() : "local";
    const enabled = body.enabled !== false;

    if (!name) {
      res.status(400).json({ error: "Schedule name is required", code: "validation_failed" });
      return;
    }
    if (!hostId || !getHost(userId, hostId)) {
      res.status(404).json({ error: "Target Host not found", code: "not_found" });
      return;
    }
    if (!VALID_PROVIDERS.has(provider as ProviderId)) {
      res.status(400).json({ error: "Invalid agent provider", code: "validation_failed" });
      return;
    }
    if (!prompt) {
      res.status(400).json({ error: "Prompt is required", code: "validation_failed" });
      return;
    }
    if (!VALID_KINDS.has(scheduleKind as ScheduleKind)) {
      res.status(400).json({ error: "Invalid schedule kind", code: "validation_failed" });
      return;
    }

    const validSpec = validateScheduleSpec(scheduleKind as ScheduleKind, scheduleExpr, timezone);
    const nextRunAt = enabled
      ? computeNextRunAt(scheduleKind as ScheduleKind, validSpec.expr, Date.now(), validSpec.timezone)
      : null;

    const schedule = createScheduledTask({
      userId,
      name,
      hostId,
      provider: provider as ProviderId,
      cwd,
      prompt,
      model: typeof body.model === "string" && body.model.trim() ? body.model.trim() : null,
      effort: typeof body.effort === "string" && body.effort.trim() ? body.effort.trim() : null,
      permission:
        typeof body.permission === "string" && body.permission.trim()
          ? body.permission.trim()
          : null,
      scheduleKind: scheduleKind as ScheduleKind,
      scheduleExpr: validSpec.expr,
      timezone: validSpec.timezone,
      enabled,
      source: "sovrel",
      nextRunAt,
    });
    res.status(201).json({ schedule });
  } catch (error) {
    sendError(res, error);
  }
});

schedulesRouter.get("/codex-automations", async (req, res) => {
  try {
    const userId = userIdOf(req);
    const resolved = resolveImportHost(userId, req.query.hostId);
    if (!resolved.host) {
      res.status(404).json({ error: resolved.error, code: "not_found" });
      return;
    }
    res.json(await previewCodexAutomations(userId, resolved.host));
  } catch (error) {
    sendError(res, error);
  }
});

schedulesRouter.post("/codex-automations/import", async (req, res) => {
  try {
    const userId = userIdOf(req);
    const body = (req.body ?? {}) as { hostId?: string; ids?: string[]; enabled?: boolean; previewVersion?: string };
    if (typeof body.hostId !== "string" || !body.hostId.trim() || !Array.isArray(body.ids) ||
        typeof body.previewVersion !== "string" || (body.enabled !== undefined && typeof body.enabled !== "boolean")) {
      res.status(400).json({ error: "Host, automation ids and preview version are required", code: "validation_failed" });
      return;
    }
    const resolved = resolveImportHost(userId, body.hostId);
    if (!resolved.host) {
      res.status(404).json({ error: resolved.error, code: "not_found" });
      return;
    }
    const result = await importCodexAutomations(userId, resolved.host, {
      ids: body.ids,
      previewVersion: body.previewVersion,
      enabledOverride: body.enabled,
    });
    res.json({ hostId: resolved.host.id, ...result });
  } catch (error) {
    sendError(res, error);
  }
});

schedulesRouter.patch("/:id", (req, res) => {
  try {
    const userId = userIdOf(req);
    const id = String(req.params.id ?? "").trim();
    const existing = getScheduledTask(userId, id);
    if (!existing) {
      res.status(404).json({ error: "Scheduled task not found", code: "not_found" });
      return;
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const hostId =
      typeof body.hostId === "string" && body.hostId.trim() ? body.hostId.trim() : existing.hostId;
    if (!getHost(userId, hostId)) {
      res.status(404).json({ error: "Target Host not found", code: "not_found" });
      return;
    }

    const provider =
      typeof body.provider === "string" && VALID_PROVIDERS.has(body.provider as ProviderId)
        ? (body.provider as ProviderId)
        : existing.provider;
    const scheduleKind =
      typeof body.scheduleKind === "string" && VALID_KINDS.has(body.scheduleKind as ScheduleKind)
        ? (body.scheduleKind as ScheduleKind)
        : existing.scheduleKind;
    const scheduleExpr =
      typeof body.scheduleExpr === "string" ? body.scheduleExpr.trim() : existing.scheduleExpr;
    const timezone = typeof body.timezone === "string" ? body.timezone.trim() : existing.timezone;
    const enabled = typeof body.enabled === "boolean" ? body.enabled : existing.enabled;

    const validSpec = validateScheduleSpec(scheduleKind, scheduleExpr, timezone);
    const scheduleChanged =
      scheduleKind !== existing.scheduleKind ||
      validSpec.expr !== existing.scheduleExpr ||
      validSpec.timezone !== existing.timezone ||
      enabled !== existing.enabled;
    const nextRunAt = enabled
      ? scheduleChanged || existing.nextRunAt === null
        ? computeNextRunAt(scheduleKind, validSpec.expr, Date.now(), validSpec.timezone)
        : existing.nextRunAt
      : null;

    const schedule = updateScheduledTask(userId, id, {
      name: typeof body.name === "string" && body.name.trim() ? body.name.trim() : existing.name,
      hostId,
      provider,
      cwd: typeof body.cwd === "string" ? body.cwd.trim() : existing.cwd,
      prompt: typeof body.prompt === "string" && body.prompt.trim() ? body.prompt.trim() : existing.prompt,
      model: body.model === null ? null : typeof body.model === "string" ? body.model.trim() || null : existing.model,
      effort: body.effort === null ? null : typeof body.effort === "string" ? body.effort.trim() || null : existing.effort,
      permission:
        body.permission === null
          ? null
          : typeof body.permission === "string"
            ? body.permission.trim() || null
            : existing.permission,
      scheduleKind,
      scheduleExpr: validSpec.expr,
      timezone: validSpec.timezone,
      enabled,
      nextRunAt,
    });
    res.json({ schedule });
  } catch (error) {
    sendError(res, error);
  }
});

schedulesRouter.delete("/:id", (req, res) => {
  const deleted = deleteScheduledTask(userIdOf(req), String(req.params.id ?? "").trim());
  if (!deleted) {
    res.status(404).json({ error: "Scheduled task not found", code: "not_found" });
    return;
  }
  res.json({ ok: true });
});

schedulesRouter.post("/:id/run", async (req, res) => {
  try {
    const result = await triggerScheduleNow(
      userIdOf(req),
      String(req.params.id ?? "").trim(),
      "manual",
    );
    res.json(result);
  } catch (error) {
    sendError(res, error);
  }
});

schedulesRouter.get("/:id/runs", (req, res) => {
  const userId = userIdOf(req);
  const id = String(req.params.id ?? "").trim();
  const task = getScheduledTask(userId, id);
  if (!task) {
    res.status(404).json({ error: "Scheduled task not found", code: "not_found" });
    return;
  }
  const limit = Number(req.query.limit ?? 50);
  const runs = listScheduledTaskRuns(userId, id, Number.isFinite(limit) ? limit : 50);
  res.json({ runs });
});
