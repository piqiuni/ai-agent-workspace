import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "recap-provenance-test-"));
const dataDir = path.join(tmpRoot, "data");
fs.mkdirSync(dataDir, { recursive: true });
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "recap-provenance-test-secret-key-987654";

const { db: hubSqlite } = await import("../src/db/core.js");
const db = await import("../src/db.js");
const auth = await import("../src/auth.js");
const { ensureMeetingsSchema } = await import("../src/meetings/store.js");
const { ensureModelGatewayChatSchema } = await import("../src/modelGateway/chat/schema.js");
const {
  backfillLegacyProvenance,
  classifySessionOrigin,
  DIRECT_MODEL_HOST_ID,
  ensureProvenanceSchema,
  getSessionProvenance,
  listSessionProvenance,
  markRecapSelfSession,
  recordSovrelSessionTouch,
} = await import("../src/sessions/provenance.js");
const {
  computeDayWindow,
  formatLocalDateKey,
  validateCutoverHour,
  validateTimeZone,
} = await import("../src/recap/timeWindow.js");
const { collectRecapWindow } = await import("../src/recap/collector.js");
const { createRecapPreviewRouter } = await import("../src/recap/previewRouter.js");
const { TranscriptReaderError } = await import("../src/sessions/transcriptReaderTypes.js");
const { DEFAULT_RECAP_SCOPE, RecapDomainError } = await import("../src/recap/types.js");
import type {
  UnifiedListOptions,
  UnifiedReadOptions,
  UnifiedSessionSummary,
  UnifiedTranscriptReader,
  UnifiedTranscriptReadResult,
} from "../src/sessions/transcriptReaderTypes.js";

test.after(() => {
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

const SYNTH_SK = "sk-" + "recapTestSecretValue1234567890";
const SYNTH_HOME = "/Users/" + "alice/private-repo/src/index.ts";

const alice = db.createUser({
  id: "rc-user-alice",
  username: "rc-alice",
  passwordHash: auth.hashPassword("alice-pass-123"),
  role: "admin",
});
const bob = db.createUser({
  id: "rc-user-bob",
  username: "rc-bob",
  passwordHash: auth.hashPassword("bob-pass-456"),
  role: "member",
});

const hostLocal = db.insertHost(alice.id, "rc-host-local", { name: "Local Dev", kind: "local", enabled: true });
const hostOffline = db.insertHost(alice.id, "rc-host-offline", { name: "Remote Offline", kind: "ssh", enabled: true });
const hostError = db.insertHost(alice.id, "rc-host-error", { name: "Remote Error", kind: "ssh", enabled: true });
const hostDisabled = db.insertHost(alice.id, "rc-host-disabled", { name: "Disabled Box", kind: "ssh", enabled: false });
const hostExcluded = db.insertHost(alice.id, "rc-host-excluded", { name: "Excluded Box", kind: "ssh", enabled: true });
const hostBob = db.insertHost(bob.id, "rc-host-bob", { name: "Bob Host", kind: "local", enabled: true });

const wsAllowed = db.insertWorkspace({
  id: "rc-ws-allowed",
  userId: alice.id,
  projectId: null,
  hostId: hostLocal.id,
  cwd: "/repo/allowed",
  branch: "main",
  kind: "checkout",
  parentWorkspaceId: null,
});
const wsExcluded = db.insertWorkspace({
  id: "rc-ws-excluded",
  userId: alice.id,
  projectId: null,
  hostId: hostLocal.id,
  cwd: "/repo/secret-ws",
  branch: "main",
  kind: "checkout",
  parentWorkspaceId: null,
});

function tsUtc(iso: string): number {
  return Date.parse(iso);
}

function makeSummary(overrides: Partial<UnifiedSessionSummary> & Pick<UnifiedSessionSummary, "id" | "nativeId" | "provider" | "hostId">): UnifiedSessionSummary {
  return {
    backend: overrides.provider === "paseo" ? "paseo-local" : overrides.provider === "claude-code" ? "claude-transcript" : "codex-rpc",
    title: overrides.id,
    preview: null,
    cwd: wsAllowed.cwd,
    status: "idle",
    updatedAt: tsUtc("2026-06-15T12:00:00Z"),
    createdAt: tsUtc("2026-06-15T09:00:00Z"),
    model: "test-model",
    readOnly: true,
    ...overrides,
  };
}

function makeReadResult(
  summary: UnifiedSessionSummary,
  turns: UnifiedTranscriptReadResult["turns"],
): UnifiedTranscriptReadResult {
  return {
    hostId: summary.hostId,
    sessionId: summary.id,
    nativeId: summary.nativeId,
    provider: summary.provider,
    backend: summary.backend,
    title: summary.title,
    preview: summary.preview,
    status: summary.status,
    cwd: summary.cwd ? path.posix.basename(summary.cwd) : null,
    updatedAt: summary.updatedAt,
    createdAt: summary.createdAt,
    readOnly: true,
    turns,
    warnings: [],
    truncated: false,
    hasOlder: false,
    redacted: true,
  };
}

function createFakeReader(
  hostSessions: Record<string, UnifiedSessionSummary[]>,
  transcripts: Record<string, UnifiedTranscriptReadResult["turns"]>,
): UnifiedTranscriptReader {
  return {
    async listSessions(_userId: string, options: UnifiedListOptions) {
      if (options.hostId === hostOffline.id) {
        throw new TranscriptReaderError("host_offline", "agent is not connected", 409);
      }
      if (options.hostId === hostError.id) {
        throw new TranscriptReaderError("upstream_failed", "RPC boom", 502);
      }
      const list = hostSessions[options.hostId] ?? [];
      return {
        sessions: options.providers
          ? list.filter((s) => options.providers!.includes(s.provider))
          : list,
        warnings: [],
        truncated: false,
      };
    },
    async readSession(_userId: string, options: UnifiedReadOptions) {
      const list = hostSessions[options.hostId] ?? [];
      const summary = list.find((s) => s.id === options.sessionId);
      if (!summary) throw new TranscriptReaderError("not_found", "session not found", 404);
      const turns = transcripts[`${options.hostId}:${options.sessionId}`] ?? [];
      return makeReadResult(summary, turns);
    },
  };
}

test("timeWindow handles DST spring-forward, fall-back, and late-night cutoverHour accurately", () => {
  assert.equal(validateTimeZone("America/New_York"), "America/New_York");
  assert.throws(() => validateTimeZone("+08:00"), RecapDomainError);
  assert.throws(() => validateTimeZone("Mars/Olympus"), RecapDomainError);
  assert.equal(validateCutoverHour(4), 4);
  assert.throws(() => validateCutoverHour(13), RecapDomainError);
  assert.throws(() => validateCutoverHour(-1), RecapDomainError);

  // Spring forward 2026-03-08 in America/New_York is 23 hours long.
  const spring = computeDayWindow("2026-03-08", "America/New_York", 0);
  assert.equal(spring.durationHours, 23);
  assert.equal(spring.windowStartIso, "2026-03-08T05:00:00.000Z");
  assert.equal(spring.windowEndIso, "2026-03-09T04:00:00.000Z");

  // Fall back 2026-11-01 in America/New_York is 25 hours long.
  const fall = computeDayWindow("2026-11-01", "America/New_York", 0);
  assert.equal(fall.durationHours, 25);
  assert.equal(fall.windowStartIso, "2026-11-01T04:00:00.000Z");
  assert.equal(fall.windowEndIso, "2026-11-02T05:00:00.000Z");

  // Cutover hour 04:00 places 02:30 into previous logical day and 04:00 into current day.
  assert.equal(formatLocalDateKey(tsUtc("2026-06-15T06:30:00Z"), "America/New_York", 4), "2026-06-14");
  assert.equal(formatLocalDateKey(tsUtc("2026-06-15T08:00:00Z"), "America/New_York", 4), "2026-06-15");

  const cutoverWin = computeDayWindow("2026-06-15", "Asia/Shanghai", 4);
  assert.equal(cutoverWin.windowStartIso, "2026-06-14T20:00:00.000Z");
  assert.equal(cutoverWin.windowEndIso, "2026-06-15T20:00:00.000Z");
  assert.equal(formatLocalDateKey(tsUtc("2026-06-14T18:30:00Z"), "Asia/Shanghai", 4), "2026-06-14");
  assert.equal(formatLocalDateKey(tsUtc("2026-06-14T20:00:00Z"), "Asia/Shanghai", 4), "2026-06-15");
});

test("provenance recording, sticky recap_self/side_chat precedence, and idempotent legacy backfill", () => {
  // Seed legacy tables for Alice and Bob.
  hubSqlite
    .prepare("INSERT OR REPLACE INTO codex_input_ownership (user_id, host_id, thread_id, channel, state) VALUES (?, ?, ?, 'structured', 'ready')")
    .run(alice.id, hostLocal.id, "legacy-codex-1");
  hubSqlite
    .prepare("INSERT OR REPLACE INTO turn_activity (id, user_id, host_id, thread_id, turn_id, status, started_at, ended_at, updated_at) VALUES (?, ?, ?, ?, ?, 'completed', ?, ?, ?)")
    .run("ta-1", alice.id, hostLocal.id, "claude:legacy-claude-1", "t1", 1000, 2000, tsUtc("2026-06-15T10:00:00Z"));
  hubSqlite
    .prepare("INSERT OR REPLACE INTO turn_failures (id, user_id, host_id, thread_id, turn_id, status, at) VALUES (?, ?, ?, ?, ?, 'failed', ?)")
    .run("tf-1", alice.id, hostLocal.id, "agy:legacy-agy-1", "t2", tsUtc("2026-06-15T11:00:00Z"));
  hubSqlite
    .prepare("INSERT OR REPLACE INTO queued_message_intents (id, user_id, host_id, thread_id, client_message_id, state, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, 'delivered', ?, ?, ?)")
    .run("qm-1", alice.id, hostLocal.id, "legacy-queued-1", "cm-1", 1000, tsUtc("2026-06-15T12:00:00Z"), 9999999999999);
  hubSqlite
    .prepare("INSERT OR REPLACE INTO agents (id, user_id, name, token_hash, created_at) VALUES (?, ?, ?, ?, ?)")
    .run("ag-1", alice.id, "worker", "hash-ag-1", 1000);
  hubSqlite
    .prepare(
      `INSERT OR REPLACE INTO delegations
        (id, user_id, source_agent_id, source_host_id, source_session_id, target_provider, target_host_id,
         target_workspace_id, target_workspace_root, permission, acceptance_commands, status, timeout_seconds, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'codex', ?, ?, ?, 'readonly', '[]', 'planned', 60, ?, ?, ?)`,
    )
    .run("del-1", alice.id, "ag-1", hostLocal.id, "legacy-deleg-1", hostLocal.id, wsAllowed.id, wsAllowed.cwd, 9999999999999, 1000, tsUtc("2026-06-15T13:00:00Z"));
  hubSqlite
    .prepare(
      `INSERT OR REPLACE INTO scheduled_tasks
        (id, user_id, name, host_id, provider, cwd, prompt, schedule_kind, schedule_expr, timezone, created_at, updated_at)
       VALUES (?, ?, 'nightly', ?, 'codex', ?, 'run', 'interval', 'every 1d', 'UTC', ?, ?)`,
    )
    .run("sch-1", alice.id, hostLocal.id, wsAllowed.cwd, 1000, 1000);
  hubSqlite
    .prepare(
      `INSERT OR REPLACE INTO scheduled_task_runs
        (id, schedule_id, user_id, host_id, provider, trigger, status, session_id, started_at, finished_at)
       VALUES (?, ?, ?, ?, 'codex', 'cron', 'succeeded', ?, ?, ?)`,
    )
    .run("srun-1", "sch-1", alice.id, hostLocal.id, "legacy-sched-1", 1000, tsUtc("2026-06-15T14:00:00Z"));
  hubSqlite
    .prepare(
      `INSERT OR REPLACE INTO conversation_side_chats
        (id, user_id, parent_conversation_id, child_conversation_id, provider, host_id, fork_kind, storage, requested_storage,
         storage_downgraded, boundary_json, status, permission, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'codex', ?, 'context', 'persistent', 'persistent', 0, '{}', 'ready', 'readonly', ?, ?)`,
    )
    .run("sc-1", alice.id, "legacy-codex-1", "legacy-side-1", hostLocal.id, 1000, tsUtc("2026-06-15T15:00:00Z"));
  hubSqlite
    .prepare("INSERT OR REPLACE INTO model_gateway_chats (user_id, id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
    .run(alice.id, "dm-chat-1", "Alice Direct Chat", tsUtc("2026-06-15T08:00:00Z"), tsUtc("2026-06-15T16:00:00Z"));
  hubSqlite
    .prepare("INSERT OR REPLACE INTO model_gateway_messages (user_id, id, chat_id, role, content, created_at) VALUES (?, ?, ?, 'user', ?, ?)")
    .run(alice.id, "dm-msg-1", "dm-chat-1", `Check key ${SYNTH_SK} at ${SYNTH_HOME}`, tsUtc("2026-06-15T16:00:00Z"));
  hubSqlite
    .prepare("INSERT OR REPLACE INTO model_gateway_messages (user_id, id, chat_id, role, content, created_at) VALUES (?, ?, ?, 'assistant', ?, ?)")
    .run(alice.id, "dm-msg-2", "dm-chat-1", "Done redacting.", tsUtc("2026-06-15T16:01:00Z"));

  // Bob's isolated records
  hubSqlite
    .prepare("INSERT OR REPLACE INTO model_gateway_chats (user_id, id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
    .run(bob.id, "bob-dm-1", "Bob Secret Chat", tsUtc("2026-06-15T09:00:00Z"), tsUtc("2026-06-15T10:00:00Z"));

  const first = backfillLegacyProvenance(alice.id, hubSqlite);
  assert.ok(first.inserted >= 8);
  const second = backfillLegacyProvenance(alice.id, hubSqlite);
  assert.equal(second.inserted, 0);
  assert.equal(second.updated, 0);

  assert.equal(classifySessionOrigin(alice.id, { provider: "codex", hostId: hostLocal.id, nativeId: "legacy-codex-1" }, hubSqlite).origin, "sovrel");
  assert.equal(classifySessionOrigin(alice.id, { provider: "claude-code", hostId: hostLocal.id, nativeId: "claude:legacy-claude-1" }, hubSqlite).origin, "sovrel");
  assert.equal(classifySessionOrigin(alice.id, { provider: "agy", hostId: hostLocal.id, nativeId: "agy:legacy-agy-1" }, hubSqlite).origin, "sovrel");
  assert.equal(classifySessionOrigin(alice.id, { provider: "codex", hostId: hostLocal.id, nativeId: "legacy-deleg-1" }, hubSqlite).sourceKind, "delegation");
  assert.equal(classifySessionOrigin(alice.id, { provider: "codex", hostId: hostLocal.id, nativeId: "legacy-sched-1" }, hubSqlite).sourceKind, "schedule");
  assert.equal(classifySessionOrigin(alice.id, { provider: "codex", hostId: hostLocal.id, nativeId: "legacy-side-1" }, hubSqlite).sourceKind, "side_chat");
  assert.equal(classifySessionOrigin(alice.id, { provider: "direct-model", hostId: DIRECT_MODEL_HOST_ID, nativeId: "dm-chat-1" }, hubSqlite).sourceKind, "direct-model");

  // recap_self and side_chat are sticky across generic CLI touches.
  markRecapSelfSession({ userId: alice.id, provider: "codex", hostId: hostLocal.id, nativeId: "recap-self-1" }, hubSqlite);
  recordSovrelSessionTouch({ userId: alice.id, provider: "codex", hostId: hostLocal.id, nativeId: "recap-self-1", sourceKind: "cli" }, hubSqlite);
  assert.equal(getSessionProvenance(alice.id, { provider: "codex", hostId: hostLocal.id, nativeId: "recap-self-1" }, hubSqlite)?.origin, "recap_self");

  recordSovrelSessionTouch({ userId: alice.id, provider: "codex", hostId: hostLocal.id, nativeId: "legacy-side-1", sourceKind: "cli" }, hubSqlite);
  assert.equal(getSessionProvenance(alice.id, { provider: "codex", hostId: hostLocal.id, nativeId: "legacy-side-1" }, hubSqlite)?.sourceKind, "side_chat");

  // Cross-user isolation: Bob does not see Alice's provenance.
  const bobRecords = listSessionProvenance(bob.id, {}, hubSqlite);
  assert.equal(bobRecords.some((r) => r.nativeId === "legacy-codex-1"), false);
});

test("collector enforces scopes, multi-day turn slicing, approximate fallback, meetings, partial coverage, redaction, and user isolation", async () => {
  // Alice meeting inside window + Bob meeting inside window.
  hubSqlite
    .prepare(
      `INSERT OR REPLACE INTO meetings (id, user_id, title, status, source_kind, duration_ms, analysis_json, created_at, updated_at)
       VALUES (?, ?, ?, 'analyzed', 'upload', 60000, ?, ?, ?)`,
    )
    .run("mtg-alice-1", alice.id, `Sync with ${SYNTH_SK}`, JSON.stringify({ summary: `Decided to hide ${SYNTH_HOME}` }), tsUtc("2026-06-15T10:00:00Z"), tsUtc("2026-06-15T10:30:00Z"));
  hubSqlite
    .prepare(
      `INSERT OR REPLACE INTO meeting_segments (id, meeting_id, user_id, seq, speaker_id, start_ms, end_ms, text)
       VALUES (?, ?, ?, 0, 'spk_0', 0, 5000, ?)`,
    )
    .run("mseg-1", "mtg-alice-1", alice.id, `Token leaked: ${SYNTH_SK}`);
  hubSqlite
    .prepare(
      `INSERT OR REPLACE INTO meetings (id, user_id, title, status, source_kind, duration_ms, created_at, updated_at)
       VALUES (?, ?, ?, 'ready', 'upload', 1000, ?, ?)`,
    )
    .run("mtg-bob-1", bob.id, "Bob Private Meeting", tsUtc("2026-06-15T10:00:00Z"), tsUtc("2026-06-15T10:00:00Z"));

  const multiDay = makeSummary({
    id: "legacy-codex-1",
    nativeId: "legacy-codex-1",
    provider: "codex",
    hostId: hostLocal.id,
    title: "Multi-day Refactor",
    updatedAt: tsUtc("2026-06-16T12:00:00Z"), // continues tomorrow
  });
  const sideChat = makeSummary({
    id: "legacy-side-1",
    nativeId: "legacy-side-1",
    provider: "codex",
    hostId: hostLocal.id,
    title: "Temp Side Chat",
  });
  const recapSelf = makeSummary({
    id: "recap-self-1",
    nativeId: "recap-self-1",
    provider: "codex",
    hostId: hostLocal.id,
    title: "Recap Self Session",
  });
  const externalNative = makeSummary({
    id: "claude:ext-1",
    nativeId: "ext-1",
    provider: "claude-code",
    hostId: hostLocal.id,
    title: "External Claude",
  });
  const externalPaseo = makeSummary({
    id: "paseo:agent-1",
    nativeId: "paseo:agent-1",
    provider: "paseo",
    hostId: hostLocal.id,
    title: "External Paseo (approx)",
    updatedAt: tsUtc("2026-06-15T17:00:00Z"),
  });
  const excludedWs = makeSummary({
    id: "legacy-deleg-1",
    nativeId: "legacy-deleg-1",
    provider: "codex",
    hostId: hostLocal.id,
    cwd: wsExcluded.cwd,
    title: "Excluded Workspace Session",
  });

  const reader = createFakeReader(
    {
      [hostLocal.id]: [multiDay, sideChat, recapSelf, externalNative, externalPaseo, excludedWs],
      [hostExcluded.id]: [makeSummary({ id: "ex-host-s1", nativeId: "ex-host-s1", provider: "codex", hostId: hostExcluded.id })],
      [hostBob.id]: [makeSummary({ id: "bob-s1", nativeId: "bob-s1", provider: "codex", hostId: hostBob.id })],
    },
    {
      [`${hostLocal.id}:${multiDay.id}`]: [
        { id: "t-prev", status: "completed", startedAt: tsUtc("2026-06-14T23:00:00Z"), completedAt: tsUtc("2026-06-14T23:10:00Z"), durationMs: 600000, timestampApproximate: false, items: [{ role: "user", type: "userMessage", text: "yesterday" }], error: null },
        { id: "t-today", status: "completed", startedAt: tsUtc("2026-06-15T11:00:00Z"), completedAt: tsUtc("2026-06-15T11:05:00Z"), durationMs: 300000, timestampApproximate: false, items: [{ role: "user", type: "userMessage", text: "today work" }], error: null },
        { id: "t-next", status: "completed", startedAt: tsUtc("2026-06-16T09:00:00Z"), completedAt: tsUtc("2026-06-16T09:05:00Z"), durationMs: 300000, timestampApproximate: false, items: [{ role: "user", type: "userMessage", text: "tomorrow" }], error: null },
      ],
      [`${hostLocal.id}:${sideChat.id}`]: [
        { id: "ts-1", status: "completed", startedAt: tsUtc("2026-06-15T11:00:00Z"), completedAt: tsUtc("2026-06-15T11:01:00Z"), durationMs: 60000, timestampApproximate: false, items: [], error: null },
      ],
      [`${hostLocal.id}:${recapSelf.id}`]: [
        { id: "tr-1", status: "completed", startedAt: tsUtc("2026-06-15T11:00:00Z"), completedAt: tsUtc("2026-06-15T11:01:00Z"), durationMs: 60000, timestampApproximate: false, items: [], error: null },
      ],
      [`${hostLocal.id}:${externalNative.id}`]: [
        { id: "te-1", status: "completed", startedAt: tsUtc("2026-06-15T15:00:00Z"), completedAt: tsUtc("2026-06-15T15:01:00Z"), durationMs: 60000, timestampApproximate: false, items: [], error: null },
      ],
      [`${hostLocal.id}:${externalPaseo.id}`]: [], // Empty turns -> approximate fallback via updatedAt
      [`${hostLocal.id}:${excludedWs.id}`]: [
        { id: "tw-1", status: "completed", startedAt: tsUtc("2026-06-15T12:00:00Z"), completedAt: tsUtc("2026-06-15T12:01:00Z"), durationMs: 60000, timestampApproximate: false, items: [], error: null },
      ],
    },
  );

  // 1) sovrel_only with all 3 checkboxes enabled + workspace/host exclusions.
  const sovrelOnly = await collectRecapWindow(
    alice.id,
    "2026-06-15",
    {
      ...DEFAULT_RECAP_SCOPE,
      mode: "sovrel_only",
      excludeWorkspaceIds: [wsExcluded.id],
      excludeHostIds: [hostExcluded.id],
    },
    "UTC",
    0,
    { database: hubSqlite, reader },
  );

  assert.equal(sovrelOnly.breakdown.sovrelCli, 1);
  assert.equal(sovrelOnly.breakdown.directModels, 1);
  assert.equal(sovrelOnly.breakdown.meetings, 1);
  assert.equal(sovrelOnly.breakdown.externalSessions, 0);
  assert.equal(sovrelOnly.breakdown.excludedRecapSelf, 1);
  assert.equal(sovrelOnly.breakdown.excludedSideChats, 1);
  assert.equal(sovrelOnly.breakdown.excludedByFilter, 1);

  const slicedMulti = sovrelOnly.sessions.find((s) => s.nativeId === "legacy-codex-1");
  assert.ok(slicedMulti);
  assert.deepEqual(slicedMulti.turns.map((t) => t.id), ["t-today"]);
  assert.equal(slicedMulti.totalTurnsInSession, 3);
  assert.equal(slicedMulti.timestampApproximate, false);

  // Secrets & home paths redacted in Direct Models and Meetings.
  const dm = sovrelOnly.sessions.find((s) => s.provider === "direct-model");
  assert.ok(dm);
  assert.equal(JSON.stringify(dm).includes(SYNTH_SK), false);
  assert.equal(JSON.stringify(dm).includes(SYNTH_HOME), false);
  assert.equal(sovrelOnly.meetings.length, 1);
  assert.equal(JSON.stringify(sovrelOnly.meetings[0]).includes(SYNTH_SK), false);
  assert.equal(JSON.stringify(sovrelOnly.meetings[0]).includes(SYNTH_HOME), false);

  // Host coverage statuses captured cleanly without failing whole collection.
  const statusByHost = Object.fromEntries(sovrelOnly.hostCoverage.map((h) => [h.hostId, h.status]));
  assert.equal(statusByHost[hostLocal.id], "collected");
  assert.equal(statusByHost[hostOffline.id], "offline");
  assert.equal(statusByHost[hostError.id], "error");
  assert.equal(statusByHost[hostDisabled.id], "excluded");
  assert.equal(statusByHost[hostExcluded.id], "excluded");

  // 2) sovrel_only with individual checkboxes unchecked (only Meetings).
  const meetingsOnly = await collectRecapWindow(
    alice.id,
    "2026-06-15",
    {
      ...DEFAULT_RECAP_SCOPE,
      mode: "sovrel_only",
      includeSovrelCli: false,
      includeDirectModels: false,
      includeMeetings: true,
    },
    "UTC",
    0,
    { database: hubSqlite, reader },
  );
  assert.equal(meetingsOnly.breakdown.totalSessions, 0);
  assert.equal(meetingsOnly.breakdown.meetings, 1);

  // 3) all_hosts includes external Claude + Paseo (approximate fallback), still excludes recap_self/side_chat by default.
  const allHosts = await collectRecapWindow(
    alice.id,
    "2026-06-15",
    {
      ...DEFAULT_RECAP_SCOPE,
      mode: "all_hosts",
      excludeWorkspaceIds: [wsExcluded.id],
      excludeHostIds: [hostExcluded.id],
    },
    "UTC",
    0,
    { database: hubSqlite, reader },
  );
  assert.equal(allHosts.breakdown.externalSessions, 2);
  assert.equal(allHosts.breakdown.approximateCount, 1);
  assert.equal(allHosts.breakdown.excludedRecapSelf, 1);
  assert.equal(allHosts.breakdown.excludedSideChats, 1);
  const paseoEntry = allHosts.sessions.find((s) => s.provider === "paseo");
  assert.ok(paseoEntry);
  assert.equal(paseoEntry.timestampApproximate, true);
  assert.equal(allHosts.hostCoverage.find((h) => h.hostId === hostLocal.id)?.approximateCount, 1);

  // 3b) Opting back into recap_self and side_chats works when explicitly disabled.
  const includeExcluded = await collectRecapWindow(
    alice.id,
    "2026-06-15",
    {
      ...DEFAULT_RECAP_SCOPE,
      mode: "all_hosts",
      excludeWorkspaceIds: [wsExcluded.id],
      excludeHostIds: [hostExcluded.id],
      excludeRecapSelf: false,
      excludeSideChats: false,
    },
    "UTC",
    0,
    { database: hubSqlite, reader },
  );
  assert.equal(includeExcluded.breakdown.excludedRecapSelf, 0);
  assert.equal(includeExcluded.breakdown.excludedSideChats, 0);
  assert.equal(includeExcluded.sessions.some((s) => s.nativeId === "recap-self-1"), true);
  assert.equal(includeExcluded.sessions.some((s) => s.nativeId === "legacy-side-1"), true);

  // 4) HTTP previewRouter enforces auth, validation, and cross-user isolation.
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
  app.use("/api/recap", createRecapPreviewRouter({ database: hubSqlite, reader }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const port = (server.address() as AddressInfo).port;
  const aliceCookie = `ch_session=${auth.createSessionToken(alice.id)}`;
  const bobCookie = `ch_session=${auth.createSessionToken(bob.id)}`;

  try {
    const unauth = await fetch(`http://127.0.0.1:${port}/api/recap/provenance`);
    assert.equal(unauth.status, 401);

    const badTz = await fetch(`http://127.0.0.1:${port}/api/recap/collect/preview`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie: aliceCookie },
      body: JSON.stringify({ dateKey: "2026-06-15", timeZone: "+08:00", cutoverHour: 0 }),
    });
    assert.equal(badTz.status, 400);

    const bobPreviewRes = await fetch(`http://127.0.0.1:${port}/api/recap/collect/preview`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie: bobCookie },
      body: JSON.stringify({ dateKey: "2026-06-15", timeZone: "UTC", cutoverHour: 0, scope: DEFAULT_RECAP_SCOPE }),
    });
    assert.equal(bobPreviewRes.status, 200);
    const bobPreview = (await bobPreviewRes.json()) as { sessions: Array<{ title: string }>; meetings: Array<{ id: string }> };
    assert.equal(bobPreview.sessions.some((s) => s.title === "Alice Direct Chat"), false);
    assert.deepEqual(bobPreview.meetings.map((m) => m.id), ["mtg-bob-1"]);

    const aliceProvRes = await fetch(`http://127.0.0.1:${port}/api/recap/provenance?backfill=true&origin=recap_self`, {
      headers: { cookie: aliceCookie },
    });
    assert.equal(aliceProvRes.status, 200);
    const aliceProv = (await aliceProvRes.json()) as { records: Array<{ nativeId: string }>; backfill: { inserted: number } };
    assert.equal(aliceProv.backfill.inserted, 0);
    assert.deepEqual(aliceProv.records.map((r) => r.nativeId), ["recap-self-1"]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
