import crypto from "node:crypto";
import express from "express";
import { PROVIDER_IDS } from "../contracts.js";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  completeIdempotencyOperation, getIdempotencyOperation, insertIdempotencyOperation,
  markIdempotencyOperationUnknown,
} from "../db/idempotency.js";
import { McpSkillsError } from "../mcpSkills/fsFence.js";
import {
  createAdapterForContext, resolveProjectPmContext, sanitizePmErrorMessage, type PmCouplingDeps,
} from "../pm/workspaceCoupling.js";

function text(value: unknown, max: number, required = true): string {
  if (typeof value !== "string" || value.length > max || (required && !value.trim())) {
    throw new McpSkillsError("Invalid collection input", 400, "validation_failed");
  }
  return value.trim();
}
const digest = (value: unknown) => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function createPmChatIntakeRouter(deps: PmCouplingDeps = {}) {
  const router = express.Router({ mergeParams: true });
  router.post("/", requireUser, async (req, res) => {
    const claimed: Array<{ userId: string; id: string }> = [];
    try {
      const userId = (req as AuthenticatedRequest).user!.id;
      const projectId = String(req.params.id ?? "");
      const ctx = resolveProjectPmContext(userId, projectId);
      const adapter = createAdapterForContext(ctx, deps);
      const input = req.body ?? {};
      const operationId = text(input.operationId, 128);
      const mode = text(input.mode, 16);
      if (!["inbox", "new", "append"].includes(mode)) {
        throw new McpSkillsError("Invalid collection mode", 400, "validation_failed");
      }
      const title = text(input.title, 300);
      text(input.snapshot, 32_000);
      const snapshot = input.snapshot as string;
      const source = input.source;
      if (!source || typeof source !== "object" || Array.isArray(source)) {
        throw new McpSkillsError("Missing source reference", 400, "validation_failed");
      }
      const reference = {
        hostId: text(source.hostId, 1024, false),
        provider: text(source.provider, 32, false),
        sessionId: text(source.sessionId, 1024, false),
        turnId: text(source.turnId, 1024, false),
        itemId: text(source.itemId, 1024, false),
      };
      if (reference.provider && !(PROVIDER_IDS as readonly string[]).includes(reference.provider)) {
        throw new McpSkillsError("Invalid source provider", 400, "validation_failed");
      }
      const targetRef = mode === "append" ? text(input.targetRef, 256) : null;
      const tracker = digest({ mode: ctx.config.mode, repo: ctx.config.githubRepo?.trim().toLowerCase(),
        root: ctx.localRoot, issues: ctx.definition?.definition.documentPaths.issues ?? ctx.config.mdRoot });
      const hash = digest({ projectId, tracker, mode, title, snapshot, reference, targetRef });
      const id = `pm-chat-intake:${projectId}:${operationId}`;
      const sourceId = `pm-chat-source:${projectId}:${digest({ tracker, reference, snapshot, targetRef })}`;
      for (const [key, exact] of [[id, true], [sourceId, false]] as const) {
        const previous = getIdempotencyOperation(userId, key);
        if (!previous) continue;
        if (exact && previous.requestHash !== hash) {
          throw new McpSkillsError("Operation input changed", 409, "revision_conflict");
        }
        if (previous.state === "completed") {
          const receipt = JSON.parse(previous.responseJson!) as { ref: string; tracker: string };
          if (receipt.tracker !== tracker) {
            throw new McpSkillsError("Tracker changed; inspect original collection", 409, "revision_conflict");
          }
          const item = await adapter.getItem(receipt.ref);
          if (!item) throw new McpSkillsError("Collected task is no longer available", 404, "not_found");
          res.json({ item, duplicate: true });
          return;
        }
        throw new McpSkillsError("Collection outcome requires reconciliation; do not replay",
          409, "operation_outcome_unknown");
      }
      const marker = `<!-- sovrel-chat-source:${digest({ reference, snapshot })} -->`;
      const items = await adapter.listItems();
      const existing = items.find(item => item.body.includes(marker) && (!targetRef || item.ref === targetRef));
      if (existing) {
        res.json({ item: existing, duplicate: true });
        return;
      }
      if (targetRef && !await adapter.getItem(targetRef)) {
        throw new McpSkillsError("Target task not found", 404, "not_found");
      }
      for (const key of [id, sourceId]) {
        if (!insertIdempotencyOperation(userId, key, hash)) {
          throw new McpSkillsError("Collection is already pending", 409, "operation_outcome_unknown");
        }
        claimed.push({ userId, id: key });
      }
      // Encode metadata outside Markdown fences; never accept a navigation URL.
      const encoded = Buffer.from(JSON.stringify(reference)).toString("base64url");
      const body = `${marker}\n<!-- sovrel-chat-reference:${encoded} -->\n\n${snapshot}\n<!-- sovrel-chat-snapshot-end -->\n`;
      const item = targetRef
        ? await adapter.appendComment(targetRef, body)
        : await adapter.createItem({ title, type: "task", status: mode === "inbox" ? "inbox" : "ready", body });
      const result = { item, duplicate: false };
      // SQLite stores a receipt only; task content remains in its fact source.
      for (const claim of claimed) {
        completeIdempotencyOperation(userId, claim.id, 200, JSON.stringify({ ref: item.ref, tracker }));
      }
      res.json(result);
    } catch (error) {
      for (const claim of claimed) markIdempotencyOperationUnknown(claim.userId, claim.id);
      const status = claimed.length ? 409 : error instanceof McpSkillsError ? error.status : 500;
      res.status(status).json({
        code: claimed.length ? "operation_outcome_unknown" : error instanceof McpSkillsError ? error.code : "operation_outcome_unknown",
        error: sanitizePmErrorMessage(error instanceof Error ? error.message : "Collection failed"),
        operationId: typeof req.body?.operationId === "string" ? req.body.operationId.slice(0, 128) : null,
        details: {},
      });
    }
  });
  return router;
}
