import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { previousWeek, nextOccurrence } from "./clock.js";
import { claimRun, readRules, recoverPendingRuns, updateRun, writeRule } from "./store.js";
import type { AutomationRule, AutomationRun } from "./types.js";

export interface AutomationDependencies {
  database: DatabaseSync;
  now: () => number;
  authorize: (rule: AutomationRule) => void;
  preview: (rule: AutomationRule, run: AutomationRun) => Promise<unknown>;
}

export class AutomationEngine {
  private busy = false;
  constructor(private deps: AutomationDependencies) {}

  recover(): void {
    recoverPendingRuns(this.deps.database);
  }

  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const now = this.deps.now();
      for (const rule of readRules(this.deps.database)) {
        if (!rule.enabled || rule.trigger.kind !== "weekly" || rule.nextAt === null || rule.nextAt > now) continue;
        // Missed weeks coalesce into one candidate; never replay a backlog.
        const occurrence = `weekly:${previousWeek(now, rule.timeZone).endDate}`;
        await this.fire(rule, occurrence, now);
        const current = readRules(this.deps.database, rule.userId, rule.projectId).find(value => value.id === rule.id);
        if (current?.revision === rule.revision) {
          writeRule(this.deps.database, { ...rule, nextAt: nextOccurrence(rule, now),
            revision: rule.revision + 1 }, rule.revision);
        }
      }
    } finally { this.busy = false; }
  }

  async statusEvent(input: { userId: string; projectId: string; eventId: string;
    status: string; origin: "tracker" | "automation" }): Promise<void> {
    if (input.origin !== "tracker" || !input.eventId || input.eventId.length > 2048) return;
    const eventKey = crypto.createHash("sha256").update(input.eventId).digest("hex");
    for (const rule of readRules(this.deps.database, input.userId, input.projectId)) {
      if (rule.enabled && rule.trigger.kind === "status" && rule.trigger.status === input.status) {
        await this.fire(rule, `event:${eventKey}`, this.deps.now());
      }
    }
  }

  private async fire(rule: AutomationRule, occurrence: string, at: number): Promise<void> {
    const run: AutomationRun = { id: crypto.randomUUID(), ruleId: rule.id, occurrence,
      at, period: previousWeek(at, rule.timeZone), status: "pending", reason: null };
    if (!claimRun(this.deps.database, run)) return;
    try {
      const current = readRules(this.deps.database, rule.userId, rule.projectId).find(value => value.id === rule.id);
      if (!current?.enabled || current.revision !== rule.revision) {
        updateRun(this.deps.database, { ...run, status: "blocked", reason: "rule_changed" }); return;
      }
      this.deps.authorize(current);
      await this.deps.preview(current, run);
      const latest = readRules(this.deps.database, rule.userId, rule.projectId).find(value => value.id === rule.id);
      this.deps.authorize(current);
      const cancelled = !latest?.enabled || latest.revision !== current.revision;
      updateRun(this.deps.database, { ...run, status: cancelled ? "blocked" : "ready",
        reason: cancelled ? "rule_changed" : null });
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : "preview_failed";
      updateRun(this.deps.database, { ...run, status: "failed", reason: /^[a-z_]{1,80}$/.test(code) ? code : "preview_failed" });
    }
  }
}
