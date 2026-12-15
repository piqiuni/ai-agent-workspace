import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { AutomationEngine } from "../src/pm/automation/engine.js";
import { previousWeek, nextOccurrence } from "../src/pm/automation/clock.js";
import { claimRun, readRuns, writeRule } from "../src/pm/automation/store.js";
import type { AutomationRule } from "../src/pm/automation/types.js";

const base: AutomationRule = { id: "r", userId: "u", projectId: "p", revision: 1,
  enabled: true, timeZone: "America/New_York", trigger: { kind: "weekly", weekday: 1, hour: 9 },
  nextAt: Date.parse("2026-03-02T14:00:00Z"), createdAt: 0 };

test("weekly automation coalesces missed periods and durable claims survive restarts", async () => {
  const database = new DatabaseSync(":memory:");
  try {
    writeRule(database, base);
    let calls = 0;
    const deps = { database, now: () => Date.parse("2026-03-16T14:00:00Z"),
      authorize: () => {}, preview: async () => { calls++; } };
    const engine = new AutomationEngine(deps);
    await Promise.all([engine.tick(), engine.tick()]);
    assert.equal(calls, 1);
    assert.equal(readRuns(database, "r")[0]!.status, "ready");
    const restarted = new AutomationEngine(deps);
    restarted.recover(); await restarted.tick();
    assert.equal(calls, 1);
    assert.equal(nextOccurrence(base, Date.parse("2026-03-07T12:00:00Z")),
      Date.parse("2026-03-09T13:00:00Z"));
    const period = previousWeek(Date.parse("2026-03-09T13:00:00Z"), base.timeZone);
    assert.deepEqual(period, { startDate: "2026-03-02", endDate: "2026-03-09", timeZone: base.timeZone });
  } finally { database.close(); }
});

test("event duplicates, loops, pause, revocation and interrupted outcomes are fenced", async () => {
  const database = new DatabaseSync(":memory:");
  try {
    const rule: AutomationRule = { ...base, trigger: { kind: "status", status: "done" }, nextAt: null };
    writeRule(database, rule);
    let calls = 0, allowed = true;
    const engine = new AutomationEngine({ database, now: () => Date.parse("2026-12-15T12:00:00Z"),
      authorize: () => { if (!allowed) throw { code: "permission_revoked" }; },
      preview: async () => { calls++; } });
    const event = { userId: "u", projectId: "p", eventId: "e1", status: "done", origin: "tracker" as const };
    await Promise.all([engine.statusEvent(event), engine.statusEvent(event)]);
    assert.equal(calls, 1);
    await engine.statusEvent({ ...event, eventId: "loop", origin: "automation" });
    await engine.statusEvent({ ...event, userId: "foreign", eventId: "foreign" });
    assert.equal(calls, 1);
    allowed = false;
    await engine.statusEvent({ ...event, eventId: "revoked" });
    assert.equal(readRuns(database, "r")[0]!.reason, "permission_revoked");
    writeRule(database, { ...rule, enabled: false, revision: 2 }, 1);
    await engine.statusEvent({ ...event, eventId: "paused" });
    assert.equal(readRuns(database, "r").length, 2);
    claimRun(database, { id: "interrupted", ruleId: "r", occurrence: "interrupted", at: 0,
      period: previousWeek(Date.now(), "UTC"), status: "pending", reason: null });
    engine.recover();
    assert.equal(readRuns(database, "r")[0]!.status, "unknown");
    assert.equal(readRuns(database, "r")[0]!.reason, "interrupted_no_replay");
  } finally { database.close(); }
});

test("pause during preview blocks the candidate and native references deduplicate", async () => {
  const database = new DatabaseSync(":memory:");
  try {
    const rule: AutomationRule = { ...base, trigger: { kind: "status", status: "done" }, nextAt: null };
    writeRule(database, rule);
    let calls = 0;
    const engine = new AutomationEngine({ database, now: () => Date.parse("2026-12-15T12:00:00Z"),
      authorize: () => {}, preview: async () => {
        calls++;
        writeRule(database, { ...rule, revision: 2, enabled: false }, 1);
      } });
    const event = { userId: "u", projectId: "p", eventId: "github:owner/repo#42:2026-12-15T12:00:00Z",
      status: "done", origin: "tracker" as const };
    await engine.statusEvent(event);
    assert.equal(readRuns(database, "r")[0]!.status, "blocked");
    assert.equal(readRuns(database, "r")[0]!.reason, "rule_changed");
    writeRule(database, { ...rule, revision: 3 }, 2);
    await engine.statusEvent(event);
    assert.equal(calls, 1);
  } finally { database.close(); }
});

test("recovery covers pending records outside the visible history window", () => {
  const database = new DatabaseSync(":memory:");
  try {
    writeRule(database, base);
    for (let index = 0; index < 125; index++) {
      claimRun(database, { id: `run-${index}`, ruleId: base.id, occurrence: `event-${index}`, at: index,
        period: previousWeek(Date.now(), "UTC"), status: "pending", reason: null });
    }
    new AutomationEngine({ database, now: Date.now, authorize: () => {}, preview: async () => {} }).recover();
    const pending = database.prepare("SELECT COUNT(*) AS count FROM pm_automation_runs WHERE json_extract(run_json,'$.status')='pending'").get();
    assert.equal(pending!.count, 0);
  } finally { database.close(); }
});
