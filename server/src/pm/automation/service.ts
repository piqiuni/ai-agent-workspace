import crypto from "node:crypto";
import { db } from "../../db.js";
import { getProjectArchiveMetadata } from "../../db/pmBindings.js";
import { McpSkillsError } from "../../mcpSkills/fsFence.js";
import { resolveProjectPmContext } from "../workspaceCoupling.js";
import { previewProjectReview, validateProjectReviewCandidate } from "../reviews/service.js";
import { resolveReviewPeriod } from "../reviews/period.js";
import { nextOccurrence } from "./clock.js";
import { AutomationEngine } from "./engine.js";
import { readRules, readRuns, writeRule } from "./store.js";
import type { AutomationRule } from "./types.js";
import { WORK_ITEM_STATUSES } from "../types.js";

function authorize(rule: Pick<AutomationRule, "userId" | "projectId">): void {
  const context = resolveProjectPmContext(rule.userId, rule.projectId);
  if (context.config.mode !== "markdown" || !context.localRoot || context.definition?.source !== "project-v2" ||
    context.definition.freshness !== "fresh" || !context.definition.identity.matches ||
    getProjectArchiveMetadata(rule.userId, rule.projectId).state === "archived") {
    throw new McpSkillsError("Verified active local project required", 409, "automation_source_unavailable");
  }
}

export const projectAutomation = new AutomationEngine({
  database: db, now: Date.now, authorize,
  preview: (rule, run) => validateProjectReviewCandidate(rule.userId, rule.projectId, run.period),
});

export function automationState(userId: string, projectId: string) {
  resolveProjectPmContext(userId, projectId);
  const rules = readRules(db, userId, projectId);
  return { rules, runs: rules.flatMap(rule => readRuns(db, rule.id)) };
}

export function saveAutomationRule(userId: string, projectId: string, raw: unknown): AutomationRule {
  authorize({ userId, projectId });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalid();
  const input = raw as Record<string, unknown>;
  if (Object.keys(input).some(key => !["id", "operationId", "expectedRevision", "enabled", "timeZone", "trigger"].includes(key))) invalid();
  if (input.id === undefined && (typeof input.operationId !== "string" ||
    !/^[a-zA-Z0-9_-]{16,100}$/.test(input.operationId))) invalid();
  if (typeof input.enabled !== "boolean" || typeof input.timeZone !== "string") invalid();
  resolveReviewPeriod({ startDate: "2026-01-01", endDate: "2026-01-02", timeZone: input.timeZone as string });
  const trigger = input.trigger as AutomationRule["trigger"] | undefined;
  if (!trigger || typeof trigger !== "object") invalid();
  if (trigger!.kind === "weekly") {
    if (Object.keys(trigger!).some(key => !["kind", "weekday", "hour"].includes(key)) ||
      !Number.isInteger(trigger!.weekday) || trigger!.weekday < 0 || trigger!.weekday > 6 ||
      !Number.isInteger(trigger!.hour) || trigger!.hour < 0 || trigger!.hour > 23) invalid();
  } else if (trigger!.kind !== "status" || Object.keys(trigger!).some(key => !["kind", "status"].includes(key)) ||
    !(WORK_ITEM_STATUSES as readonly string[]).includes(trigger!.status)) invalid();
  const rules = readRules(db, userId, projectId);
  const createId = crypto.createHash("sha256").update(JSON.stringify([userId, projectId, input.operationId])).digest("hex");
  const current = input.id === undefined ? undefined : rules.find(rule => rule.id === input.id);
  if (input.id === undefined) {
    const previous = rules.find(rule => rule.id === createId);
    if (previous) {
      if (previous.timeZone !== input.timeZone || previous.enabled !== input.enabled ||
        JSON.stringify(previous.trigger) !== JSON.stringify(trigger)) {
        throw new McpSkillsError("Operation already used", 409, "revision_conflict");
      }
      return previous;
    }
    if (rules.length >= 100) throw new McpSkillsError("Rule limit reached", 409, "automation_rule_limit");
  }
  if (input.id !== undefined && !current) throw new McpSkillsError("Rule not found", 404, "not_found");
  if (current && current.revision !== input.expectedRevision) {
    throw new McpSkillsError("Rule changed", 409, "revision_conflict");
  }
  const rule: AutomationRule = { id: current?.id ?? createId, userId, projectId,
    revision: (current?.revision ?? 0) + 1, enabled: input.enabled as boolean,
    timeZone: input.timeZone as string, trigger: structuredClone(trigger!),
    nextAt: null, createdAt: current?.createdAt ?? Date.now() };
  rule.nextAt = nextOccurrence(rule, Date.now());
  if (!writeRule(db, rule, current?.revision)) throw new McpSkillsError("Rule changed", 409, "revision_conflict");
  return rule;
}

export async function previewAutomationRun(userId: string, projectId: string, runId: string) {
  authorize({ userId, projectId });
  const rules = readRules(db, userId, projectId);
  const run = rules.flatMap(rule => readRuns(db, rule.id)).find(value => value.id === runId);
  if (!run || run.status !== "ready") throw new McpSkillsError("Draft unavailable", 409, "automation_draft_unavailable");
  return previewProjectReview(userId, projectId, run.period);
}

function invalid(): never {
  throw new McpSkillsError("Invalid automation rule", 400, "validation_failed");
}
