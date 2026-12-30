import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-issue-684-"));
process.env.CODEX_HUB_DATA = path.join(tmpRoot, "data");
process.env.CODEX_HUB_SECRET = "issue-684-secret";
process.env.SOVREL_DISABLE_SCHEDULER = "1";

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const { extractClaudeUsageFromText } = await import("../src/claude/usage.js");
const { inspectLocalClaudeSessionOccupancy, parseClaudeStreamJsonLine } = await import("../src/providers/claude/streamParser.js");
const { probeAgyCliSubscriptionQuota } = await import("../src/usage/subscriptionQuota.js");
const { reconcileRunningScheduledRuns, triggerScheduleNow } = await import("../src/schedules/engine.js");
const { resolveContextCapacity } = await import("../../web/src/lib/cliModelCatalog.ts");

test.after(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

test("#684 item 1: probeAgyCliSubscriptionQuota uses `agy usage --json` directly (never -p /usage)", async () => {
  const calls: string[][] = [];
  const runner = async (_bin: string, args: string[]) => {
    calls.push(args);
    return JSON.stringify({ groups: [] });
  };
  await probeAgyCliSubscriptionQuota({
    binaryOverride: "agy-test-bin",
    bypassCache: true,
    runner,
  });
  await probeAgyCliSubscriptionQuota({
    binaryOverride: "agy-test-bin",
    homeOverride: path.join(tmpRoot, "home"),
    bypassCache: true,
    runner,
  });
  assert.deepEqual(calls, [
    ["usage", "--json"],
    ["--no-server", "usage", "--json"],
  ]);
});

test("#684 item 2: Claude autoCompactWindow propagates through transcript, stream parser, and resolveContextCapacity", () => {
  const jsonl = [
    JSON.stringify({
      type: "assistant",
      message: {
        id: "m-1",
        model: "claude-sonnet-4-6",
        usage: { input_tokens: 10_000, cache_read_input_tokens: 130_000, output_tokens: 500 },
      },
      contextWindow: 200_000,
      autoCompactWindow: 167_000,
    }),
  ].join("\n");
  const parsed = extractClaudeUsageFromText(jsonl);
  assert.equal(parsed.usage?.size, 200_000);
  assert.equal(parsed.usage?.autoCompactWindow, 167_000);

  const streamEvent = parseClaudeStreamJsonLine(JSON.stringify({
    type: "result",
    model: "claude-sonnet-4-6",
    modelUsage: { "claude-sonnet-4-6": { contextWindow: 200_000, autoCompactWindow: 167_000 } },
    usage: { input_tokens: 10_000, cache_read_input_tokens: 130_000, output_tokens: 500 },
  }));
  assert.equal(streamEvent?.usage?.autoCompactWindow, 167_000);

  const withoutCompact = resolveContextCapacity({ used: 140_000, size: 200_000 }, "claude-sonnet-4-6", "claude-code");
  assert.equal(withoutCompact.usedPct, 70);
  assert.equal(withoutCompact.tone, "normal");

  const withCompact = resolveContextCapacity(
    { used: 140_000, size: 200_000, autoCompactWindow: 167_000 },
    "claude-sonnet-4-6",
    "claude-code",
  );
  assert.equal(withCompact.size, 167_000);
  assert.equal(withCompact.usedPct, 84);
  assert.equal(withCompact.tone, "warn");
});

test("#684 item 3: background Claude subagent keeps occupancy busy and defers scheduled run completion", async () => {
  const claudeHome = path.join(tmpRoot, "claude-bg");
  const projDir = path.join(claudeHome, "projects", "demo");
  fs.mkdirSync(projDir, { recursive: true });
  const rawId = "11111111-2222-3333-4444-555555555555";
  const filePath = path.join(projDir, `${rawId}.jsonl`);
  const oldTime = new Date(Date.now() - 60_000);

  fs.writeFileSync(
    filePath,
    [
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu-bg-1", name: "Task", input: { run_in_background: true } }] } }),
      JSON.stringify({ type: "result", subtype: "success", result: "parent finished" }),
    ].join("\n") + "\n",
    "utf8",
  );
  fs.utimesSync(filePath, oldTime, oldTime);

  const busy = inspectLocalClaudeSessionOccupancy({ claudeHome, rawId, inHubGrace: true });
  assert.equal(busy.hasActiveBackgroundSubagents, true);
  assert.equal(busy.externalBusy, true);
  assert.equal(busy.reason, "background_subagent");

  fs.appendFileSync(filePath, `${JSON.stringify({ type: "system", subtype: "task_notification", task_id: "tu-bg-1" })}\n`, "utf8");
  fs.utimesSync(filePath, oldTime, oldTime);
  const idle = inspectLocalClaudeSessionOccupancy({ claudeHome, rawId, inHubGrace: true });
  assert.equal(idle.hasActiveBackgroundSubagents, false);
  assert.equal(idle.externalBusy, false);

  const user = dbMod.createUser({ id: "u-684", username: "u684", passwordHash: authMod.hashPassword("pw-1"), role: "admin" });
  const host = dbMod.insertHost(user.id, "h-684", { name: "local", kind: "local", claudeHome, enabled: true });
  const task = dbMod.createScheduledTask({
    userId: user.id,
    name: "BG Task",
    hostId: host.id,
    provider: "claude-code",
    cwd: tmpRoot,
    prompt: "run bg",
    scheduleKind: "interval",
    scheduleExpr: "every 30m",
    enabled: true,
    nextRunAt: Date.now() - 1000,
  });

  let bgRunning = true;
  const triggered = await triggerScheduleNow(
    user.id,
    task.id,
    "manual",
    async () => ({ sessionId: `claude:${rawId}`, turnId: "t-1", title: "BG Run" }),
    () => bgRunning,
  );
  assert.equal(triggered.run.status, "running");
  assert.equal(triggered.schedule.lastStatus, "running");

  assert.equal(reconcileRunningScheduledRuns(Date.now(), () => bgRunning), 0);
  bgRunning = false;
  assert.equal(reconcileRunningScheduledRuns(Date.now(), () => bgRunning), 1);
  assert.equal(dbMod.getScheduledTask(user.id, task.id)?.lastStatus, "succeeded");
  assert.equal(dbMod.listScheduledTaskRuns(user.id, task.id)[0]?.status, "succeeded");
});
