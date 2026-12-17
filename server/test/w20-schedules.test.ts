import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "w20-schedules-test-"));
process.env.CODEX_HUB_DATA = tmpRoot;
process.env.SOVREL_DISABLE_SCHEDULER = "1";

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const cronMod = await import("../src/schedules/cron.js");
const importMod = await import("../src/schedules/codexAutomationsImport.js");
const engineMod = await import("../src/schedules/engine.js");
const { schedulesRouter } = await import("../src/routes/schedules.js");

test.after(() => {
  engineMod.stopScheduleEngine();
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    /* ignore cleanup timing */
  }
});

function setupUserAndHost(suffix: string) {
  const userId = `u-sched-${suffix}`;
  dbMod.createUser({
    id: userId,
    username: `sched_user_${suffix}`,
    passwordHash: authMod.hashPassword("pw-123456"),
    role: "admin",
  });
  const hostId = `host-sched-${suffix}`;
  dbMod.insertHost(userId, hostId, { name: "local-box", kind: "local" });
  return { userId, hostId };
}

test("cron, RRULE, interval, and timezone computation handles valid and invalid specs", () => {
  // Sunday 2026-06-07 08:50:00Z
  const baseMs = Date.UTC(2026, 5, 7, 8, 50, 0);

  const cronNext = cronMod.computeNextRunAt("cron", "0 9 * * 1-5", baseMs, "UTC");
  const dCron = new Date(cronNext);
  assert.equal(dCron.getUTCDay(), 1); // Monday 2026-06-08
  assert.equal(dCron.getUTCHours(), 9);
  assert.equal(dCron.getUTCMinutes(), 0);

  const rruleNext = cronMod.computeNextRunAt(
    "rrule",
    "RRULE:FREQ=WEEKLY;BYHOUR=9;BYMINUTE=30;BYDAY=MO,FR",
    baseMs,
    "UTC",
  );
  const dRrule = new Date(rruleNext);
  assert.equal(dRrule.getUTCDay(), 1);
  assert.equal(dRrule.getUTCHours(), 9);
  assert.equal(dRrule.getUTCMinutes(), 30);

  const intervalNext = cronMod.computeNextRunAt("interval", "every 45m", baseMs, "UTC");
  assert.equal(intervalNext, baseMs + 45 * 60_000);

  assert.throws(() => cronMod.computeNextRunAt("cron", "* * *", baseMs), /5 fields/);
  assert.throws(() => cronMod.computeNextRunAt("rrule", "FREQ=YEARLY", baseMs), /HOURLY, DAILY, or WEEKLY/);
  assert.throws(() => cronMod.computeNextRunAt("interval", "soon", baseMs), /Interval must/);
  assert.throws(() => cronMod.computeNextRunAt("cron", "0 9 * * *", baseMs, "Mars/Olympus"), /Invalid timezone/);
});

test("Codex automations importer parses automation.toml and stays idempotent", async () => {
  const { userId, hostId } = setupUserAndHost("import");
  const host = dbMod.getHost(userId, hostId)!;

  const autoDir = path.join(tmpRoot, "fake-codex-automations");
  fs.mkdirSync(path.join(autoDir, "daily-brief"), { recursive: true });
  fs.mkdirSync(path.join(autoDir, "paper-sync"), { recursive: true });

  fs.writeFileSync(
    path.join(autoDir, "daily-brief", "automation.toml"),
    [
      "version = 1",
      'id = "daily-brief"',
      'kind = "cron"',
      'name = "Daily Digest"',
      'prompt = "Line 1\\nLine 2 \\"quoted\\""',
      'status = "ACTIVE"',
      'rrule = "RRULE:FREQ=WEEKLY;BYHOUR=9;BYMINUTE=0;BYDAY=MO,TU,WE,TH,FR"',
      'model = "gpt-5.3-codex"',
      'reasoning_effort = "high"',
      'cwds = ["~"]',
      "created_at = 1784024340614",
    ].join("\n"),
    "utf8",
  );

  fs.writeFileSync(
    path.join(autoDir, "paper-sync", "automation.toml"),
    [
      "version = 1",
      'id = "paper-sync"',
      'kind = "heartbeat"',
      'name = "Paper Sync"',
      'prompt = "Check repo updates"',
      'status = "PAUSED"',
      'rrule = "RRULE:FREQ=DAILY;BYHOUR=16;BYMINUTE=0"',
    ].join("\n"),
    "utf8",
  );

  const before = await importMod.previewCodexAutomations(userId, host, {
    rootDir: autoDir,
  });
  const discoveredBefore = before.items;
  assert.equal(discoveredBefore.length, 2);
  const digest = discoveredBefore.find((c) => c.id === "daily-brief");
  assert.ok(digest);
  assert.equal(digest.prompt, 'Line 1\nLine 2 "quoted"');
  assert.equal(digest.alreadyImported, false);

  const firstImport = await importMod.importCodexAutomations(userId, host, {
    rootDir: autoDir,
    ids: discoveredBefore.map(item => item.id), previewVersion: before.previewVersion,
  });
  assert.equal(firstImport.imported, 2);
  assert.equal(firstImport.updated, 0);

  const after = await importMod.previewCodexAutomations(userId, host, {
    rootDir: autoDir,
  });
  const discoveredAfter = after.items;
  assert.equal(discoveredAfter.every((c) => c.alreadyImported), true);

  const secondImport = await importMod.importCodexAutomations(userId, host, {
    rootDir: autoDir,
    ids: discoveredAfter.map(item => item.id), previewVersion: after.previewVersion,
  });
  assert.equal(secondImport.imported, 0);
  assert.equal(secondImport.updated, 2);

  const saved = dbMod.listScheduledTasks(userId);
  assert.equal(saved.length, 2);
  assert.equal(saved.find((s) => s.sourceRef === `${hostId}:daily-brief`)?.enabled, true);
  assert.equal(saved.find((s) => s.sourceRef === `${hostId}:paper-sync`)?.enabled, false);
});

test("schedule engine dispatches due tasks across providers and records success and failure runs", async () => {
  const { userId, hostId } = setupUserAndHost("engine");
  const now = Date.now();

  const okTask = dbMod.createScheduledTask({
    userId,
    name: "Claude Review",
    hostId,
    provider: "claude-code",
    cwd: tmpRoot,
    prompt: "Review git diff",
    scheduleKind: "interval",
    scheduleExpr: "every 15m",
    enabled: true,
    nextRunAt: now - 1_000,
  });

  const failTask = dbMod.createScheduledTask({
    userId,
    name: "AGY Check",
    hostId,
    provider: "agy",
    cwd: tmpRoot,
    prompt: "Check build",
    scheduleKind: "interval",
    scheduleExpr: "every 30m",
    enabled: true,
    nextRunAt: now - 500,
  });

  const pausedTask = dbMod.createScheduledTask({
    userId,
    name: "Paused Codex",
    hostId,
    provider: "codex",
    cwd: tmpRoot,
    prompt: "Do not fire",
    scheduleKind: "interval",
    scheduleExpr: "every 10m",
    enabled: false,
    nextRunAt: now - 500,
  });

  const dispatchedCalls: Array<{ provider: string; text: string }> = [];
  const results = await engineMod.tickScheduleEngine(now, async (params) => {
    dispatchedCalls.push({ provider: params.provider, text: params.text });
    if (params.provider === "agy") {
      throw new Error("Simulated AGY error");
    }
    return { sessionId: `sess-${params.provider}`, turnId: "turn-1", title: "Auto run" };
  });

  assert.equal(results.length, 2);
  assert.equal(dispatchedCalls.some((c) => c.provider === "claude-code"), true);
  assert.equal(dispatchedCalls.some((c) => c.provider === "agy"), true);

  const okReloaded = dbMod.getScheduledTask(userId, okTask.id)!;
  assert.equal(okReloaded.lastStatus, "succeeded");
  assert.equal(okReloaded.lastSessionId, "sess-claude-code");
  assert.ok((okReloaded.nextRunAt ?? 0) > now);

  const failReloaded = dbMod.getScheduledTask(userId, failTask.id)!;
  assert.equal(failReloaded.lastStatus, "failed");
  const failRuns = dbMod.listScheduledTaskRuns(userId, failTask.id);
  assert.equal(failRuns.length, 1);
  assert.equal(failRuns[0]!.error, "Simulated AGY error");

  const pausedReloaded = dbMod.getScheduledTask(userId, pausedTask.id)!;
  assert.equal(pausedReloaded.lastRunAt, null);
});

test("a pause during a dispatch survives completion and cancels other queued work", async () => {
  const { userId, hostId } = setupUserAndHost("pause");
  const now = Date.now();
  const tasks = [1, 2].map(i => dbMod.createScheduledTask({
    userId, hostId, name: `Task ${i}`, provider: "codex", prompt: "check",
    cwd: tmpRoot, scheduleKind: "interval", scheduleExpr: "every 15m",
    enabled: true, nextRunAt: now - i * 1000,
  }));
  const results = await engineMod.tickScheduleEngine(now, async () => {
    for (const task of tasks) dbMod.updateScheduledTask(userId, task.id, { enabled: false, nextRunAt: null });
    return { sessionId: "isolated", turnId: "first", title: "Paused" };
  });
  assert.equal(results.length, 1);
  for (const task of tasks) assert.equal(dbMod.getScheduledTask(userId, task.id)?.nextRunAt, null);
});

test("schedules HTTP routes enforce auth, validate input, CRUD, and expose run history", async () => {
  const { userId, hostId } = setupUserAndHost("routes");
  const token = authMod.createSessionToken(userId);
  const cookie = `ch_session=${token}`;

  const app = express();
  app.use((req, _res, next) => {
    const out: Record<string, string> = {};
    for (const part of String(req.headers.cookie ?? "").split(";")) {
      const idx = part.indexOf("=");
      if (idx > 0) {
        out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
      }
    }
    (req as express.Request & { cookies: Record<string, string> }).cookies = out;
    next();
  });
  app.use(express.json());
  app.use("/api/schedules", schedulesRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}/api/schedules`;
  const previousHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = path.join(tmpRoot, "isolated-codex");

  try {
    const unauth = await fetch(baseUrl);
    assert.equal(unauth.status, 401);

    const dir = path.join(process.env.CODEX_HOME, "automations", "brief");
    fs.mkdirSync(dir, { recursive: true });
    const write = (name: string) => fs.writeFileSync(path.join(dir, "automation.toml"),
      `name = "${name}"\nprompt = "Digest"\nstatus = "ACTIVE"\nrrule = "FREQ=DAILY;BYHOUR=9"`);
    write("Original");
    const preview = async () => {
      const response = await fetch(`${baseUrl}/codex-automations?hostId=${hostId}`, { headers: { cookie } });
      assert.equal(response.status, 200);
      return await response.json() as Awaited<ReturnType<typeof importMod.previewCodexAutomations>>;
    };
    const submit = async (payload: unknown, status: number) => {
      const response = await fetch(`${baseUrl}/codex-automations/import`, {
        method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(payload),
      });
      assert.equal(response.status, status);
      const data = await response.json() as { code?: string };
      if (status !== 200) assert.equal(data.code, status === 409 ? "stale_preview" : "validation_failed");
    };
    const first = await preview();
    assert.equal(first.hostId, hostId);
    assert.equal(first.items[0]?.importedEnabled, null);
    const body = { hostId, ids: ["brief"], previewVersion: first.previewVersion };
    for (const ids of [[], [""], ["brief", null], undefined]) await submit({ ...body, ids }, 400);
    await submit({ ...body, hostId: undefined }, 400);
    await submit({ ...body, previewVersion: undefined }, 400);
    await submit({ ...body, ids: ["brief", "unknown"] }, 409);
    dbMod.insertHost(userId, "second-local", { name: "other", kind: "local" });
    await submit({ ...body, hostId: "second-local" }, 409);
    write("Renamed");
    await submit(body, 409);
    assert.deepEqual(dbMod.listScheduledTasks(userId), []);
    const fresh = { ...body, previewVersion: (await preview()).previewVersion };
    await submit(fresh, 200);
    await submit(fresh, 409);
    const imported = await preview();
    const scheduleId = imported.items[0]!.importedScheduleId!;
    assert.equal(imported.items[0]?.importedEnabled, true);
    dbMod.updateScheduledTask(userId, scheduleId, { enabled: false, nextRunAt: null });
    await submit({ ...body, previewVersion: imported.previewVersion }, 409);
    const paused = await preview();
    assert.equal(paused.items[0]?.importedEnabled, false);
    await submit({ ...body, previewVersion: paused.previewVersion, enabled: true }, 200);
    assert.equal(dbMod.getScheduledTask(userId, scheduleId)?.enabled, false);
    assert.equal(dbMod.getScheduledTask(userId, scheduleId)?.nextRunAt, null);

    const bad = await fetch(baseUrl, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        name: "Bad cron",
        hostId,
        provider: "codex",
        prompt: "hi",
        scheduleKind: "cron",
        scheduleExpr: "invalid-cron",
      }),
    });
    assert.equal(bad.status, 400);

    const createdRes = await fetch(baseUrl, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        name: "Morning sync",
        hostId,
        provider: "codex",
        prompt: "Summarize overnight activity",
        scheduleKind: "cron",
        scheduleExpr: "0 9 * * *",
        timezone: "UTC",
      }),
    });
    assert.equal(createdRes.status, 201);
    const createdJson = (await createdRes.json()) as { schedule: { id: string; enabled: boolean } };
    const id = createdJson.schedule.id;
    assert.equal(createdJson.schedule.enabled, true);

    const patchRes = await fetch(`${baseUrl}/${id}`, {
      method: "PATCH",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ enabled: false, name: "Paused morning sync" }),
    });
    assert.equal(patchRes.status, 200);
    const patchJson = (await patchRes.json()) as {
      schedule: { enabled: boolean; name: string; nextRunAt: number | null };
    };
    assert.equal(patchJson.schedule.enabled, false);
    assert.equal(patchJson.schedule.name, "Paused morning sync");
    assert.equal(patchJson.schedule.nextRunAt, null);

    const runsRes = await fetch(`${baseUrl}/${id}/runs`, { headers: { cookie } });
    assert.equal(runsRes.status, 200);
    const runsJson = (await runsRes.json()) as { runs: unknown[] };
    assert.deepEqual(runsJson.runs, []);

    const delRes = await fetch(`${baseUrl}/${id}`, { method: "DELETE", headers: { cookie } });
    assert.equal(delRes.status, 200);
  } finally {
    if (previousHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousHome;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
