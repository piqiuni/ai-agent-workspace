import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "recap-schedule-backfill-test-"));
const dataDir = path.join(tmpRoot, "data");
fs.mkdirSync(dataDir, { recursive: true });
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "recap-schedule-backfill-test-secret-123456";
process.env.SOVREL_DISABLE_SCHEDULER = "1";

const { db: hubSqlite } = await import("../src/db/core.js");
const db = await import("../src/db.js");
const auth = await import("../src/auth.js");
const { ensureMeetingsSchema } = await import("../src/meetings/store.js");
const { ensureModelGatewayChatSchema } = await import("../src/modelGateway/chat/schema.js");
const { ensureProvenanceSchema, recordSovrelSessionTouch } = await import("../src/sessions/provenance.js");
const { ensureRecapSchema } = await import("../src/recap/store.js");
const { formatRecapSessionLink } = await import("../src/recap/markdown.js");
const { createRecapRouter } = await import("../src/recap/router.js");
const {
  claimRecapSchedulePeriod,
  computeNextDailyRunAt,
  ensureRecapScheduleSchema,
  findMissedDailyPeriodKeys,
  getRecapSchedule,
  isRecapSchedulerActive,
  listRecapScheduleClaims,
  recoverInterruptedRecapClaims,
  saveRecapSchedule,
  startRecapScheduler,
  stopRecapScheduler,
  tickRecapScheduler,
} = await import("../src/recap/scheduler.js");
const { TranscriptReaderError } = await import("../src/sessions/transcriptReaderTypes.js");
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

const alice = db.createUser({
  id: "rsb-alice",
  username: "rsb-alice",
  passwordHash: auth.hashPassword("alice-pass-123"),
  role: "admin",
});
const bob = db.createUser({
  id: "rsb-bob",
  username: "rsb-bob",
  passwordHash: auth.hashPassword("bob-pass-456"),
  role: "member",
});

const hostLocal = db.insertHost(alice.id, "rsb-local", { name: "Local Dev", kind: "local", enabled: true });
const hostRemote = db.insertHost(alice.id, "rsb-remote", { name: "Studio SSH", kind: "ssh", enabled: true });

function cookieFor(userId: string): string {
  return `ch_session=${encodeURIComponent(auth.createSessionToken(userId))}`;
}

function makeSummary(hostId: string, id: string, title: string, updatedIso: string): UnifiedSessionSummary {
  return {
    id,
    nativeId: id,
    hostId,
    provider: "codex",
    backend: "codex-rpc",
    title,
    preview: title,
    cwd: "/repo/sovrel",
    status: "idle",
    updatedAt: Date.parse(updatedIso),
    createdAt: Date.parse(updatedIso) - 60_000,
    model: "test-model",
    readOnly: true,
  };
}

function makeTurns(tsIso: string, ask: string, answer: string): UnifiedTranscriptReadResult["turns"] {
  const ts = Date.parse(tsIso);
  return [{
    id: `turn-${ts}`,
    status: "completed",
    startedAt: ts,
    completedAt: ts + 10_000,
    timestampApproximate: false,
    items: [
      { role: "user", type: "message", text: ask },
      { role: "assistant", type: "message", text: answer },
    ],
  }];
}

async function startServer(router: express.Router) {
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
  app.use("/api/recap", router);
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("computeNextDailyRunAt handles daily, weekdays, IANA TZ, and DST spring-forward/fall-back", () => {
  // Disabled returns null
  assert.equal(
    computeNextDailyRunAt({ enabled: false, cadence: "daily", hour: 22, minute: 0, timeZone: "UTC" }, Date.parse("2026-07-10T10:00:00Z")),
    null,
  );
  // Weekdays: Friday 23:00Z -> Monday 22:00Z
  const nextWeekday = computeNextDailyRunAt(
    { enabled: true, cadence: "weekdays", hour: 22, minute: 0, timeZone: "UTC" },
    Date.parse("2026-07-10T23:00:00Z"), // Friday
  );
  assert.equal(new Date(nextWeekday!).toISOString(), "2026-07-13T22:00:00.000Z"); // Monday

  // Asia/Shanghai (UTC+8): 22:00 CST = 14:00Z
  const shanghaiNext = computeNextDailyRunAt(
    { enabled: true, cadence: "daily", hour: 22, minute: 30, timeZone: "Asia/Shanghai" },
    Date.parse("2026-07-10T10:00:00Z"),
  );
  assert.equal(new Date(shanghaiNext!).toISOString(), "2026-07-10T14:30:00.000Z");

  // DST spring-forward: America/New_York 2026-03-08 02:30 doesn't exist -> shifts to 03:00 EDT (07:00Z)
  const springForward = computeNextDailyRunAt(
    { enabled: true, cadence: "daily", hour: 2, minute: 30, timeZone: "America/New_York" },
    Date.parse("2026-03-08T06:00:00Z"), // 01:00 EST
  );
  assert.equal(new Date(springForward!).toISOString(), "2026-03-08T07:00:00.000Z");

  // DST fall-back: America/New_York 2026-11-01 01:30 occurs twice -> picks first occurrence (EDT, 05:30Z)
  const fallBack = computeNextDailyRunAt(
    { enabled: true, cadence: "daily", hour: 1, minute: 30, timeZone: "America/New_York" },
    Date.parse("2026-11-01T04:00:00Z"), // 00:00 EDT
  );
  assert.equal(new Date(fallBack!).toISOString(), "2026-11-01T05:30:00.000Z");

  // Scheduler timer stays disabled when SOVREL_DISABLE_SCHEDULER=1
  startRecapScheduler();
  assert.equal(isRecapSchedulerActive(), false);
});

test("scheduler coalesces missed periods, bounds lookback, prevents duplicates, and recovers interrupted claims as unknown without replay", async () => {
  const user = db.createUser({
    id: "rsb-sched-user",
    username: "rsb-sched-user",
    passwordHash: auth.hashPassword("sched-pass-123"),
    role: "member",
  });
  const baseNow = Date.parse("2026-07-10T10:00:00Z");
  const saved = saveRecapSchedule(
    user.id,
    { enabled: true, cadence: "daily", hour: 22, minute: 0, timeZone: "UTC", catchUpMissed: true },
    hubSqlite,
    baseNow,
  );
  assert.equal(new Date(saved.nextRunAt!).toISOString(), "2026-07-10T22:00:00.000Z");

  // Sleep 12 days -> lookback bounded to max 7 days
  const twelveDaysLater = Date.parse("2026-07-22T09:00:00Z");
  const bounded = findMissedDailyPeriodKeys(saved, twelveDaysLater, { database: hubSqlite });
  assert.equal(bounded.length, 7);
  assert.equal(bounded[0], "2026-07-15");
  assert.equal(bounded[6], "2026-07-21");

  // Sleep 3.5 days: missed 2026-07-10, 2026-07-11, 2026-07-12
  const wakeNow = Date.parse("2026-07-13T09:00:00Z");
  const invoked: Array<{ periodKey: string; trigger: string }> = [];
  const fakeGen = async (uid: string, periodKey: string, trigger: "scheduled" | "catch_up") => {
    invoked.push({ periodKey, trigger });
    return {
      outcome: "succeeded" as const,
      run: {
        id: `run-${periodKey}`,
        userId: uid,
        periodKind: "daily" as const,
        periodKey,
        status: "succeeded" as const,
        startedAt: wakeNow,
        finishedAt: wakeNow,
        error: null,
        sessionId: null,
        cacheHits: 0,
        cacheMisses: 1,
      },
      document: null,
    };
  };

  // Pre-claim 2026-07-11 as running (simulate crash mid-run!)
  assert.equal(claimRecapSchedulePeriod(user.id, "daily", "2026-07-11", "scheduled", hubSqlite, baseNow), true);
  // Duplicate claim attempt must return false
  assert.equal(claimRecapSchedulePeriod(user.id, "daily", "2026-07-11", "catch_up", hubSqlite, wakeNow), false);
  hubSqlite.prepare("UPDATE recap_schedules SET last_status = 'running' WHERE user_id = ?").run(user.id);

  // Startup recovery flips running claim & schedule status to unknown (never replayed!)
  const recoveredCount = recoverInterruptedRecapClaims(hubSqlite, wakeNow - 1000);
  assert.equal(recoveredCount, 1);
  const afterRecover = getRecapSchedule(user.id, hubSqlite);
  assert.equal(afterRecover.lastStatus, "unknown");
  const claim11 = listRecapScheduleClaims(user.id, { limit: 10 }, hubSqlite).find((c) => c.periodKey === "2026-07-11");
  assert.equal(claim11?.status, "unknown");
  assert.equal(claim11?.error, "interrupted_by_restart");

  // Wake tick coalesces and skips 2026-07-11 (unknown), runs 2026-07-10 & 2026-07-12 once each
  const tick1 = await tickRecapScheduler({ nowMs: wakeNow, userId: user.id, database: hubSqlite, generateFn: fakeGen });
  assert.deepEqual(
    invoked,
    [
      { periodKey: "2026-07-10", trigger: "catch_up" },
      { periodKey: "2026-07-12", trigger: "catch_up" },
    ],
  );
  assert.equal(tick1.length, 2);

  // Repeating the tick at wakeNow produces zero duplicate executions
  invoked.length = 0;
  const tick2 = await tickRecapScheduler({ nowMs: wakeNow + 5000, userId: user.id, database: hubSqlite, generateFn: fakeGen });
  assert.deepEqual(tick2, []);
  assert.deepEqual(invoked, []);

  // catchUpMissed=false skips stale missed slot and advances nextRunAt cleanly
  const noCatch = saveRecapSchedule(
    user.id,
    { enabled: true, cadence: "daily", hour: 22, minute: 0, timeZone: "UTC", catchUpMissed: false },
    hubSqlite,
    Date.parse("2026-07-14T10:00:00Z"),
  );
  assert.equal(new Date(noCatch.nextRunAt!).toISOString(), "2026-07-14T22:00:00.000Z");
  const skipTick = await tickRecapScheduler({
    nowMs: Date.parse("2026-07-16T10:00:00Z"), // missed 2026-07-14 & 2026-07-15
    userId: user.id,
    database: hubSqlite,
    generateFn: fakeGen,
  });
  assert.deepEqual(skipTick, []);
  assert.deepEqual(invoked, []);
  assert.equal(new Date(getRecapSchedule(user.id, hubSqlite).nextRunAt!).toISOString(), "2026-07-16T22:00:00.000Z");
});

test("HTTP end-to-end: on-time trigger with offline host produces partial recap, online recovery enables incremental cached backfill preserving notes and diff", async () => {
  const sLocal = makeSummary(hostLocal.id, "loc-1", "Local Refactor", "2026-07-20T11:00:00Z");
  const sRemote = makeSummary(hostRemote.id, "rem-1", "Remote GPU Fix", "2026-07-20T14:00:00Z");
  recordSovrelSessionTouch({ userId: alice.id, hostId: hostLocal.id, provider: "codex", nativeId: "loc-1", sourceKind: "cli" }, hubSqlite);
  recordSovrelSessionTouch({ userId: alice.id, hostId: hostRemote.id, provider: "codex", nativeId: "rem-1", sourceKind: "cli" }, hubSqlite);

  let clockMs = Date.parse("2026-07-20T10:00:00Z");
  let remoteOnline = false;
  let synthMode: "ok" | "unknown" = "ok";
  let synthSeq = 0;
  const microCalls: string[] = [];

  const reader: UnifiedTranscriptReader = {
    async listSessions(_userId: string, options: UnifiedListOptions) {
      if (options.hostId === hostRemote.id) {
        if (!remoteOnline) throw new TranscriptReaderError("host_offline", "ssh host offline", 409);
        return { hostId: hostRemote.id, sessions: [sRemote], warnings: [], truncated: false };
      }
      return { hostId: hostLocal.id, sessions: [sLocal], warnings: [], truncated: false };
    },
    async readSession(_userId: string, options: UnifiedReadOptions): Promise<UnifiedTranscriptReadResult> {
      const isRemote = options.hostId === hostRemote.id;
      const sum = isRemote ? sRemote : sLocal;
      return {
        hostId: options.hostId,
        sessionId: options.sessionId,
        nativeId: sum.nativeId,
        provider: sum.provider,
        backend: sum.backend,
        title: sum.title,
        preview: sum.preview,
        status: "idle",
        cwd: "sovrel",
        updatedAt: sum.updatedAt,
        createdAt: sum.createdAt,
        readOnly: true,
        turns: isRemote
          ? makeTurns("2026-07-20T14:00:00Z", "Fix CUDA init", "Patched device check.")
          : makeTurns("2026-07-20T11:00:00Z", "Refactor store", "Split types cleanly."),
        warnings: [],
        truncated: false,
        hasOlder: false,
        redacted: true,
      };
    },
  };

  const executor: RecapExecutor = {
    async summarizeSessionMicro(input): Promise<RecapMicroSummary> {
      microCalls.push(input.session.sessionId);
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
        summary: `Micro for ${input.session.sessionId}`,
        keyActions: ["done"],
        topics: ["test"],
        openLoops: [],
        cwdLabel: input.session.cwdLabel,
        timestampApproximate: false,
      };
    },
    async synthesizeRecap(input: RecapSynthesisInput) {
      synthSeq += 1;
      if (synthMode === "unknown") {
        return {
          markdown: "",
          executor: { kind: "cli-agent", hostId: hostLocal.id, provider: "codex", model: null, effort: null, readOnly: true, sessionId: `s-${synthSeq}` },
          sessionId: `s-${synthSeq}`,
          outcome: "unknown" as const,
          error: "backfill timed out",
        };
      }
      const lines = input.microSummaries.map((m) => `- ${formatRecapSessionLink(m.title, m.identityKey)}`);
      return {
        markdown: `## Recap Rev ${synthSeq}\n\n${lines.join("\n")}`,
        executor: { kind: "cli-agent", hostId: hostLocal.id, provider: "codex", model: null, effort: null, readOnly: true, sessionId: `s-${synthSeq}` },
        sessionId: `s-${synthSeq}`,
        outcome: "succeeded" as const,
      };
    },
  };

  const server = await startServer(
    createRecapRouter({
      database: hubSqlite,
      collectorDeps: { database: hubSqlite, reader, autoBackfill: false },
      executor,
      now: () => clockMs,
      checkHostOnline: (_uid, hostId) => (hostId === hostRemote.id ? remoteOnline : true),
    }),
  );

  try {
    const aliceCookie = cookieFor(alice.id);
    const bobCookie = cookieFor(bob.id);

    // 1. Configure daily 22:00 UTC schedule
    const putRes = await fetch(`${server.baseUrl}/api/recap/schedule`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: aliceCookie },
      body: JSON.stringify({
        enabled: true,
        cadence: "daily",
        hour: 22,
        minute: 0,
        timeZone: "UTC",
        catchUpMissed: true,
      }),
    });
    assert.equal(putRes.status, 200);
    const putBody = await putRes.json();
    assert.equal(new Date(putBody.schedule.nextRunAt).toISOString(), "2026-07-20T22:00:00.000Z");

    // Bob cannot see Alice's schedule
    const bobSched = await (await fetch(`${server.baseUrl}/api/recap/schedule`, { headers: { Cookie: bobCookie } })).json();
    assert.equal(bobSched.schedule.enabled, false);
    assert.deepEqual(bobSched.claims, []);

    // 2. Advance clock to 22:00:30Z with remote offline -> on-time trigger produces partial recap
    clockMs = Date.parse("2026-07-20T22:00:30Z");
    const tickRes = await fetch(`${server.baseUrl}/api/recap/schedule/tick`, {
      method: "POST",
      headers: { Cookie: aliceCookie },
    });
    assert.equal(tickRes.status, 200);
    const tickBody = await tickRes.json();
    assert.equal(tickBody.results.length, 1);
    assert.equal(tickBody.results[0].trigger, "scheduled");
    assert.equal(tickBody.results[0].outcome, "partial");
    assert.deepEqual(microCalls, ["loc-1"]);

    // Repeating tick immediately does NOT re-run 2026-07-20
    const dupTick = await (
      await fetch(`${server.baseUrl}/api/recap/schedule/tick`, { method: "POST", headers: { Cookie: aliceCookie } })
    ).json();
    assert.deepEqual(dupTick.results, []);

    // 3. Add personal note outside managed markers
    const noteRes = await fetch(`${server.baseUrl}/api/recap/documents/daily/2026-07-20/notes`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: aliceCookie },
      body: JSON.stringify({ notesMarkdown: "Keep this personal takeaway intact." }),
    });
    assert.equal(noteRes.status, 200);

    // 4. While remote is still offline -> no backfill candidates
    const candOffline = await (
      await fetch(`${server.baseUrl}/api/recap/backfill/candidates`, { headers: { Cookie: aliceCookie } })
    ).json();
    assert.deepEqual(candOffline.candidates, []);

    // 5. Remote host comes back online -> candidate appears for Alice only
    remoteOnline = true;
    const candOnline = await (
      await fetch(`${server.baseUrl}/api/recap/backfill/candidates`, { headers: { Cookie: aliceCookie } })
    ).json();
    assert.equal(candOnline.candidates.length, 1);
    assert.equal(candOnline.candidates[0].periodKey, "2026-07-20");
    assert.deepEqual(candOnline.candidates[0].recoveredHosts.map((h: { hostId: string }) => h.hostId), [hostRemote.id]);

    const bobCand = await (
      await fetch(`${server.baseUrl}/api/recap/backfill/candidates`, { headers: { Cookie: bobCookie } })
    ).json();
    assert.deepEqual(bobCand.candidates, []);

    // Cross-user backfill refused with 404
    const bobBackfill = await fetch(`${server.baseUrl}/api/recap/documents/daily/2026-07-20/backfill`, {
      method: "POST",
      headers: { Cookie: bobCookie },
    });
    assert.equal(bobBackfill.status, 404);

    // 6. Unknown outcome during backfill caches ONLY newly recovered rem-1 (loc-1 hits cache),
    //    returns 502, and leaves existing partial document untouched
    synthMode = "unknown";
    microCalls.length = 0;
    const unknownBackfill = await fetch(`${server.baseUrl}/api/recap/documents/daily/2026-07-20/backfill`, {
      method: "POST",
      headers: { Cookie: aliceCookie },
    });
    assert.equal(unknownBackfill.status, 502);
    const unknownBody = await unknownBackfill.json();
    assert.equal(unknownBody.code, "operation_outcome_unknown");
    assert.equal(unknownBody.cacheHits, 1);
    assert.equal(unknownBody.cacheMisses, 1);
    assert.deepEqual(microCalls, ["rem-1"]);
    assert.equal(unknownBody.document.status, "partial");
    assert.equal(unknownBody.document.revision, 2);

    // 7. Subsequent successful one-click backfill reuses BOTH cached micro-summaries,
    //    promotes partial -> ready, preserves notes & records revision diff
    synthMode = "ok";
    microCalls.length = 0;
    const bfRes = await fetch(`${server.baseUrl}/api/recap/documents/daily/2026-07-20/backfill`, {
      method: "POST",
      headers: { Cookie: aliceCookie },
    });
    assert.equal(bfRes.status, 200);
    const bfBody = await bfRes.json();
    assert.equal(bfBody.outcome, "succeeded");
    assert.equal(bfBody.cacheHits, 2);
    assert.equal(bfBody.cacheMisses, 0);
    assert.deepEqual(microCalls, []);
    assert.deepEqual(bfBody.recoveredHostIds, [hostRemote.id]);
    assert.deepEqual(bfBody.stillMissingHostIds, []);
    assert.equal(bfBody.document.status, "ready");
    assert.equal(bfBody.document.revision, 3);
    assert.equal(bfBody.document.notesMarkdown, "Keep this personal takeaway intact.");
    assert.ok(bfBody.document.fullMarkdown.includes("Keep this personal takeaway intact."));
    assert.ok(bfBody.document.fullMarkdown.includes("Remote GPU Fix"));
    assert.ok(bfBody.document.fullMarkdown.includes("Local Refactor"));

    // Claim ledger updated to succeeded and backfill candidates now empty
    const aliceSchedAfter = await (
      await fetch(`${server.baseUrl}/api/recap/schedule`, { headers: { Cookie: aliceCookie } })
    ).json();
    assert.equal(aliceSchedAfter.claims[0].status, "succeeded");

    const candAfter = await (
      await fetch(`${server.baseUrl}/api/recap/backfill/candidates`, { headers: { Cookie: aliceCookie } })
    ).json();
    assert.deepEqual(candAfter.candidates, []);

    // Revision history captures reason='backfill' and line diff
    const revs = await (
      await fetch(`${server.baseUrl}/api/recap/documents/daily/2026-07-20/revisions`, { headers: { Cookie: aliceCookie } })
    ).json();
    assert.equal(revs.revisions[0].reason, "backfill");
    assert.ok(revs.revisions[0].diff.added > 0);
    assert.ok(revs.revisions[0].diff.removed > 0);
  } finally {
    await server.close();
  }
});
