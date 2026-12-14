import crypto from "node:crypto";
import express from "express";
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
    let claimed: { userId: string; id: string } | null = null;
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
      const snapshot = text(input.snapshot, 32_000);
      const source = input.source;
      if (!source || typeof source !== "object" || Array.isArray(source)) {
        throw new McpSkillsError("Missing source reference", 400, "validation_failed");
      }
      const reference = {
        sessionId: text(source.sessionId, 1024, false),
        turnId: text(source.turnId, 1024, false),
        itemId: text(source.itemId, 1024, false),
      };
      const targetRef = mode === "append" ? text(input.targetRef, 256) : null;
      const hash = digest({ projectId, mode, title, snapshot, reference, targetRef });
      const id = `pm-chat-intake:${projectId}:${digest({ reference, snapshot, targetRef })}`;
      const previous = getIdempotencyOperation(userId, id);
      if (previous) {
        if (previous.requestHash !== hash) {
          throw new McpSkillsError("Operation input changed", 409, "revision_conflict");
        }
        if (previous.state === "completed") {
          res.status(previous.responseStatus ?? 200).json(JSON.parse(previous.responseJson!));
          return;
        }
        throw new McpSkillsError("Collection outcome requires reconciliation; do not replay",
          409, "outcome_unknown");
      }
      const marker = `<!-- sovrel-chat-source:${digest({ reference, snapshot })} -->`;
      const items = await adapter.listItems();
      const existing = items.find(item => item.body.includes(marker) && (!targetRef || item.ref === targetRef));
      if (existing) {
        res.json({ item: existing, duplicate: true });
        return;
      }
      if (!insertIdempotencyOperation(userId, id, hash)) {
        throw new McpSkillsError("Collection is already pending", 409, "outcome_unknown");
      }
      claimed = { userId, id };
      // Source metadata is inert text. Never accept a client-controlled navigation URL.
      const body = `${marker}\n\n${snapshot}\n\n### Conversation source\n\n\`\`\`json\n${JSON.stringify(reference)}\n\`\`\`\n`;
      const item = targetRef
        ? await adapter.appendComment(targetRef, body)
        : await adapter.createItem({ title, type: "task", status: mode === "inbox" ? "inbox" : "ready", body });
      const result = { item, duplicate: false };
      completeIdempotencyOperation(userId, id, 200, JSON.stringify(result));
      res.json(result);
    } catch (error) {
      if (claimed) markIdempotencyOperationUnknown(claimed.userId, claimed.id);
      const status = error instanceof McpSkillsError ? error.status : 500;
      res.status(status).json({ error: {
        code: error instanceof McpSkillsError ? error.code : "outcome_unknown",
        message: sanitizePmErrorMessage(error instanceof Error ? error.message : "Collection failed"),
      } });
    }
  });
  return router;
}
