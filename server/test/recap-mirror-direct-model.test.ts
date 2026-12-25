import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "recap-mirror-dm-test-"));
const dataDir = path.join(tmpRoot, "data");
const mirrorRoot = path.join(tmpRoot, "vault");
const outsideDir = path.join(tmpRoot, "outside");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(mirrorRoot, { recursive: true });
fs.mkdirSync(outsideDir, { recursive: true });
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "recap-mirror-dm-secret-key-0123456789abcdef";

const { db: hubSqlite } = await import("../src/db/core.js");
const db = await import("../src/db.js");
const auth = await import("../src/auth.js");
const { ensureMeetingsSchema } = await import("../src/meetings/store.js");
const { ensureModelGatewaySchema } = await import("../src/db/modelGatewaySchema.js");
const { ensureModelGatewayChatSchema } = await import("../src/modelGateway/chat/schema.js");
const { SqliteModelEndpointRepository } = await import("../src/db/modelGatewayRepository.js");
const { ModelEndpointService } = await import("../src/modelGateway/service.js");
const { ensureProvenanceSchema, recordSovrelSessionTouch } = await import("../src/sessions/provenance.js");
const { ensureRecapSchema, listRecapRuns } = await import("../src/recap/store.js");
const { composeRecapMarkdown, RECAP_GENERATED_END, RECAP_GENERATED_START } = await import("../src/recap/markdown.js");
const {
  ensureRecapMirrorSchema,
  mirrorRelativePathFor,
  syncAllRecapsToMirror,
  syncRecapToMirror,
  validateMirrorRoot,
} = await import("../src/recap/mirror.js");
const { createDirectModelRecapExecutor } = await import("../src/recap/directModelExecutor.js");
const { createRecapRouter } = await import("../src/recap/router.js");
import type { ModelChatInvocationRequest } from "../src/recap/directModelExecutor.js";
import type { RecapExecutor } from "../src/recap/executor.js";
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
ensureModelGatewaySchema(hubSqlite);
ensureModelGatewayChatSchema(hubSqlite);
ensureRecapSchema(hubSqlite);
ensureRecapMirrorSchema(hubSqlite);

const alice = db.createUser({
  id: "rmd-alice",
  username: "rmd-alice",
  passwordHash: auth.hashPassword("alice-pass-123"),
  role: "admin",
});
const bob = db.createUser({
  id: "rmd-bob",
  username: "rmd-bob",
  passwordHash: auth.hashPassword("bob-pass-456"),
  role: "member",
});

const hostLocal = db.insertHost(alice.id, "rmd-host-local", { name: "Local Dev", kind: "local", enabled: true });

const API_SECRET = "sk-test-super-secret-direct-model-key-987654321";
const endpointRepo = new SqliteModelEndpointRepository(hubSqlite);
const endpointService = new ModelEndpointService({
  repository: endpointRepo,
  getMasterSecret: () => crypto.createHash("sha256").update(process.env.CODEX_HUB_SECRET!).digest(),
});

const aliceEndpoint = endpointService.createEndpoint(alice.id, {
  displayName: "Alice OpenAI",
  protocol: "openai-compatible-chat",
  baseUrl: "https://api.openai.example/v1",
  networkClass: "public-https",
  authMode: "bearer",
  credential: API_SECRET,
  enabled: true,
  models: [
    { modelId: "gpt-4o-mini", source: "manual", capabilities: { streaming: "supported" } },
    { modelId: "gpt-4o", source: "manual", capabilities: { streaming: "supported" } },
  ],
});

const disabledEndpoint = endpointService.createEndpoint(alice.id, {
  displayName: "Alice Disabled",
  protocol: "openai-compatible-chat",
  baseUrl: "http://127.0.0.1:11434/v1",
  networkClass: "loopback",
  authMode: "none",
  enabled: false,
  models: [{ modelId: "local-small", source: "manual", capabilities: { streaming: "supported" } }],
});

function makeDoc(
  periodKind: "daily" | "weekly" | "monthly" | "yearly",
  periodKey: string,
  generatedBody: string,
  revision = 1,
  notesBody = "",
) {
  return {
    periodKind,
    periodKey,
    generatedMarkdown: generatedBody,
    notesMarkdown: notesBody,
    fullMarkdown: composeRecapMarkdown({
      frontmatter: {
        period: periodKey,
        periodKind: periodKind === "yearly" ? "custom" : periodKind,
        timeZone: "UTC",
        cutoverHour: 0,
        scopeMode: "sovrel_only",
        status: "ready",
        revision,
        executor: "direct-model:gpt-4o",
        hosts: ["Local Dev"],
        generatedAt: "2026-07-01T23:00:00.000Z",
      },
      generatedBody,
      notesBody,
    }),
  };
}

function cookieFor(userId: string): string {
  return `ch_session=${encodeURIComponent(auth.createSessionToken(userId))}`;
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

test("mirrorRelativePathFor produces deterministic daily/weekly/monthly/yearly paths and blocks traversal", () => {
  assert.equal(mirrorRelativePathFor("daily", "2026-07-01"), "daily/2026/2026-07-01.md");
  assert.equal(mirrorRelativePathFor("weekly", "2026-W27"), "weekly/2026-W27.md");
  assert.equal(mirrorRelativePathFor("monthly", "2026-07"), "monthly/2026-07.md");
  assert.equal(mirrorRelativePathFor("yearly", "2026"), "yearly/2026.md");

  for (const [kind, bad] of [
    ["daily", "../2026-07-01"],
    ["daily", "2026-02-30"],
    ["weekly", "2026-W55"],
    ["weekly", "2026-W01/../evil"],
    ["monthly", "2026-13"],
    ["yearly", "2026/../../etc"],
    ["daily", "2026-07-01\u0000"],
  ] as const) {
    assert.throws(() => mirrorRelativePathFor(kind, bad), `Expected invalid periodKey for ${kind}:${bad}`);
  }
});

test("validateMirrorRoot enforces ADR 0018 containment against traversal, system roots, files, and symlink escapes", () => {
  const valid = validateMirrorRoot(mirrorRoot);
  assert.equal(valid.valid, true);

  const filePath = path.join(tmpRoot, "plain.txt");
  fs.writeFileSync(filePath, "hello", "utf8");
  assert.equal(validateMirrorRoot(filePath).valid, false);
  assert.equal(validateMirrorRoot("").valid, false);
  assert.equal(validateMirrorRoot("./relative/dir").valid, false);
  assert.equal(validateMirrorRoot(`${mirrorRoot}\u0000bad`).valid, false);
  assert.equal(validateMirrorRoot(`${mirrorRoot}${path.sep}..${path.sep}outside`).valid, false);
  assert.equal(validateMirrorRoot(`${mirrorRoot}/../outside`).valid, false);
  assert.equal(validateMirrorRoot("/").valid, false);
  assert.equal(validateMirrorRoot("C:\\").valid, false);
  assert.equal(validateMirrorRoot("C:\\Windows").valid, false);
  assert.equal(validateMirrorRoot("C:\\Windows\\System32").valid, false);
  assert.equal(validateMirrorRoot("/etc").valid, false);
  assert.equal(validateMirrorRoot("/proc").valid, false);
  assert.equal(validateMirrorRoot("/sys").valid, false);
  assert.equal(validateMirrorRoot("/usr").valid, false);
  assert.equal(validateMirrorRoot("/bin").valid, false);
  assert.equal(validateMirrorRoot("/sbin").valid, false);
  assert.equal(validateMirrorRoot("/dev").valid, false);

  // Symlink / junction root pointing outside its parent directory
  const nestedParent = path.join(tmpRoot, "sandbox-parent");
  fs.mkdirSync(nestedParent, { recursive: true });
  const escapeRootLink = path.join(nestedParent, "escape-link");
  fs.symlinkSync(outsideDir, escapeRootLink, process.platform === "win32" ? "junction" : "dir");
  const linkCheck = validateMirrorRoot(escapeRootLink);
  assert.equal(linkCheck.valid, false);
  if (!linkCheck.valid) assert.equal(linkCheck.code, "symlink_escape");

  // Symlinked intermediate directory inside an otherwise valid mirror root
  const subEscapeRoot = path.join(tmpRoot, "vault-sub-escape");
  fs.mkdirSync(subEscapeRoot, { recursive: true });
  fs.symlinkSync(outsideDir, path.join(subEscapeRoot, "daily"), process.platform === "win32" ? "junction" : "dir");
  const escapedWrite = syncRecapToMirror(subEscapeRoot, makeDoc("daily", "2026-07-05", "## Escape attempt"));
  assert.equal(escapedWrite.status, "error");
  if (escapedWrite.status === "error") assert.equal(escapedWrite.code, "symlink_escape");
  assert.equal(fs.existsSync(path.join(outsideDir, "2026", "2026-07-05.md")), false);
});

test("real-disk mirror writes all layouts, preserves external edits, skips unchanged, and refuses marker conflicts", async () => {
  const layoutRoot = path.join(tmpRoot, "layout-vault");
  fs.mkdirSync(layoutRoot, { recursive: true });

  const docs = [
    makeDoc("daily", "2026-07-01", "## Day 1\nInitial summary."),
    makeDoc("weekly", "2026-W27", "## Week 27"),
    makeDoc("monthly", "2026-07", "## July"),
    makeDoc("yearly", "2026", "## 2026"),
  ];
  for (const doc of docs) {
    const res = syncRecapToMirror(layoutRoot, doc);
    assert.equal(res.status, "synced");
  }
  assert.ok(fs.existsSync(path.join(layoutRoot, "daily", "2026", "2026-07-01.md")));
  assert.ok(fs.existsSync(path.join(layoutRoot, "weekly", "2026-W27.md")));
  assert.ok(fs.existsSync(path.join(layoutRoot, "monthly", "2026-07.md")));
  assert.ok(fs.existsSync(path.join(layoutRoot, "yearly", "2026.md")));

  // User edits file directly in Obsidian outside managed markers (both before and after!)
  const dailyFile = path.join(layoutRoot, "daily", "2026", "2026-07-01.md");
  const original = fs.readFileSync(dailyFile, "utf8");
  const edited = original
    .replace(RECAP_GENERATED_START, `> Top Obsidian callout\n\n${RECAP_GENERATED_START}`)
    .concat("\n## My External Notes\n- Kept across re-sync [[Project X]]\n");
  fs.writeFileSync(dailyFile, edited, "utf8");

  // Re-sync with updated generated content (rev 2)
  const res2 = syncRecapToMirror(layoutRoot, makeDoc("daily", "2026-07-01", "## Day 1\nUpdated v2 summary.", 2));
  assert.equal(res2.status, "synced");
  const afterResync = fs.readFileSync(dailyFile, "utf8");
  assert.ok(afterResync.includes("revision: 2"));
  assert.ok(afterResync.includes("Updated v2 summary."));
  assert.equal(afterResync.includes("Initial summary."), false);
  assert.ok(afterResync.includes("> Top Obsidian callout"));
  assert.ok(afterResync.includes("## My External Notes\n- Kept across re-sync [[Project X]]"));

  // Re-sync identical rev 2 -> skipped unchanged
  const res3 = syncRecapToMirror(layoutRoot, makeDoc("daily", "2026-07-01", "## Day 1\nUpdated v2 summary.", 2));
  assert.equal(res3.status, "skipped");

  // Corrupted / missing / duplicated / reordered markers produce marker_conflict without overwriting
  const badCases = [
    { key: "2026-07-10", content: "# Plain manual file without markers\nKeep me!" },
    { key: "2026-07-11", content: `${RECAP_GENERATED_START}\na\n${RECAP_GENERATED_START}\n${RECAP_GENERATED_END}` },
    { key: "2026-07-12", content: `${RECAP_GENERATED_END}\nflipped\n${RECAP_GENERATED_START}` },
    { key: "2026-07-13", content: `${RECAP_GENERATED_START}\nmissing end marker` },
  ];
  for (const bad of badCases) {
    const targetDir = path.join(layoutRoot, "daily", "2026");
    fs.mkdirSync(targetDir, { recursive: true });
    const target = path.join(targetDir, `${bad.key}.md`);
    fs.writeFileSync(target, bad.content, "utf8");
    const conflictRes = syncRecapToMirror(layoutRoot, makeDoc("daily", bad.key, "## Should not overwrite"));
    assert.equal(conflictRes.status, "conflict");
    if (conflictRes.status === "conflict") {
      assert.equal(conflictRes.code, "marker_conflict");
      assert.ok(conflictRes.existingDigest.length === 64);
    }
    assert.equal(fs.readFileSync(target, "utf8"), bad.content);
  }

  // syncAllRecapsToMirror summarizes synced, skipped, conflicts, errors accurately
  const summary = await syncAllRecapsToMirror(alice.id, layoutRoot, () => [
    makeDoc("daily", "2026-07-01", "## Day 1\nUpdated v2 summary.", 2), // skipped
    makeDoc("daily", "2026-07-02", "## Day 2\nBrand new."), // synced
    makeDoc("daily", "2026-07-10", "## Conflict"), // conflict
  ]);
  assert.deepEqual(summary.totals, { synced: 1, skipped: 1, conflicts: 1, errors: 0 });
  assert.equal(summary.conflicts[0]?.code, "marker_conflict");
});

test("HTTP integration covers mirror config, auto-mirror conflict surfacing, sync-all, and Direct Model executor with token usage and isolation", async () => {
  const httpVault = path.join(tmpRoot, "http-vault");
  fs.mkdirSync(httpVault, { recursive: true });

  const session: UnifiedSessionSummary = {
    id: "dm-s1",
    nativeId: "dm-s1",
    hostId: hostLocal.id,
    provider: "codex",
    backend: "codex-rpc",
    title: "Refactor mirror",
    preview: "Refactor mirror",
    cwd: "/repo/sovrel",
    status: "idle",
    updatedAt: Date.parse("2026-07-20T10:00:00Z"),
    createdAt: Date.parse("2026-07-20T09:00:00Z"),
    model: "test-model",
    readOnly: true,
  };
  recordSovrelSessionTouch({ userId: alice.id, hostId: hostLocal.id, provider: "codex", nativeId: "dm-s1", sourceKind: "cli" }, hubSqlite);

  const reader: UnifiedTranscriptReader = {
    async listSessions(_uid: string, opts: UnifiedListOptions) {
      return { hostId: opts.hostId, sessions: opts.hostId === hostLocal.id ? [session] : [], warnings: [], truncated: false };
    },
    async readSession(_uid: string, opts: UnifiedReadOptions): Promise<UnifiedTranscriptReadResult> {
      return {
        hostId: opts.hostId, sessionId: opts.sessionId, nativeId: session.nativeId,
        provider: "codex", backend: "codex-rpc", title: session.title, preview: session.preview,
        status: "idle", cwd: "sovrel", updatedAt: session.updatedAt, createdAt: session.createdAt,
        readOnly: true, warnings: [], truncated: false, hasOlder: false, redacted: true,
        turns: [{
          id: "t1", status: "completed",
          startedAt: Date.parse("2026-07-20T10:00:00Z"), completedAt: Date.parse("2026-07-20T10:01:00Z"),
          timestampApproximate: false,
          items: [
            { role: "user", type: "message", text: "Implement local mirror and Direct Model" },
            { role: "assistant", type: "message", text: "Implemented with real-disk tests." },
          ],
        }],
      };
    },
  };

  let cliCalls = 0;
  const fakeCliExecutor: RecapExecutor = {
    async summarizeSessionMicro() {
      cliCalls += 1;
      throw new Error("CLI executor must NOT be called for direct-model");
    },
    async synthesizeRecap() {
      cliCalls += 1;
      throw new Error("CLI executor must NOT be called for direct-model");
    },
  };

  const dmCalls: ModelChatInvocationRequest[] = [];
  const fakeInvoker = async (req: ModelChatInvocationRequest) => {
    dmCalls.push(req);
    if (req.modelId === "gpt-4o-mini") {
      return {
        text: "Refactored mirror with path containment.",
        promptTokens: 120,
        completionTokens: 30,
        totalTokens: 150,
        durationMs: 45,
      };
    }
    return {
      text: "## Daily Summary\n\n- Built local Markdown mirror\n- Enabled Direct Model executor",
      promptTokens: 400,
      completionTokens: 110,
      totalTokens: 510,
      durationMs: 180,
    };
  };

  const server = await startTestServer(
    createRecapRouter({
      database: hubSqlite,
      collectorDeps: { database: hubSqlite, reader, autoBackfill: false },
      executor: fakeCliExecutor,
      modelChatInvoker: fakeInvoker,
    }),
  );

  try {
    const aliceCookie = cookieFor(alice.id);
    const bobCookie = cookieFor(bob.id);

    // 1. Validate & save mirror config; reject traversal and OS root
    const badPut = await fetch(`${server.baseUrl}/api/recap/mirror/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: aliceCookie },
      body: JSON.stringify({ enabled: true, rootDir: `${httpVault}/../escape` }),
    });
    assert.equal(badPut.status, 400);

    const goodPut = await fetch(`${server.baseUrl}/api/recap/mirror/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: aliceCookie },
      body: JSON.stringify({ enabled: true, rootDir: httpVault }),
    });
    assert.equal(goodPut.status, 200);
    assert.equal((await goodPut.json()).config.enabled, true);

    // Bob does not see Alice's mirror config
    const bobCfg = await (await fetch(`${server.baseUrl}/api/recap/mirror/config`, { headers: { Cookie: bobCookie } })).json();
    assert.equal(bobCfg.config.enabled, false);
    assert.equal(bobCfg.config.rootDir, null);

    // 2. List Direct Model endpoints safely (no API key, envelope, or hint leaked; Bob sees none)
    const modelsRes = await fetch(`${server.baseUrl}/api/recap/executors/models`, { headers: { Cookie: aliceCookie } });
    assert.equal(modelsRes.status, 200);
    const modelsText = await modelsRes.text();
    assert.equal(modelsText.includes(API_SECRET), false);
    assert.equal(modelsText.includes("envelope"), false);
    assert.equal(modelsText.includes("credentialHint"), false);
    const modelsBody = JSON.parse(modelsText);
    assert.equal(modelsBody.endpoints.length, 2);

    const bobModels = await (await fetch(`${server.baseUrl}/api/recap/executors/models`, { headers: { Cookie: bobCookie } })).json();
    assert.deepEqual(bobModels.endpoints, []);

    // 3. Validate Direct Model config (valid, disabled, invalid model, cross-user)
    const dmConfig = {
      endpointId: aliceEndpoint.id,
      microModel: "gpt-4o-mini",
      synthesisModel: "gpt-4o",
    };
    const validDm = await (await fetch(`${server.baseUrl}/api/recap/executors/direct-model/validate`, {
      method: "POST", headers: { "Content-Type": "application/json", Cookie: aliceCookie },
      body: JSON.stringify(dmConfig),
    })).json();
    assert.equal(validDm.available, true);

    const disabledCheck = await (await fetch(`${server.baseUrl}/api/recap/executors/direct-model/validate`, {
      method: "POST", headers: { "Content-Type": "application/json", Cookie: aliceCookie },
      body: JSON.stringify({ endpointId: disabledEndpoint.id, microModel: "local-small", synthesisModel: "local-small" }),
    })).json();
    assert.equal(disabledCheck.available, false);

    const bobCrossCheck = await (await fetch(`${server.baseUrl}/api/recap/executors/direct-model/validate`, {
      method: "POST", headers: { "Content-Type": "application/json", Cookie: bobCookie },
      body: JSON.stringify(dmConfig),
    })).json();
    assert.equal(bobCrossCheck.available, false);
    assert.equal(bobCrossCheck.errors[0]?.code, "endpoint_not_found");

    // 4. Generate recap using Direct Model executor (independent micro + synthesis models)
    const saveSettings = await fetch(`${server.baseUrl}/api/recap/settings`, {
      method: "PUT", headers: { "Content-Type": "application/json", Cookie: aliceCookie },
      body: JSON.stringify({ executorKind: "direct-model", directModel: dmConfig }),
    });
    assert.equal(saveSettings.status, 200);

    const genRes = await fetch(`${server.baseUrl}/api/recap/generate`, {
      method: "POST", headers: { "Content-Type": "application/json", Cookie: aliceCookie },
      body: JSON.stringify({ periodKind: "daily", periodKey: "2026-07-20" }),
    });
    assert.equal(genRes.status, 200);
    const genRaw = await genRes.text();
    assert.equal(genRaw.includes(API_SECRET), false);
    const gen = JSON.parse(genRaw);

    assert.equal(cliCalls, 0, "Direct Model path must NOT invoke CLI executor");
    assert.equal(dmCalls.length, 2);
    assert.equal(dmCalls[0]?.modelId, "gpt-4o-mini");
    assert.equal(dmCalls[1]?.modelId, "gpt-4o");
    assert.equal(gen.document.executor.kind, "direct-model");
    assert.equal(gen.document.executor.sessionId, null);
    assert.equal(gen.document.executor.endpointId, aliceEndpoint.id);
    assert.equal(gen.document.executor.microModel, "gpt-4o-mini");
    assert.equal(gen.document.executor.synthesisModel, "gpt-4o");
    assert.equal(gen.document.executor.usage.promptTokens, 520);
    assert.equal(gen.document.executor.usage.completionTokens, 140);
    assert.equal(gen.document.executor.usage.totalTokens, 660);
    assert.equal(gen.document.executor.usage.durationMs, 225);
    assert.equal(gen.document.executor.usage.calls.length, 2);

    // Also persisted in recap_runs.usage_json
    const runs = listRecapRuns(alice.id, { periodKey: "2026-07-20" }, hubSqlite);
    assert.equal(runs[0]?.usage?.totalTokens, 660);
    assert.equal(runs[0]?.sessionId, null);

    // Auto-mirror wrote real file on disk
    const mirroredPath = path.join(httpVault, "daily", "2026", "2026-07-20.md");
    assert.equal(gen.mirrorStatus.status, "synced");
    assert.ok(fs.existsSync(mirroredPath));
    assert.ok(fs.readFileSync(mirroredPath, "utf8").includes("Enabled Direct Model executor"));

    // 5. Corrupt local mirror markers -> regenerate STILL succeeds in SQLite, surfaces marker_conflict, preserves file!
    const corruptedText = "# Corrupted local edit\nNo managed markers here!";
    fs.writeFileSync(mirroredPath, corruptedText, "utf8");
    const regenRes = await fetch(`${server.baseUrl}/api/recap/generate`, {
      method: "POST", headers: { "Content-Type": "application/json", Cookie: aliceCookie },
      body: JSON.stringify({ periodKind: "daily", periodKey: "2026-07-20" }),
    });
    assert.equal(regenRes.status, 200);
    const regen = await regenRes.json();
    assert.equal(regen.document.revision, 2);
    assert.equal(regen.mirrorStatus.status, "conflict");
    assert.equal(regen.mirrorStatus.code, "marker_conflict");
    assert.equal(fs.readFileSync(mirroredPath, "utf8"), corruptedText);

    // 6. sync-all surfaces conflict accurately
    const syncAll = await (await fetch(`${server.baseUrl}/api/recap/mirror/sync-all`, {
      method: "POST", headers: { "Content-Type": "application/json", Cookie: aliceCookie },
      body: JSON.stringify({}),
    })).json();
    assert.equal(syncAll.totals.conflicts, 1);

    // 7. Bob cannot use Alice's Direct Model endpoint when generating (even with sessions)
    const bobDirectExec = createDirectModelRecapExecutor({ database: hubSqlite, invoker: fakeInvoker });
    await assert.rejects(
      () =>
        bobDirectExec.synthesizeRecap({
          userId: bob.id,
          periodKind: "daily",
          periodKey: "2026-07-20",
          window: {
            dateKey: "2026-07-20", timeZone: "UTC", cutoverHour: 0,
            windowStartMs: 0, windowEndMs: 86_400_000,
            windowStartIso: "2026-07-20T00:00:00.000Z", windowEndIso: "2026-07-21T00:00:00.000Z",
            durationHours: 24,
          },
          scope: {
            mode: "sovrel_only", includeSovrelCli: true, includeDirectModels: true, includeMeetings: true,
            hostIds: null, providers: [], excludeWorkspaceIds: [], excludeHostIds: [],
            excludeSideChats: true, excludeRecapSelf: true,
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
              mode: "sovrel_only", includeSovrelCli: true, includeDirectModels: true, includeMeetings: true,
              hostIds: null, providers: [], excludeWorkspaceIds: [], excludeHostIds: [],
              excludeSideChats: true, excludeRecapSelf: true,
            },
            timeZone: "UTC", cutoverHour: 0, executorKind: "direct-model",
            cliHostId: null, cliProvider: "codex", cliModel: null, cliEffort: null,
            directModel: dmConfig, promptTemplate: "Summarize day", timeoutMs: 30_000,
          },
          warnings: [],
        }),
      (err: unknown) => err instanceof Error && /not found/i.test(err.message),
    );

    // 8. Notes update also surfaces mirrorStatus (non-fatal conflict)
    const notesRes = await fetch(`${server.baseUrl}/api/recap/documents/daily/2026-07-20/notes`, {
      method: "PUT", headers: { "Content-Type": "application/json", Cookie: aliceCookie },
      body: JSON.stringify({ notesMarkdown: "Hand note in Sovrel" }),
    });
    assert.equal(notesRes.status, 200);
    const notesBody = await notesRes.json();
    assert.equal(notesBody.document.revision, 3);
    assert.equal(notesBody.mirrorStatus.status, "conflict");
    assert.equal(notesBody.mirrorStatus.code, "marker_conflict");
    assert.equal(fs.readFileSync(mirroredPath, "utf8"), corruptedText);

    // Also test empty Bob HTTP generation returns empty cleanly without calling invoker
    const bobGen = await fetch(`${server.baseUrl}/api/recap/generate`, {
      method: "POST", headers: { "Content-Type": "application/json", Cookie: bobCookie },
      body: JSON.stringify({
        periodKind: "daily",
        periodKey: "2026-07-20",
        overrides: { executorKind: "direct-model", directModel: dmConfig },
      }),
    });
    assert.equal(bobGen.status, 200);
    const bobGenBody = await bobGen.json();
    assert.equal(bobGenBody.document.status, "empty");
  } finally {
    await server.close();
  }
});
