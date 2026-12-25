import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import express from "express";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "recap-rollups-test-"));
const dataDir = path.join(tmpRoot, "data");
const mirrorDir = path.join(tmpRoot, "mirror");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(mirrorDir, { recursive: true });
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "recap-rollups-test-secret-1234567890";
process.env.SOVREL_DISABLE_SCHEDULER = "1";

const { db: hubSqlite } = await import("../src/db/core.js");
const db = await import("../src/db.js");
const auth = await import("../src/auth.js");
const { ensureMeetingsSchema } = await import("../src/meetings/store.js");
const { ensureModelGatewayChatSchema } = await import("../src/modelGateway/chat/schema.js");
const { ensureProvenanceSchema, recordSovrelSessionTouch } = await import("../src/sessions/provenance.js");
const {
  ensureRecapSchema,
  getRecapDocument,
  saveRecapDocumentWithRevision,
  saveRecapSettings,
  validatePeriodKey,
} = await import("../src/recap/store.js");
const {
  ensureRecapMirrorSchema,
  isMirrorablePeriodKind,
  saveRecapMirrorConfig,
} = await import("../src/recap/mirror.js");
const {
  datesInIsoWeek,
  datesInMonth,
  daysInMonth,
  isoWeekOfDate,
  isoWeeksInYear,
  overlappingIsoWeeksForMonth,
  shiftIsoWeekKey,
  shiftMonthKey,
  shiftYearKey,
} = await import("../src/recap/rollupPeriods.js");
const {
  generateRollupRecap,
  inspectMissingChildPeriods,
} = await import("../src/recap/rollup.js");
const { backfillRecap } = await import("../src/recap/backfill.js");
const {
  claimRecapSchedulePeriod,
  ensureRecapScheduleSchema,
  getRecapSchedule,
  listRecapScheduleClaims,
  recoverInterruptedRecapClaims,
  saveRecapSchedule,
  stopRecapScheduler,
  tickRecapScheduler,
} = await import("../src/recap/scheduler.js");
const { createRecapRouter } = await import("../src/recap/router.js");
const { composeRecapMarkdown } = await import("../src/recap/markdown.js");
const { DEFAULT_RECAP_SCOPE } = await import("../src/recap/types.js");
import type {
  RecapExecutor,
  RecapMicroSummary,
  RecapSynthesisInput,
} from "../src/recap/executor.js";
import type {
  UnifiedListOptions,
  UnifiedReadOptions,
  UnifiedSessionSummary,
  UnifiedTranscriptReader,
  UnifiedTranscriptReadResult,
} from "../src/sessions/transcriptReaderTypes.js";

test.after(() => {
  stopRecapScheduler();
  try {
    hubSqlite.close();
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    /* ignore */
  }
});

ensureProvenanceSchema(hubSqlite);
ensureMeetingsSchema(hubSqlite);
ensureModelGatewayChatSchema(hubSqlite);
ensureRecapSchema(hubSqlite);
ensureRecapScheduleSchema(hubSqlite);
ensureRecapMirrorSchema(hubSqlite);

const alice = db.createUser({
  id: "roll-alice",
  username: "roll-alice",
  passwordHash: auth.hashPassword("alice-pass-123"),
  role: "admin",
});
const bob = db.createUser({
  id: "roll-bob",
  username: "roll-bob",
  passwordHash: auth.hashPassword("bob-pass-456"),
  role: "member",
});
const hostLocal = db.insertHost(alice.id, "roll-local", { name: "Local Dev", kind: "local", enabled: true });

function cookieFor(userId: string): string {
  return `ch_session=${encodeURIComponent(auth.createSessionToken(userId))}`;
}

function makeFakeReader(
  sessionsByHost: Record<string, UnifiedSessionSummary[]>,
  turnsBySession: Record<string, UnifiedTranscriptReadResult["turns"]>,
  counter: { listCalls: number; readCalls: number },
): UnifiedTranscriptReader {
  return {
    async listSessions(_userId: string, opts: UnifiedListOptions) {
      counter.listCalls += 1;
      return sessionsByHost[opts.hostId] ?? [];
    },
    async readSession(_userId: string, opts: UnifiedReadOptions) {
      counter.readCalls += 1;
      return {
        sessionId: opts.sessionId,
        hostId: opts.hostId,
        provider: opts.provider ?? "codex",
        backend: "codex-rpc",
        status: "idle",
        turns: turnsBySession[opts.sessionId] ?? [],
        totalTurns: (turnsBySession[opts.sessionId] ?? []).length,
        truncated: false,
      };
    },
  };
}

function makeFakeExecutor(
  captured: RecapSynthesisInput[],
  tag = "cli",
): RecapExecutor {
  return {
    async summarizeSessionMicro(input): Promise<RecapMicroSummary> {
      return {
        identityKey: input.session.identityKey,
        sessionId: input.session.sessionId,
        hostId: input.session.hostId,
        hostName: input.session.hostName,
        provider: input.session.provider,
        origin: input.session.origin,
        title: input.session.title,
        turnCount: input.session.turnCount,
        lastTurnDigest: input.lastTurnDigest,
        summary: `Micro summary for ${input.session.title}`,
        keyActions: ["implemented"],
        topics: ["rollup"],
        openLoops: [],
        cwdLabel: input.session.cwdLabel,
        timestampApproximate: false,
      };
    },
    async synthesizeRecap(input) {
      captured.push(input);
      const childKeys = (input.childRecaps ?? []).map((c) => c.periodKey);
      const lines = [
        `## ${input.periodKind} ${input.periodKey} (${tag})`,
        "",
        childKeys.length > 0
          ? `Rolled up from ${childKeys.length} child recap(s): ${childKeys.join(", ")}`
          : `Synthesized from ${input.microSummaries.length} session(s).`,
      ];
      return {
        markdown: lines.join("\n"),
        executor: {
          kind: tag === "direct-model" ? "direct-model" : "cli-agent",
          hostId: tag === "direct-model" ? null : hostLocal.id,
          provider: tag === "direct-model" ? "direct-model" : "codex",
          model: tag === "direct-model" ? "fake-synth" : null,
          effort: null,
          readOnly: true,
          sessionId: tag === "direct-model" ? null : `sess-${input.periodKey}`,
        },
        sessionId: tag === "direct-model" ? null : `sess-${input.periodKey}`,
        outcome: "succeeded",
      };
    },
  };
}

function seedChildDoc(
  userId: string,
  periodKind: "daily" | "weekly" | "monthly",
  periodKey: string,
  status: "ready" | "partial" = "ready",
  sessionCount = 2,
) {
  const generatedMarkdown = `## ${periodKey}\n\nShipped feature for ${periodKey}.`;
  const fullMarkdown = composeRecapMarkdown({
    frontmatter: {
      period: periodKey,
      periodKind,
      timeZone: "UTC",
      cutoverHour: 0,
      scopeMode: "sovrel_only",
      status,
      revision: 1,
      executor: "cli-agent:codex",
      hosts: ["Local Dev"],
      generatedAt: "2026-12-31T23:00:00.000Z",
    },
    generatedBody: generatedMarkdown,
    notesBody: "",
  });
  return saveRecapDocumentWithRevision(
    {
      userId,
      periodKind,
      periodKey,
      timeZone: "UTC",
      cutoverHour: 0,
      scope: { ...DEFAULT_RECAP_SCOPE },
      coverage: {
        windowStartIso: "2026-01-01T00:00:00.000Z",
        windowEndIso: "2026-01-02T00:00:00.000Z",
        durationHours: 24,
        hostCoverage: [
          { hostId: hostLocal.id, hostName: "Local Dev", status: "collected", sessionCount, approximateCount: 0 },
        ],
        breakdown: {
          sovrelCli: sessionCount,
          directModels: 0,
          meetings: 0,
          externalSessions: 0,
          totalSessions: sessionCount,
          totalItems: sessionCount,
          excludedRecapSelf: 0,
          excludedSideChats: 0,
          excludedByFilter: 0,
          approximateCount: 0,
        },
        warnings: [],
      },
      executor: {
        kind: "cli-agent",
        hostId: hostLocal.id,
        provider: "codex",
        model: null,
        effort: null,
        readOnly: true,
      },
      generatedMarkdown,
      notesMarkdown: "",
      fullMarkdown,
      status,
      reason: "generate",
      now: Date.parse("2026-12-31T23:00:00.000Z"),
    },
    hubSqlite,
  );
}

test("period math handles ISO 53-week cross-year boundaries and leap-year February", () => {
  assert.equal(isoWeeksInYear(2026), 53);
  assert.equal(isoWeeksInYear(2025), 52);
  assert.equal(isoWeeksInYear(2027), 52);

  assert.deepEqual(isoWeekOfDate("2026-12-28"), { isoYear: 2026, week: 53, weekKey: "2026-W53" });
  assert.deepEqual(isoWeekOfDate("2027-01-01"), { isoYear: 2026, week: 53, weekKey: "2026-W53" });
  assert.deepEqual(isoWeekOfDate("2027-01-03"), { isoYear: 2026, week: 53, weekKey: "2026-W53" });
  assert.deepEqual(isoWeekOfDate("2027-01-04"), { isoYear: 2027, week: 1, weekKey: "2027-W01" });

  assert.deepEqual(datesInIsoWeek("2026-W53"), [
    "2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31",
    "2027-01-01", "2027-01-02", "2027-01-03",
  ]);
  assert.equal(shiftIsoWeekKey("2026-W53", 1), "2027-W01");
  assert.equal(shiftIsoWeekKey("2027-W01", -1), "2026-W53");
  assert.throws(() => validatePeriodKey("weekly", "2025-W53"), /only has 52 weeks/i);
  assert.equal(validatePeriodKey("weekly", "2026-W53"), "2026-W53");
  assert.equal(validatePeriodKey("yearly", "2026"), "2026");

  assert.equal(daysInMonth(2024, 2), 29);
  assert.equal(daysInMonth(2026, 2), 28);
  assert.equal(datesInMonth("2024-02").length, 29);
  assert.equal(datesInMonth("2026-02").length, 28);
  assert.ok(overlappingIsoWeeksForMonth("2024-02").includes("2024-W09"));
  assert.deepEqual(overlappingIsoWeeksForMonth("2026-12").slice(-1), ["2026-W53"]);
  assert.equal(shiftMonthKey("2026-12", 1), "2027-01");
  assert.equal(shiftYearKey("2026", 1), "2027");
});

test("legacy pre-Wave-5 SQLite schema migrates CHECK constraints idempotently preserving all rows", () => {
  const legacyDb = new DatabaseSync(":memory:");
  legacyDb.exec("PRAGMA foreign_keys = ON");
  legacyDb.exec(`
CREATE TABLE users (id TEXT PRIMARY KEY);
INSERT INTO users (id) VALUES ('u-legacy');
CREATE TABLE recap_documents (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  period_kind TEXT NOT NULL CHECK (period_kind IN ('daily', 'weekly', 'monthly', 'custom')),
  period_key TEXT NOT NULL,
  time_zone TEXT NOT NULL,
  cutover_hour INTEGER NOT NULL,
  scope_json TEXT NOT NULL,
  coverage_json TEXT NOT NULL,
  executor_json TEXT NOT NULL,
  generated_markdown TEXT NOT NULL,
  notes_markdown TEXT NOT NULL,
  full_markdown TEXT NOT NULL,
  revision INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ready', 'partial', 'empty')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, period_kind, period_key)
);
CREATE TABLE recap_revisions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  period_kind TEXT NOT NULL CHECK (period_kind IN ('daily', 'weekly', 'monthly', 'custom')),
  period_key TEXT NOT NULL,
  revision INTEGER NOT NULL,
  previous_markdown TEXT NOT NULL,
  next_markdown TEXT NOT NULL,
  reason TEXT NOT NULL,
  executor_json TEXT NOT NULL,
  coverage_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (user_id, period_kind, period_key, revision)
);
CREATE TABLE recap_runs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  period_kind TEXT NOT NULL CHECK (period_kind IN ('daily', 'weekly', 'monthly', 'custom')),
  period_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'partial', 'failed', 'unknown')),
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  error TEXT,
  session_id TEXT,
  cache_hits INTEGER NOT NULL DEFAULT 0,
  cache_misses INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE recap_schedules (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0,
  cadence TEXT NOT NULL DEFAULT 'daily' CHECK (cadence IN ('daily', 'weekdays')),
  hour INTEGER NOT NULL DEFAULT 22,
  minute INTEGER NOT NULL DEFAULT 0,
  time_zone TEXT NOT NULL DEFAULT 'UTC',
  catch_up_missed INTEGER NOT NULL DEFAULT 1,
  next_run_at INTEGER,
  last_run_at INTEGER,
  last_period_key TEXT,
  last_status TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE recap_schedule_claims (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  period_kind TEXT NOT NULL CHECK (period_kind IN ('daily', 'weekly', 'monthly', 'custom')),
  period_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'partial', 'failed', 'unknown')),
  run_id TEXT,
  trigger TEXT NOT NULL CHECK (trigger IN ('scheduled', 'catch_up', 'manual', 'backfill')),
  claimed_at INTEGER NOT NULL,
  finished_at INTEGER,
  error TEXT,
  PRIMARY KEY (user_id, period_kind, period_key)
);
INSERT INTO recap_documents VALUES ('u-legacy','daily','2026-06-01','UTC',0,'{}','{}','{}','gen','note','full',1,'ready',100,100);
INSERT INTO recap_revisions VALUES ('r1','u-legacy','daily','2026-06-01',1,'','full','generate','{}','{}',100);
INSERT INTO recap_runs VALUES ('run1','u-legacy','daily','2026-06-01','succeeded',100,120,NULL,NULL,0,1);
INSERT INTO recap_schedules VALUES ('u-legacy',1,'daily',21,30,'UTC',1,500,NULL,NULL,NULL,100);
INSERT INTO recap_schedule_claims VALUES ('u-legacy','daily','2026-06-01','succeeded','run1','scheduled',100,120,NULL);
`);

  // Verify pre-migration DB rejects 'yearly'
  assert.throws(() => {
    legacyDb.prepare(
      "INSERT INTO recap_documents VALUES ('u-legacy','yearly','2026','UTC',0,'{}','{}','{}','g','n','f',1,'ready',1,1)",
    ).run();
  }, /CHECK constraint/i);

  ensureRecapSchema(legacyDb);
  ensureRecapScheduleSchema(legacyDb);
  // Idempotent second invocation
  ensureRecapSchema(legacyDb);
  ensureRecapScheduleSchema(legacyDb);

  assert.equal((legacyDb.prepare("SELECT COUNT(*) AS c FROM recap_documents").get() as { c: number }).c, 1);
  assert.equal((legacyDb.prepare("SELECT COUNT(*) AS c FROM recap_revisions").get() as { c: number }).c, 1);
  assert.equal((legacyDb.prepare("SELECT COUNT(*) AS c FROM recap_runs").get() as { c: number }).c, 1);
  assert.equal((legacyDb.prepare("SELECT COUNT(*) AS c FROM recap_schedule_claims").get() as { c: number }).c, 1);
  const sched = legacyDb.prepare("SELECT hour, minute, weekly_enabled FROM recap_schedules WHERE user_id = 'u-legacy'").get() as {
    hour: number; minute: number; weekly_enabled: number;
  };
  assert.deepEqual({ ...sched }, { hour: 21, minute: 30, weekly_enabled: 0 });

  // Verify 'yearly' now succeeds on all 4 constrained tables
  legacyDb.prepare(
    "INSERT INTO recap_documents VALUES ('u-legacy','yearly','2026','UTC',0,'{}','{}','{}','g','n','f',1,'ready',1,1)",
  ).run();
  legacyDb.prepare(
    "INSERT INTO recap_revisions VALUES ('r2','u-legacy','yearly','2026',1,'','f','generate','{}','{}',1)",
  ).run();
  legacyDb.prepare(
    "INSERT INTO recap_runs VALUES ('run2','u-legacy','yearly','2026','succeeded',1,2,NULL,NULL,0,0,NULL)",
  ).run();
  legacyDb.prepare(
    "INSERT INTO recap_schedule_claims VALUES ('u-legacy','yearly','2026','succeeded','run2','scheduled',1,2,NULL)",
  ).run();
  assert.deepEqual(legacyDb.prepare("PRAGMA foreign_key_check").all(), []);
  legacyDb.close();
});

test("pyramid synthesis rolls up daily -> weekly -> monthly -> yearly without reading raw transcripts, mirrors yearly, and preserves notes", async () => {
  assert.equal(isMirrorablePeriodKind("yearly"), true);
  saveRecapMirrorConfig(alice.id, { enabled: true, rootDir: mirrorDir }, hubSqlite);
  saveRecapSettings(alice.id, { timeZone: "UTC", cutoverHour: 0, cliHostId: hostLocal.id }, hubSqlite);

  // Seed all 7 days of 2026-W27 (2026-06-29..2026-07-05)
  for (const d of datesInIsoWeek("2026-W27")) {
    seedChildDoc(alice.id, "daily", d, "ready", 2);
  }
  const readerCalls = { listCalls: 0, readCalls: 0 };
  const reader = makeFakeReader({}, {}, readerCalls);
  const captured: RecapSynthesisInput[] = [];
  const executor = makeFakeExecutor(captured);
  const fixedNow = () => Date.parse("2027-01-10T12:00:00Z");

  // Weekly rollup from existing dailies
  const weeklyRes = await generateRollupRecap(
    alice.id,
    "weekly",
    "2026-W27",
    { missingStrategy: "disclose_gaps" },
    { database: hubSqlite, collectorDeps: { reader }, executor, now: fixedNow },
  );
  assert.equal(weeklyRes.outcome, "succeeded");
  assert.equal(weeklyRes.document?.status, "ready");
  assert.equal(weeklyRes.document?.coverage.breakdown.totalSessions, 14);
  assert.equal(readerCalls.listCalls, 0);
  assert.equal(readerCalls.readCalls, 0);
  assert.equal(captured.at(-1)?.childRecaps?.length, 7);
  assert.match(weeklyRes.document?.fullMarkdown ?? "", /childPeriods: \[.*2026-06-29/);

  // Seed all overlapping weeks of 2026-02 (non-leap) and all 12 months of 2026
  for (const wk of overlappingIsoWeeksForMonth("2026-02")) {
    seedChildDoc(alice.id, "weekly", wk, "ready", 1);
  }
  const monthlyRes = await generateRollupRecap(
    alice.id,
    "monthly",
    "2026-02",
    { missingStrategy: "disclose_gaps" },
    { database: hubSqlite, collectorDeps: { reader }, executor, now: fixedNow },
  );
  assert.equal(monthlyRes.outcome, "succeeded");
  assert.equal(readerCalls.listCalls, 0);
  assert.equal(readerCalls.readCalls, 0);
  assert.equal(monthlyRes.gaps.allChildren.length, overlappingIsoWeeksForMonth("2026-02").length);

  for (let m = 1; m <= 12; m += 1) {
    const mk = `2026-${String(m).padStart(2, "0")}`;
    if (!getRecapDocument(alice.id, "monthly", mk, hubSqlite)) {
      seedChildDoc(alice.id, "monthly", mk, "ready", 3);
    }
  }
  const yearlyRes = await generateRollupRecap(
    alice.id,
    "yearly",
    "2026",
    { missingStrategy: "disclose_gaps" },
    { database: hubSqlite, collectorDeps: { reader }, executor, now: fixedNow },
  );
  assert.equal(yearlyRes.outcome, "succeeded");
  assert.equal(yearlyRes.document?.periodKind, "yearly");
  assert.equal(yearlyRes.mirrorStatus?.status, "synced");
  assert.equal(yearlyRes.mirrorStatus?.relativePath, "yearly/2026.md");
  const mirrorPath = path.join(mirrorDir, "yearly", "2026.md");
  assert.equal(fs.existsSync(mirrorPath), true);
  assert.equal(readerCalls.listCalls, 0);
  assert.equal(readerCalls.readCalls, 0);
  assert.equal(captured.at(-1)?.childRecaps?.length, 12);

  // HTTP flow: save notes, regenerate yearly, verify notes preserved + revision diff + cross-user 404
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const cookieHeader = String(req.headers.cookie ?? "");
    const cookies: Record<string, string> = {};
    for (const part of cookieHeader.split(";")) {
      const eq = part.indexOf("=");
      if (eq > 0) cookies[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
    }
    req.cookies = cookies;
    next();
  });
  app.use("/api/recap", createRecapRouter({ database: hubSqlite, collectorDeps: { reader }, executor, now: fixedNow }));
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  try {
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}/api/recap`;

    const noteResp = await fetch(`${base}/documents/yearly/2026/notes`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: cookieFor(alice.id) },
      body: JSON.stringify({ notesMarkdown: "Annual reflection kept across rollups." }),
    });
    assert.equal(noteResp.status, 200);

    const regenResp = await fetch(`${base}/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieFor(alice.id) },
      body: JSON.stringify({ periodKind: "yearly", periodKey: "2026", missingStrategy: "disclose_gaps" }),
    });
    assert.equal(regenResp.status, 200);
    const regenBody = (await regenResp.json()) as { document: { notesMarkdown: string; revision: number } };
    assert.equal(regenBody.document.notesMarkdown, "Annual reflection kept across rollups.");
    assert.equal(regenBody.document.revision, 3);

    const revResp = await fetch(`${base}/documents/yearly/2026/revisions`, {
      headers: { Cookie: cookieFor(alice.id) },
    });
    assert.equal(revResp.status, 200);
    const revBody = (await revResp.json()) as { revisions: Array<{ revision: number; diff: { added: number } }> };
    assert.equal(revBody.revisions.length, 3);

    // Cross-user isolation: Bob gets 404 on Alice's yearly recap
    const bobDoc = await fetch(`${base}/documents/yearly/2026`, { headers: { Cookie: cookieFor(bob.id) } });
    assert.equal(bobDoc.status, 404);
    const bobRev = await fetch(`${base}/documents/yearly/2026/revisions`, { headers: { Cookie: cookieFor(bob.id) } });
    assert.equal(bobRev.status, 404);
    const bobGaps = await fetch(`${base}/rollups/yearly/2026/gaps`, { headers: { Cookie: cookieFor(bob.id) } });
    assert.equal(bobGaps.status, 200);
    const bobGapsBody = (await bobGaps.json()) as { gaps: { presentChildren: string[]; missingChildren: string[] } };
    assert.equal(bobGapsBody.gaps.presentChildren.length, 0);
    assert.equal(bobGapsBody.gaps.missingChildren.length, 12);

    // HTTP PUT/GET /api/recap/schedule round-trips weekly/monthly/yearly rollup toggles
    const schedPut = await fetch(`${base}/schedule`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: cookieFor(alice.id) },
      body: JSON.stringify({
        weeklyEnabled: true, weeklyWeekday: 0, weeklyHour: 21, weeklyMinute: 30,
        monthlyEnabled: true, monthlyEndOfMonth: true, monthlyHour: 22, monthlyMinute: 0,
        yearlyEnabled: true, yearlyMonth: 12, yearlyDay: 28, yearlyHour: 23, yearlyMinute: 0,
      }),
    });
    assert.equal(schedPut.status, 200);
    const schedGet = (await (await fetch(`${base}/schedule`, { headers: { Cookie: cookieFor(alice.id) } })).json()) as {
      schedule: { weeklyEnabled: boolean; weeklyWeekday: number; monthlyEndOfMonth: boolean; yearlyEnabled: boolean; yearlyMonth: number; yearlyDay: number };
    };
    assert.equal(schedGet.schedule.weeklyEnabled, true);
    assert.equal(schedGet.schedule.weeklyWeekday, 0);
    assert.equal(schedGet.schedule.monthlyEndOfMonth, true);
    assert.equal(schedGet.schedule.yearlyEnabled, true);
    assert.equal(schedGet.schedule.yearlyMonth, 12);
    assert.equal(schedGet.schedule.yearlyDay, 28);
  } finally {
    server.close();
  }
});

test("gap detection separates elapsed vs future children and supports disclose_gaps vs backfill_first", async () => {
  const weekKey = "2026-W30"; // Mon 2026-07-20 .. Sun 2026-07-26
  // Pretend today is Wed 2026-07-22
  const nowMidWeek = () => Date.parse("2026-07-22T18:00:00Z");
  seedChildDoc(alice.id, "daily", "2026-07-20", "ready", 1);

  const counter = { listCalls: 0, readCalls: 0 };
  const sessId = "sess-2026-07-21";
  recordSovrelSessionTouch({
    userId: alice.id, provider: "codex", hostId: hostLocal.id, nativeId: sessId,
    sourceKind: "cli", at: Date.parse("2026-07-21T10:00:00Z"),
  }, hubSqlite);
  const reader = makeFakeReader(
    { [hostLocal.id]: [{ id: sessId, nativeId: sessId, hostId: hostLocal.id, provider: "codex", backend: "codex-rpc", title: "Tue work", preview: "Tue work", cwd: "/repo", status: "idle", updatedAt: Date.parse("2026-07-21T10:00:00Z"), createdAt: Date.parse("2026-07-21T09:50:00Z"), model: "m", readOnly: true }] },
    { [sessId]: [{ id: "t1", status: "completed", startedAt: Date.parse("2026-07-21T10:00:00Z"), completedAt: Date.parse("2026-07-21T10:01:00Z"), timestampApproximate: false, items: [{ role: "user", type: "message", text: "Fix rollup" }, { role: "assistant", type: "message", text: "Done" }] }] },
    counter,
  );
  const captured: RecapSynthesisInput[] = [];
  const executor = makeFakeExecutor(captured);

  const gaps = inspectMissingChildPeriods(alice.id, "weekly", weekKey, { database: hubSqlite, now: nowMidWeek });
  assert.deepEqual(gaps.presentChildren, ["2026-07-20"]);
  assert.deepEqual(gaps.elapsedMissingChildren, ["2026-07-21", "2026-07-22"]);
  assert.deepEqual(gaps.futureChildren, ["2026-07-23", "2026-07-24", "2026-07-25", "2026-07-26"]);

  // disclose_gaps does NOT backfill missing days and explicitly discloses them
  const discloseRes = await generateRollupRecap(
    alice.id, "weekly", weekKey, { missingStrategy: "disclose_gaps" },
    { database: hubSqlite, collectorDeps: { reader }, executor, now: nowMidWeek },
  );
  assert.equal(discloseRes.outcome, "partial");
  assert.equal(discloseRes.backfilledChildren.length, 0);
  assert.equal(counter.listCalls, 0);
  assert.match(discloseRes.document?.generatedMarkdown ?? "", /2026-07-21/);
  assert.match(discloseRes.document?.fullMarkdown ?? "", /missingChildPeriods: \[.*2026-07-21/);

  // backfill_first generates missing elapsed days (07-21, 07-22) and leaves future days untouched
  const backfillRes = await generateRollupRecap(
    alice.id, "weekly", weekKey, { missingStrategy: "backfill_first" },
    { database: hubSqlite, collectorDeps: { reader }, executor, now: nowMidWeek },
  );
  assert.deepEqual(backfillRes.backfilledChildren, ["2026-07-21", "2026-07-22"]);
  assert.ok(getRecapDocument(alice.id, "daily", "2026-07-21", hubSqlite));
  assert.ok(getRecapDocument(alice.id, "daily", "2026-07-22", hubSqlite));
  assert.equal(getRecapDocument(alice.id, "daily", "2026-07-23", hubSqlite), null);
});

test("backfillRecap composes direct-model executor (#577) and auto-mirrors saved document", async () => {
  saveRecapSettings(
    alice.id,
    {
      executorKind: "direct-model",
      directModel: { endpointId: "ep-1", microModel: "m1", synthesisModel: "m2" },
    },
    hubSqlite,
  );
  seedChildDoc(alice.id, "daily", "2026-08-05", "partial", 1);
  const directCaptured: RecapSynthesisInput[] = [];
  const directExec = makeFakeExecutor(directCaptured, "direct-model");
  const counter = { listCalls: 0, readCalls: 0 };
  const reader = makeFakeReader({}, {}, counter);

  const res = await backfillRecap(alice.id, "daily", "2026-08-05", {
    database: hubSqlite,
    collectorDeps: { reader },
    directModelExecutor: directExec,
    now: () => Date.parse("2026-08-06T01:00:00Z"),
  });
  assert.equal(res.document?.periodKey, "2026-08-05");
  assert.equal(res.mirrorStatus?.status, "synced");
  assert.equal(res.mirrorStatus?.relativePath, "daily/2026/2026-08-05.md");
  assert.equal(fs.existsSync(path.join(mirrorDir, "daily", "2026", "2026-08-05.md")), true);

  // Restore cli-agent setting for subsequent tests
  saveRecapSettings(alice.id, { executorKind: "cli-agent" }, hubSqlite);
});

test("periodic auto-rollup scheduler triggers weekly/monthly/yearly independently, deduplicates claims, and recovers running -> unknown", async () => {
  const saveMs = Date.parse("2026-12-27T12:00:00Z"); // Sunday
  const saved = saveRecapSchedule(
    bob.id,
    {
      enabled: false,
      timeZone: "UTC",
      catchUpMissed: true,
      weeklyEnabled: true,
      weeklyWeekday: 1, // Mon 09:00 -> triggers 2026-W52
      weeklyHour: 9,
      weeklyMinute: 0,
      monthlyEnabled: true,
      monthlyDay: 1, // 1st 09:00 -> triggers 2026-12
      monthlyEndOfMonth: false,
      monthlyHour: 9,
      monthlyMinute: 0,
      yearlyEnabled: true,
      yearlyMonth: 1, // Jan 1 09:00 -> triggers 2026
      yearlyDay: 1,
      yearlyHour: 9,
      yearlyMinute: 0,
    },
    hubSqlite,
    saveMs,
  );
  assert.equal(saved.enabled, false);
  assert.equal(saved.weeklyEnabled, true);
  assert.equal(saved.monthlyEnabled, true);
  assert.equal(saved.yearlyEnabled, true);

  const triggered: Array<{ kind: string; key: string }> = [];
  const tickMs = Date.parse("2027-01-04T09:05:00Z"); // Mon Jan 4 -> weekly (2026-W53), monthly (2026-12), yearly (2026) due!
  const results = await tickRecapScheduler({
    userId: bob.id,
    nowMs: tickMs,
    database: hubSqlite,
    generateRollupFn: async (_uid, kind, key) => {
      triggered.push({ kind, key });
      return {
        outcome: "succeeded",
        run: {
          id: `run-${kind}-${key}`,
          userId: bob.id,
          periodKind: kind,
          periodKey: key,
          status: "succeeded",
          startedAt: tickMs,
          finishedAt: tickMs,
          error: null,
          sessionId: null,
          cacheHits: 0,
          cacheMisses: 0,
        },
      };
    },
  });
  assert.ok(triggered.some((t) => t.kind === "weekly" && t.key === "2026-W52"));
  assert.ok(triggered.some((t) => t.kind === "weekly" && t.key === "2026-W53"));
  assert.ok(triggered.some((t) => t.kind === "monthly" && t.key === "2026-12"));
  assert.ok(triggered.some((t) => t.kind === "yearly" && t.key === "2026"));
  assert.ok(results.every((r) => r.outcome === "succeeded"));

  // Replay attempt is safely deduped via durable claim
  assert.equal(claimRecapSchedulePeriod(bob.id, "yearly", "2026", "scheduled", hubSqlite, tickMs), false);

  // Startup recovery flips interrupted 'running' yearly claim -> 'unknown' without replay
  assert.equal(claimRecapSchedulePeriod(bob.id, "yearly", "2027", "scheduled", hubSqlite, tickMs), true);
  hubSqlite.prepare("UPDATE recap_schedules SET yearly_last_status = 'running' WHERE user_id = ?").run(bob.id);
  const recovered = recoverInterruptedRecapClaims(hubSqlite, tickMs + 1000);
  assert.equal(recovered, 1);
  const claim2027 = listRecapScheduleClaims(bob.id, { limit: 20 }, hubSqlite).find(
    (c) => c.periodKind === "yearly" && c.periodKey === "2027",
  );
  assert.equal(claim2027?.status, "unknown");
  assert.equal(getRecapSchedule(bob.id, hubSqlite).yearlyLastStatus, "unknown");
});
