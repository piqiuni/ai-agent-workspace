import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "recap-daily-mvp-test-"));
const dataDir = path.join(tmpRoot, "data");
fs.mkdirSync(dataDir, { recursive: true });
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "recap-daily-mvp-test-secret-key-123456";

const { db: hubSqlite } = await import("../src/db/core.js");
const db = await import("../src/db.js");
const auth = await import("../src/auth.js");
const { ensureMeetingsSchema } = await import("../src/meetings/store.js");
const { ensureModelGatewayChatSchema } = await import("../src/modelGateway/chat/schema.js");
const {
  ensureProvenanceSchema,
  getSessionProvenance,
  recordSovrelSessionTouch,
} = await import("../src/sessions/provenance.js");
const {
  composeRecapMarkdown,
  computeLineDiff,
  extractRecapRegions,
  formatRecapSessionLink,
  RECAP_GENERATED_END,
  RECAP_GENERATED_START,
} = await import("../src/recap/markdown.js");
const {
  createRecapRun,
  ensureRecapSchema,
  recoverInterruptedRecapRuns,
  listRecapRuns,
} = await import("../src/recap/store.js");
const { CliAgentRecapExecutor } = await import("../src/recap/executor.js");
const { createRecapRouter } = await import("../src/recap/router.js");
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

const alice = db.createUser({
  id: "rcm-alice",
  username: "rcm-alice",
  passwordHash: auth.hashPassword("alice-pass-123"),
  role: "admin",
});
const bob = db.createUser({
  id: "rcm-bob",
  username: "rcm-bob",
  passwordHash: auth.hashPassword("bob-pass-456"),
  role: "member",
});

const hostLocal = db.insertHost(alice.id, "rcm-host-local", { name: "Local Dev", kind: "local", enabled: true });
const hostOffline = db.insertHost(alice.id, "rcm-host-offline", { name: "Laptop SSH", kind: "ssh", enabled: true });
db.insertWorkspace({
  id: "rcm-ws-1",
  userId: alice.id,
  projectId: null,
  hostId: hostLocal.id,
  cwd: "/repo/sovrel",
  branch: "main",
  kind: "checkout",
  parentWorkspaceId: null,
});

const SYNTH_SECRET = "sk-" + "recapMvpSecretLeakGuard99999999";

function makeSessionSummary(id: string, title: string, updatedIso: string): UnifiedSessionSummary {
  return {
    id,
    nativeId: id,
    hostId: hostLocal.id,
    provider: "codex",
    backend: "codex-rpc",
    title,
    preview: title,
    cwd: "/repo/sovrel",
    status: "idle",
    updatedAt: Date.parse(updatedIso),
    createdAt: Date.parse("2026-07-01T08:00:00Z"),
    model: "test-model",
    readOnly: true,
  };
}

function makeFakeReader(
  state: {
    offlineHostId?: string | null;
    sessions: UnifiedSessionSummary[];
    transcripts: Record<string, UnifiedTranscriptReadResult["turns"]>;
  },
): UnifiedTranscriptReader {
  return {
    async listSessions(_userId: string, options: UnifiedListOptions) {
      if (state.offlineHostId && options.hostId === state.offlineHostId) {
        throw new TranscriptReaderError("host_offline", "agent is not connected", 409);
      }
      if (options.hostId === hostLocal.id) {
        return { hostId: options.hostId, sessions: state.sessions, warnings: [], truncated: false };
      }
      return { hostId: options.hostId, sessions: [], warnings: [], truncated: false };
    },
    async readSession(_userId: string, options: UnifiedReadOptions): Promise<UnifiedTranscriptReadResult> {
      const summary = state.sessions.find((s) => s.id === options.sessionId) ?? state.sessions[0]!;
      return {
        hostId: options.hostId,
        sessionId: options.sessionId,
        nativeId: summary.nativeId,
        provider: summary.provider,
        backend: summary.backend,
        title: summary.title,
        preview: summary.preview,
        status: "idle",
        cwd: "sovrel",
        updatedAt: summary.updatedAt,
        createdAt: summary.createdAt,
        readOnly: true,
        turns: state.transcripts[options.sessionId] ?? [],
        warnings: [],
        truncated: false,
        hasOlder: false,
        redacted: true,
      };
    },
  };
}

function cookieFor(userId: string): string {
  const token = auth.createSessionToken(userId);
  return `ch_session=${encodeURIComponent(token)}`;
}

async function startTestServer(router: express.Router) {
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

test("markdown helpers manage regions, detect marker conflicts, validate links, and compute diffs", () => {
  const composed = composeRecapMarkdown({
    frontmatter: {
      period: "2026-07-01",
      periodKind: "daily",
      timeZone: "UTC",
      cutoverHour: 0,
      scopeMode: "sovrel_only",
      status: "ready",
      revision: 1,
      executor: "cli-agent:codex",
      hosts: ["Local Dev"],
      generatedAt: "2026-07-01T23:00:00.000Z",
    },
    generatedBody: "## Summary\nShipped recap MVP.",
    notesBody: "Personal reflection line.",
  });
  assert.ok(composed.includes("---\nperiod: 2026-07-01"));
  assert.ok(composed.includes(RECAP_GENERATED_START));
  assert.ok(composed.includes(RECAP_GENERATED_END));

  const extracted = extractRecapRegions(composed);
  assert.equal(extracted.conflict, false);
  assert.equal(extracted.generatedBody, "## Summary\nShipped recap MVP.");
  assert.equal(extracted.notesBody, "Personal reflection line.");

  const badDup = extractRecapRegions(`${RECAP_GENERATED_START}\na\n${RECAP_GENERATED_START}\n${RECAP_GENERATED_END}`);
  assert.equal(badDup.conflict, true);
  assert.equal(badDup.conflictReason, "duplicate_or_missing_markers");

  const badOrder = extractRecapRegions(`${RECAP_GENERATED_END}\n${RECAP_GENERATED_START}`);
  assert.equal(badOrder.conflict, true);
  assert.equal(badOrder.conflictReason, "reordered_markers");

  assert.equal(
    formatRecapSessionLink("Refactor [core]", "codex:rcm-host-local:s1"),
    "[Refactor  core](sovrel://session/codex:rcm-host-local:s1)",
  );
  assert.equal(formatRecapSessionLink("Bad", "javascript:alert(1)"), "Bad");

  const diff = computeLineDiff("line1\nold\nline3", "line1\nnew\nline3\nadded");
  assert.equal(diff.removed, 1);
  assert.equal(diff.added, 2);
  assert.equal(diff.truncated, false);
});

test("Recap HTTP MVP handles Map-Reduce cache hits/misses, notes preservation, partial coverage, revisions, unknown outcome, and user isolation", async () => {
  const s1 = makeSessionSummary("s1", "Build Recap Store", "2026-07-01T10:00:00Z");
  const s2 = makeSessionSummary("s2", "Wire Activity Bar", "2026-07-01T15:00:00Z");
  recordSovrelSessionTouch({ userId: alice.id, hostId: hostLocal.id, provider: "codex", nativeId: "s1", sourceKind: "cli" }, hubSqlite);
  recordSovrelSessionTouch({ userId: alice.id, hostId: hostLocal.id, provider: "codex", nativeId: "s2", sourceKind: "cli" }, hubSqlite);

  const readerState = {
    offlineHostId: null as string | null,
    sessions: [s1, s2],
    transcripts: {
      s1: [{ id: "t1", status: "completed", startedAt: Date.parse("2026-07-01T10:00:00Z"), completedAt: Date.parse("2026-07-01T10:01:00Z"), timestampApproximate: false, items: [{ role: "user" as const, type: "message", text: `Add SQLite store ${SYNTH_SECRET}` }, { role: "assistant" as const, type: "message", text: "Done." }] }],
      s2: [{ id: "t2", status: "completed", startedAt: Date.parse("2026-07-01T15:00:00Z"), completedAt: Date.parse("2026-07-01T15:01:00Z"), timestampApproximate: false, items: [{ role: "user" as const, type: "message", text: "Register recap tab" }, { role: "assistant" as const, type: "message", text: "Wired." }] }],
    } as Record<string, UnifiedTranscriptReadResult["turns"]>,
  };

  const microCalls: string[] = [];
  let synthMode: "ok" | "unknown" = "ok";
  let synthCount = 0;

  const fakeExecutor: RecapExecutor = {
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
        summary: `Digest for ${input.session.sessionId} ${SYNTH_SECRET}`,
        keyActions: ["updated code"],
        topics: ["recap"],
        openLoops: [],
        cwdLabel: input.session.cwdLabel,
        timestampApproximate: input.session.timestampApproximate,
      };
    },
    async synthesizeRecap(input: RecapSynthesisInput) {
      synthCount += 1;
      if (synthMode === "unknown") {
        return {
          markdown: "",
          executor: { kind: "cli-agent", hostId: hostLocal.id, provider: "codex", model: null, effort: null, readOnly: true, sessionId: "gen-timeout-1" },
          sessionId: "gen-timeout-1",
          outcome: "unknown" as const,
          error: "timed out waiting for CLI agent",
        };
      }
      const links = input.microSummaries.map((m) => `- ${formatRecapSessionLink(m.title, m.identityKey)}`).join("\n");
      return {
        markdown: `## Synthesis #${synthCount}\n\n${links}\n\nLeaked? ${SYNTH_SECRET}`,
        executor: { kind: "cli-agent", hostId: hostLocal.id, provider: "codex", model: null, effort: null, readOnly: true, sessionId: `gen-${synthCount}` },
        sessionId: `gen-${synthCount}`,
        outcome: "succeeded" as const,
      };
    },
  };

  const server = await startTestServer(
    createRecapRouter({
      database: hubSqlite,
      collectorDeps: { database: hubSqlite, reader: makeFakeReader(readerState), autoBackfill: false },
      executor: fakeExecutor,
    }),
  );

  try {
    const aliceCookie = cookieFor(alice.id);
    const bobCookie = cookieFor(bob.id);

    // 1. Initial generation: 2 cache misses, 0 hits
    const gen1Res = await fetch(`${server.baseUrl}/api/recap/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: aliceCookie },
      body: JSON.stringify({ periodKind: "daily", periodKey: "2026-07-01" }),
    });
    assert.equal(gen1Res.status, 200);
    const gen1 = await gen1Res.json();
    assert.equal(gen1.run.cacheHits, 0);
    assert.equal(gen1.run.cacheMisses, 2);
    assert.equal(gen1.document.revision, 1);
    assert.equal(gen1.document.status, "ready");
    assert.ok(gen1.document.fullMarkdown.includes("sovrel://session/codex:"));
    assert.equal(gen1.document.fullMarkdown.includes(SYNTH_SECRET), false, "secrets must be redacted");
    assert.deepEqual(microCalls.sort(), ["s1", "s2"]);

    // 2. Save personal notes outside managed markers
    const notesRes = await fetch(`${server.baseUrl}/api/recap/documents/daily/2026-07-01/notes`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: aliceCookie },
      body: JSON.stringify({ notesMarkdown: "My hand-written note must survive!" }),
    });
    assert.equal(notesRes.status, 200);
    const noted = await notesRes.json();
    assert.equal(noted.document.revision, 2);
    assert.equal(noted.document.notesMarkdown, "My hand-written note must survive!");

    // 3. Regenerate unchanged -> 2 cache hits, 0 misses, notes preserved
    microCalls.length = 0;
    const gen2Res = await fetch(`${server.baseUrl}/api/recap/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: aliceCookie },
      body: JSON.stringify({ periodKind: "daily", periodKey: "2026-07-01" }),
    });
    assert.equal(gen2Res.status, 200);
    const gen2 = await gen2Res.json();
    assert.equal(gen2.run.cacheHits, 2);
    assert.equal(gen2.run.cacheMisses, 0);
    assert.deepEqual(microCalls, [], "unchanged sessions must NOT be re-summarized");
    assert.equal(gen2.document.revision, 3);
    assert.equal(gen2.document.notesMarkdown, "My hand-written note must survive!");
    assert.ok(gen2.document.fullMarkdown.includes("Synthesis #2"));
    assert.ok(gen2.document.fullMarkdown.includes("My hand-written note must survive!"));

    // 4. Update only s2 turn + make hostOffline offline -> 1 hit, 1 miss, partial coverage
    readerState.offlineHostId = hostOffline.id;
    readerState.transcripts.s2 = [
      ...readerState.transcripts.s2!,
      { id: "t2b", status: "completed", startedAt: Date.parse("2026-07-01T16:00:00Z"), completedAt: Date.parse("2026-07-01T16:01:00Z"), timestampApproximate: false, items: [{ role: "assistant", type: "message", text: "Follow-up polish done." }] },
    ];
    microCalls.length = 0;
    const gen3Res = await fetch(`${server.baseUrl}/api/recap/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: aliceCookie },
      body: JSON.stringify({ periodKind: "daily", periodKey: "2026-07-01" }),
    });
    assert.equal(gen3Res.status, 200);
    const gen3 = await gen3Res.json();
    assert.equal(gen3.outcome, "partial");
    assert.equal(gen3.document.status, "partial");
    assert.equal(gen3.run.cacheHits, 1);
    assert.equal(gen3.run.cacheMisses, 1);
    assert.deepEqual(microCalls, ["s2"]);
    assert.equal(gen3.document.notesMarkdown, "My hand-written note must survive!");
    assert.ok(gen3.document.coverage.hostCoverage.some((h: { hostId: string; status: string }) => h.hostId === hostOffline.id && h.status === "offline"));

    // 5. Revisions contain line diffs
    const revRes = await fetch(`${server.baseUrl}/api/recap/documents/daily/2026-07-01/revisions`, {
      headers: { Cookie: aliceCookie },
    });
    assert.equal(revRes.status, 200);
    const revs = await revRes.json();
    assert.equal(revs.revisions.length, 4);
    assert.ok(revs.revisions[0].diff.added > 0);
    assert.ok(revs.revisions[0].diff.removed > 0);

    // 6. Unknown outcome on timeout returns 502, records unknown, does NOT overwrite doc
    synthMode = "unknown";
    const unknownRes = await fetch(`${server.baseUrl}/api/recap/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: aliceCookie },
      body: JSON.stringify({ periodKind: "daily", periodKey: "2026-07-01" }),
    });
    assert.equal(unknownRes.status, 502);
    const unknownBody = await unknownRes.json();
    assert.equal(unknownBody.code, "operation_outcome_unknown");
    assert.equal(unknownBody.run.status, "unknown");
    assert.equal(unknownBody.document.revision, 4);
    assert.ok(unknownBody.document.fullMarkdown.includes("Synthesis #3"));

    // 7. Strict cross-user isolation
    const bobDocRes = await fetch(`${server.baseUrl}/api/recap/documents/daily/2026-07-01`, {
      headers: { Cookie: bobCookie },
    });
    assert.equal(bobDocRes.status, 404);
    const bobListRes = await fetch(`${server.baseUrl}/api/recap/documents`, {
      headers: { Cookie: bobCookie },
    });
    assert.equal(bobListRes.status, 200);
    assert.deepEqual((await bobListRes.json()).documents, []);
    const bobNotesRes = await fetch(`${server.baseUrl}/api/recap/documents/daily/2026-07-01/notes`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: bobCookie },
      body: JSON.stringify({ notesMarkdown: "intrusion" }),
    });
    assert.equal(bobNotesRes.status, 404);
  } finally {
    await server.close();
  }
});

test("CliAgentRecapExecutor runs readonly, marks self session, revokes MCP token in finally, and returns unknown on timeout", async () => {
  const events: string[] = [];
  let dispatchedPermission: string | undefined;
  let dispatchedPrompt = "";
  let nowMs = 1_000_000;

  const executor = new CliAgentRecapExecutor({
    getHost: () => hostLocal,
    listWorkspaces: () => [],
    now: () => nowMs,
    sleep: async (ms) => {
      nowMs += ms;
    },
    pollIntervalMs: 50,
    mintReadOnlyMcpToken: (_userId, expiresAt) => {
      events.push("mint");
      assert.ok(expiresAt > nowMs);
      return { id: "tok-1", prefix: "svm_test1234", scopes: ["hosts:read", "sessions:read"], expiresAt };
    },
    revokeMcpToken: (_userId, tokenId) => {
      events.push(`revoke:${tokenId}`);
    },
    dispatchSession: async (params) => {
      events.push("dispatch");
      dispatchedPermission = params.permission ?? undefined;
      dispatchedPrompt = params.text;
      return { sessionId: "cli-gen-99", turnId: "t1" };
    },
    reader: {
      async listSessions() {
        return { hostId: hostLocal.id, sessions: [], warnings: [], truncated: false };
      },
      async readSession() {
        return {
          hostId: hostLocal.id,
          sessionId: "cli-gen-99",
          nativeId: "cli-gen-99",
          provider: "codex",
          backend: "codex-rpc",
          title: "Recap",
          preview: null,
          status: "running",
          cwd: null,
          updatedAt: nowMs,
          createdAt: nowMs,
          readOnly: true,
          turns: [],
          warnings: [],
          truncated: false,
          hasOlder: false,
          redacted: true,
        };
      },
    },
  });

  const result = await executor.synthesizeRecap({
    userId: alice.id,
    periodKind: "daily",
    periodKey: "2026-07-02",
    window: {
      dateKey: "2026-07-02",
      timeZone: "UTC",
      cutoverHour: 0,
      windowStartMs: 0,
      windowEndMs: 86_400_000,
      windowStartIso: "2026-07-02T00:00:00.000Z",
      windowEndIso: "2026-07-03T00:00:00.000Z",
      durationHours: 24,
    },
    scope: {
      mode: "sovrel_only",
      includeSovrelCli: true,
      includeDirectModels: true,
      includeMeetings: true,
      hostIds: null,
      providers: [],
      excludeWorkspaceIds: [],
      excludeHostIds: [],
      excludeSideChats: true,
      excludeRecapSelf: true,
    },
    hostCoverage: [],
    breakdown: {
      sovrelCli: 1, directModels: 0, meetings: 0, externalSessions: 0,
      totalSessions: 1, totalItems: 1, excludedRecapSelf: 0, excludedSideChats: 0,
      excludedByFilter: 0, approximateCount: 0,
    },
    microSummaries: [],
    meetings: [],
    promptTemplate: "Summarize day",
    settings: {
      scope: {
        mode: "sovrel_only",
        includeSovrelCli: true,
        includeDirectModels: true,
        includeMeetings: true,
        hostIds: null,
        providers: [],
        excludeWorkspaceIds: [],
        excludeHostIds: [],
        excludeSideChats: true,
        excludeRecapSelf: true,
      },
      timeZone: "UTC",
      cutoverHour: 0,
      executorKind: "cli-agent",
      cliHostId: hostLocal.id,
      cliProvider: "codex",
      cliModel: null,
      cliEffort: null,
      promptTemplate: "Summarize day",
      timeoutMs: 120,
    },
    warnings: [],
  });

  assert.equal(dispatchedPermission, "readonly");
  assert.ok(dispatchedPrompt.includes("sovrel_read_session"));
  assert.equal(result.outcome, "unknown");
  assert.deepEqual(events, ["mint", "dispatch", "revoke:tok-1"]);

  const selfProv = getSessionProvenance(alice.id, { provider: "codex", hostId: hostLocal.id, nativeId: "cli-gen-99" }, hubSqlite);
  assert.equal(selfProv?.origin, "recap_self");
  assert.equal(selfProv?.sourceKind, "recap_self");

  // Startup recovery flips leftover running rows to unknown without auto-replaying
  const dangling = createRecapRun(alice.id, "daily", "2026-07-03", hubSqlite, nowMs);
  assert.equal(recoverInterruptedRecapRuns(hubSqlite, nowMs + 10), 1);
  const recovered = listRecapRuns(alice.id, { periodKey: "2026-07-03" }, hubSqlite);
  assert.equal(recovered[0]?.id, dangling.id);
  assert.equal(recovered[0]?.status, "unknown");
  assert.equal(recovered[0]?.error, "interrupted_by_restart");
});
