import express, { type Request, type Response } from "express";

import { requireUser, type AuthenticatedRequest } from "../auth.js";
import type { ProviderId } from "../contracts.js";
import { getHost } from "../db.js";
import { disabledHostPayload, isHostDisabled } from "../hostDisabled.js";
import { collectHostSlashCommands } from "../slashCommands.js";

export const slashCommandsRouter = express.Router();

const VALID_PROVIDERS = new Set<ProviderId>(["codex", "agy", "claude-code"]);

slashCommandsRouter.get("/:id/slash-commands", requireUser, async (req: Request, res: Response) => {
  const user = (req as AuthenticatedRequest).user!;
  const host = getHost(user.id, String(req.params.id));
  if (!host) {
    res.status(404).json({ error: "host not found", code: "not_found" });
    return;
  }
  if (isHostDisabled(host.config)) {
    res.status(409).json(disabledHostPayload());
    return;
  }

  const rawProvider = typeof req.query.provider === "string" ? req.query.provider.trim() : "";
  const provider: ProviderId = rawProvider
    ? (rawProvider as ProviderId)
    : "codex";
  if (!VALID_PROVIDERS.has(provider)) {
    res.status(400).json({
      error: "provider must be 'codex', 'agy', or 'claude-code'",
      code: "validation_failed",
    });
    return;
  }

  const sessionId =
    typeof req.query.sessionId === "string" && req.query.sessionId.trim()
      ? req.query.sessionId.trim()
      : null;
  const cwd =
    typeof req.query.cwd === "string" && req.query.cwd.trim() ? req.query.cwd.trim() : null;

  const payload = await collectHostSlashCommands({
    userId: user.id,
    host,
    provider,
    sessionId,
    cwd,
  });
  res.set("Cache-Control", "no-store").json(payload);
});
