import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express, { type Request } from "express";
import { listenOnEphemeralPort } from "./ephemeral-port.js";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-agy-swarm-"));
const dataDir = path.join(tempRoot, "hub-data");
const agyAppDataDir = path.join(tempRoot, "agy-appdata");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(path.join(agyAppDataDir, "brain"), { recursive: true });

process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "agy-swarm-test-secret";
process.env.CODEX_HUB_AGY_APP_DATA_DIR = agyAppDataDir;

const db = await import("../src/db.js");
const auth = await import("../src/auth.js");
const { agyRouter } = await import("../src/routes/agy.js");
const {
  MAX_BOARD_MESSAGES,
  MAX_MESSAGE_TEXT_CHARS,
  MAX_SSE_BOARD_DELTA,
  MAX_SWARM_MEMBERS,
  MAX_SWARM_SNAPSHOT_BYTES,
  applySwarmSnapshotFirewall,
  assembleAgySwarmSnapshot,
  clearAgySwarmCache,
  collectLocalAgySwarm,
  redactSwarmText,
  startAgySwarmStream,
  validateAgyConversationId,
} = await import("../src/agySwarm/index.js");

const SWARM_CID = "c62d83f8-e959-47db-b035-184c27c44e42";
const PLAIN_CID = "11111111-2222-4333-8444-555555555555";
const TRUNC_CID = "22222222-3333-4444-8555-666666666666";
const PARTIAL_CID = "33333333-4444-4555-8666-777777777777";
const SSE_CID = "44444444-5555-4666-8777-888888888888";

function writeSwarmFixture(
  cid: string,
  files: {
    swarm?: string;
    members?: string;
    plan?: string;
    board?: string;
  },
): string {
  const dir = path.join(agyAppDataDir, "brain", cid, ".system_generated", "swarm");
  fs.mkdirSync(dir, { recursive: true });
  if (files.swarm !== undefined) fs.writeFileSync(path.join(dir, "swarm.json"), files.swarm, "utf8");
  if (files.members !== undefined) {
    fs.writeFileSync(path.join(dir, "members.json"), files.members, "utf8");
  }
  if (files.plan !== undefined) fs.writeFileSync(path.join(dir, "plan.json"), files.plan, "utf8");
  if (files.board !== undefined) {
    fs.writeFileSync(path.join(dir, "board.jsonl"), files.board, "utf8");
  }
  return dir;
}

writeSwarmFixture(SWARM_CID, {
  swarm: JSON.stringify({
    version: 1,
    backend: "local",
    swarm_id: SWARM_CID,
    created_at: "2026-12-04T01:20:13Z",
  }),
  members: JSON.stringify({
    title: "Sovrel UI v2 & AGY Swarm (C:\\Users\\admin\\secret)",
    members: {
      coordinator: {
        conversation_id: SWARM_CID,
        role: "coordinator",
        desired_state: "RUNNING",
        applied_model: "gemini-4-neon-high",
        workspace_mode: "inherit",
        phase: "RUNNING",
        wake_mode: "working",
        last_read_seq: 3,
        killed: false,
        worktree_path: "C:\\Users\\admin\\should-never-leak",
      },
      monitor: {
        conversation_id: "888bd18c-6019-4155-a1d8-097b00141d44",
        role: "worker",
        desired_state: "RUNNING",
        model: "gemini-4-neon-high",
        workspace_mode: "inherit",
        phase: "RUNNING",
        wake_mode: "mentions",
        killed: false,
      },
      "worker-done": {
        conversation_id: "e94a6c89-74f2-48df-b697-70537815bd81",
        role: "worker",
        desired_state: "KILLED",
        model: "gemini-4-neon-high",
        workspace_mode: "share",
        phase: "KILLED",
        wake_mode: "working",
        killed: true,
      },
      "worker-stopped": {
        role: "worker",
        desired_state: "STOPPED",
        phase: "STOPPED",
        workspace_mode: "branch",
        model: "gemini-4-neon-high",
        killed: false,
      },
    },
  }),
  plan: JSON.stringify({
    goal: {
      title: "Build AGY Swarm Observability",
      line: "Read from /root/.gemini/antigravity-cli/conversations/test.db safely.",
    },
    tasks: {
      "worker-done": "Audit schema in server/src/agy.ts",
      monitor: "Watch swarm health",
      "worker-stopped": "Await next wave",
    },
    threads: [
      {
        id: "t-backend",
        title: "AGY Swarm Backend (#38)",
        goal: "Deliver read-only redacted swarm API",
        tasks: ["worker-done"],
      },
    ],
  }),
  board: [
    JSON.stringify({
      seq: 1,
      agent: "coordinator",
      kind: "brief",
      text: "@worker-done Inspect C:\\Users\\admin\\.gemini\\antigravity-cli\\brain\\foo and repo server/src/agy.ts",
      time: "2026-12-04 09:20:18",
      request_id: "req-1",
    }),
    JSON.stringify({
      seq: 2,
      agent: "worker-done",
      text: "@coordinator [done] Verified https://github.com/piqiuni/ai-agent-workspace with Bearer secret_token_12345678 and ghp_abcdefghijklmnopqrstuvwxyz1234",
      time: "2026-12-04 09:23:59",
      request_id: "req-2",
    }),
    JSON.stringify({
      seq: 3,
      agent: "monitor",
      text: "@all healthy status; contact dev@example.com; token=supersecretvalue999",
      time: "2026-12-04 09:25:00",
      request_id: "req-3",
    }),
  ].join("\n"),
});

writeSwarmFixture(TRUNC_CID, {
  swarm: JSON.stringify({ version: 1, backend: "local", swarm_id: TRUNC_CID }),
  members: JSON.stringify({
    title: "Truncated Tail Test",
    members: {
      coordinator: { role: "coordinator", phase: "RUNNING", wake_mode: "working", killed: false },
    },
  }),
  board:
    JSON.stringify({ seq: 1, agent: "coordinator", text: "first line", time: "2026-12-04 10:00:00" }) +
    "\n" +
    JSON.stringify({ seq: 2, agent: "coordinator", text: "second line", time: "2026-12-04 10:01:00" }) +
    '\n{"seq":3,"agent":"coordinator","text":"incomplete trailing write',
});

writeSwarmFixture(PARTIAL_CID, {
  swarm: JSON.stringify({ version: 1, backend: "local", swarm_id: PARTIAL_CID }),
  plan: "{not valid json",
});

db.createUser({
  id: "swarm-user",
  username: "swarm-user",
  passwordHash: "hash",
  role: "member",
});

db.insertHost("swarm-user", "local-agy", {
  name: "Local AGY",
  kind: "local",
  agyBin: process.execPath,
  enabled: true,
});

db.insertHost("swarm-user", "disabled-agy", {
  name: "Disabled AGY",
  kind: "local",
  agyBin: process.execPath,
  enabled: false,
});

db.insertHost("swarm-user", "codex-only", {
  name: "Codex Only",
  kind: "agent",
  providers: ["codex"],
  enabled: true,
});

db.insertHost("swarm-user", "remote-agent-offline", {
  name: "Remote Offline Agent",
  kind: "agent",
  providers: ["codex", "agy"],
  enabled: true,
});

const app = express();
app.use(express.json());
app.use((req: Request, _res, next) => {
  const header = req.headers.cookie;
  const cookies: Record<string, string> = {};
  if (header) {
    for (const part of header.split(";")) {
      const idx = part.indexOf("=");
      if (idx < 0) continue;
      cookies[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
    }
  }
  (req as Request & { cookies: Record<string, string> }).cookies = cookies;
  next();
});
app.use("/api/hosts", agyRouter);

const { server, url: baseUrl } = await listenOnEphemeralPort(() => createServer(app));
const cookie = `ch_session=${auth.createSessionToken("swarm-user")}`;

async function apiGet(pathname: string, withCookie = true) {
  const headers: Record<string, string> = {};
  if (withCookie) headers.cookie = cookie;
  const res = await fetch(`${baseUrl}${pathname}`, { headers });
  const text = await res.text();
  return {
    status: res.status,
    body: text ? (JSON.parse(text) as Record<string, unknown>) : null,
  };
}

test.after(async () => {
  server.close();
  await once(server, "close").catch(() => undefined);
  try {
    db.db.close();
  } catch {
    /* already closed */
  }
  await fsp.rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("parses real AGY swarm files, projects whitelisted DTO, and redacts secrets & paths", async () => {
  const res = await collectLocalAgySwarm(agyAppDataDir, SWARM_CID);
  assert.equal(res.warning, null);
  assert.ok(res.swarm);
  const swarm = res.swarm;

  assert.equal(swarm.conversationId, SWARM_CID);
  assert.equal(swarm.summary.hasSwarm, true);
  assert.equal(swarm.summary.activeCount, 1);
  assert.equal(swarm.summary.waitingCount, 1);
  assert.equal(swarm.summary.stoppedCount, 1);
  assert.equal(swarm.summary.killedCount, 1);
  assert.equal(swarm.summary.totalMembers, 4);
  assert.equal(swarm.summary.boardHeadSeq, 3);
  assert.equal(swarm.summary.planTotal, 3);
  assert.equal(swarm.summary.planDone, 1);
  assert.ok(swarm.summary.title?.includes("[path-redacted]"));
  assert.ok(!swarm.summary.title?.includes("C:\\Users\\admin"));

  // Deterministic member ordering: coordinator first, then working, waiting, stopped, killed
  assert.deepEqual(
    swarm.members.map((m) => [m.name, m.role, m.state, m.workspaceMode]),
    [
      ["coordinator", "coordinator", "working", "inherit"],
      ["monitor", "worker", "waiting", "inherit"],
      ["worker-stopped", "worker", "stopped", "branch"],
      ["worker-done", "worker", "killed", "share"],
    ],
  );
  // Strict whitelist: internal fields must not leak
  for (const member of swarm.members) {
    assert.equal("worktree_path" in member, false);
    assert.equal("conversation_id" in member, false);
    assert.equal("last_read_seq" in member, false);
  }
  const doneMember = swarm.members.find((m) => m.name === "worker-done")!;
  assert.equal(doneMember.lastSeq, 2);
  assert.ok(doneMember.lastActiveAt && doneMember.lastActiveAt > 0);
  assert.equal(doneMember.briefPreview, "Audit schema in server/src/agy.ts");

  // Plan parsed from goal/tasks/threads and redacted
  assert.ok(swarm.plan);
  assert.equal(swarm.plan.title, "Build AGY Swarm Observability");
  assert.equal(swarm.plan.steps.length, 3);
  assert.equal(swarm.plan.steps.find((s) => s.title.startsWith("worker-done:"))?.status, "done");
  assert.equal(swarm.plan.steps.find((s) => s.title.startsWith("monitor:"))?.status, "in_progress");
  assert.equal(
    swarm.plan.steps.find((s) => s.title.startsWith("worker-stopped:"))?.status,
    "pending",
  );
  assert.ok(swarm.plan.summaryMarkdown?.includes("[path-redacted]"));
  assert.ok(!swarm.plan.summaryMarkdown?.includes("/root/.gemini"));

  // Board messages parsed, mentions extracted without email false positives, secrets & paths redacted
  assert.equal(swarm.board.headSeq, 3);
  assert.equal(swarm.board.sinceSeq, 0);
  assert.equal(swarm.board.hasMore, false);
  assert.equal(swarm.board.messages.length, 3);

  const [m1, m2, m3] = swarm.board.messages;
  assert.equal(m1.kind, "brief");
  assert.deepEqual(m1.mentions, ["worker-done"]);
  assert.ok(m1.text.includes("[path-redacted]"));
  assert.ok(m1.text.includes("server/src/agy.ts"));
  assert.ok(!m1.text.includes("C:\\Users\\admin"));

  assert.equal(m2.kind, "message");
  assert.deepEqual(m2.mentions, ["coordinator"]);
  assert.ok(m2.text.includes("https://github.com/piqiuni/ai-agent-workspace"));
  assert.ok(m2.text.includes("[REDACTED]"));
  assert.ok(!m2.text.includes("secret_token_12345678"));
  assert.ok(!m2.text.includes("ghp_abcdefghijklmnopqrstuvwxyz1234"));

  assert.deepEqual(m3.mentions, ["all"]);
  assert.ok(!m3.mentions.includes("example"));
  assert.ok(m3.text.includes("token=[REDACTED]"));
  assert.ok(!m3.text.includes("supersecretvalue999"));
});

test("gracefully degrades for non-Swarm conversations, missing files, and truncated JSONL tail", async () => {
  const plain = await collectLocalAgySwarm(agyAppDataDir, PLAIN_CID);
  assert.deepEqual(plain, { swarm: null, warning: null });

  const truncated = await collectLocalAgySwarm(agyAppDataDir, TRUNC_CID);
  assert.ok(truncated.swarm);
  assert.equal(truncated.swarm.board.headSeq, 2);
  assert.equal(truncated.swarm.board.messages.length, 2);
  assert.equal(truncated.swarm.board.messages[1].text, "second line");

  const partial = await collectLocalAgySwarm(agyAppDataDir, PARTIAL_CID);
  assert.ok(partial.swarm);
  assert.equal(partial.swarm.members.length, 0);
  assert.equal(partial.swarm.plan, null);
  assert.equal(partial.swarm.board.messages.length, 0);
  assert.match(partial.warning ?? "", /plan\.json/);
});

test("validates UUIDs strictly and blocks path traversal and escaping symlinks", async () => {
  for (const bad of [
    "../../etc/passwd",
    "..\\..\\Windows\\System32",
    "not-a-uuid",
    "agy:../c62d83f8-e959-47db-b035-184c27c44e42",
    `${SWARM_CID}/extra`,
    "",
  ]) {
    assert.throws(() => validateAgyConversationId(bad), /invalid AGY conversation id/);
  }
  assert.equal(validateAgyConversationId(`agy:${SWARM_CID.toUpperCase()}`), SWARM_CID);

  // Symlink escape check (skip only if OS denies symlink creation without admin)
  const escapeCid = "99999999-aaaa-4bbb-8ccc-dddddddddddd";
  const outsideDir = path.join(tempRoot, "outside-secret");
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, "swarm.json"), JSON.stringify({ version: 1 }), "utf8");
  const parentDir = path.join(agyAppDataDir, "brain", escapeCid, ".system_generated");
  fs.mkdirSync(parentDir, { recursive: true });
  let symlinkCreated = false;
  try {
    fs.symlinkSync(outsideDir, path.join(parentDir, "swarm"), "junction");
    symlinkCreated = true;
  } catch {
    symlinkCreated = false;
  }
  if (symlinkCreated) {
    await assert.rejects(
      collectLocalAgySwarm(agyAppDataDir, escapeCid),
      /escapes controlled root/,
    );
  }
});

test("firewall redacts all secret & path patterns and enforces 128 KiB budget dropping earliest messages", () => {
  const sample = [
    "Bearer eyJhbGciOiJIUzI1NiJ9.payload123456.signature123",
    "github_pat_11ABCDEF0123456789_secret",
    "sk-proj-abc1234567890XYZ",
    "AIzaSyDummyGoogleApiKey1234567890",
    "xoxb-1234567890-abcdef123456",
    "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
    "secret=my_top_secret password='hunter2'",
    "C:\\Users\\admin\\AppData\\file.db",
    "/home/alice/.gemini/antigravity-cli/conversations/test.db",
    "file:///C:/Users/admin/secret.txt",
  ].join("\n");
  const redacted = redactSwarmText(sample);
  for (const forbidden of [
    "eyJhbGciOiJIUzI1NiJ9",
    "github_pat_",
    "sk-proj-",
    "AIzaSy",
    "xoxb-",
    "MIIEpAIBAAKCAQEA",
    "my_top_secret",
    "hunter2",
    "C:\\Users\\admin",
    "/home/alice",
    "file:///C:",
  ]) {
    assert.equal(redacted.includes(forbidden), false, `expected ${forbidden} to be redacted`);
  }
  assert.ok(redacted.includes("[REDACTED]"));
  assert.ok(redacted.includes("[path-redacted]"));

  // >128 KiB snapshot with 100 long messages & >64 members
  const manyMembers = Array.from({ length: 70 }, (_, idx) => ({
    name: `worker-${String(idx).padStart(2, "0")}`,
    role: "worker" as const,
    model: "gemini-4-neon-high",
    state: "working" as const,
    workspaceMode: "inherit" as const,
    briefPreview: "b".repeat(300),
    lastSeq: idx + 1,
    lastActiveAt: 1_700_000_000_000,
  }));
  const manyMessages = Array.from({ length: MAX_BOARD_MESSAGES }, (_, idx) => ({
    seq: idx + 1,
    agent: "coordinator",
    kind: "message" as const,
    text: `msg-${idx + 1} ` + "x".repeat(MAX_MESSAGE_TEXT_CHARS + 500),
    truncated: false,
    mentions: ["all"],
    timestamp: 1_700_000_000_000 + idx * 1000,
  }));

  const firewalled = applySwarmSnapshotFirewall({
    conversationId: SWARM_CID,
    summary: {
      hasSwarm: true,
      title: "Big Swarm",
      activeCount: 70,
      waitingCount: 0,
      stoppedCount: 0,
      killedCount: 0,
      totalMembers: 70,
      boardHeadSeq: MAX_BOARD_MESSAGES,
      planDone: 0,
      planTotal: 0,
      updatedAt: 1_700_000_100_000,
    },
    members: manyMembers,
    plan: null,
    board: {
      headSeq: MAX_BOARD_MESSAGES,
      sinceSeq: 0,
      hasMore: false,
      messages: manyMessages,
    },
    truncated: false,
    collectedAt: Date.now(),
  });

  const finalBytes = Buffer.byteLength(JSON.stringify(firewalled), "utf8");
  assert.ok(finalBytes <= MAX_SWARM_SNAPSHOT_BYTES, `expected <= 128 KiB, got ${finalBytes}`);
  assert.equal(firewalled.truncated, true);
  assert.equal(firewalled.board.hasMore, true);
  assert.equal(firewalled.members.length, MAX_SWARM_MEMBERS);
  assert.equal(firewalled.summary.totalMembers, 70);
  // Earliest messages dropped, newest message retained
  assert.ok(firewalled.board.messages.length > 0);
  assert.ok(firewalled.board.messages[0].seq > 1);
  assert.equal(firewalled.board.messages.at(-1)?.seq, MAX_BOARD_MESSAGES);
  assert.ok((firewalled.board.messages.at(-1)?.text.length ?? 0) <= MAX_MESSAGE_TEXT_CHARS);
  assert.equal(firewalled.board.messages.at(-1)?.truncated, true);
});

test("HTTP GET /api/hosts/:id/agy/conversations/:cid/swarm validates params, enforces status codes, and stays read-only", async () => {
  clearAgySwarmCache();

  // 401 unauthenticated
  const unauth = await apiGet(`/api/hosts/local-agy/agy/conversations/${SWARM_CID}/swarm`, false);
  assert.equal(unauth.status, 401);

  // 200 valid swarm
  const ok = await apiGet(`/api/hosts/local-agy/agy/conversations/${SWARM_CID}/swarm`);
  assert.equal(ok.status, 200);
  const swarm = ok.body?.swarm as Record<string, unknown>;
  assert.ok(swarm);
  assert.equal(swarm.conversationId, SWARM_CID);
  assert.equal(ok.body?.warning, null);

  // Query parameters: sinceSeq=1, limit=1, includePlan=0, refresh=1
  const paged = await apiGet(
    `/api/hosts/local-agy/agy/conversations/${SWARM_CID}/swarm?sinceSeq=1&limit=1&includePlan=0&refresh=1`,
  );
  assert.equal(paged.status, 200);
  const pagedSwarm = paged.body?.swarm as {
    plan: unknown;
    board: { sinceSeq: number; hasMore: boolean; messages: Array<{ seq: number }> };
  };
  assert.equal(pagedSwarm.plan, null);
  assert.equal(pagedSwarm.board.sinceSeq, 1);
  assert.equal(pagedSwarm.board.hasMore, true);
  assert.deepEqual(
    pagedSwarm.board.messages.map((m) => m.seq),
    [2],
  );

  // 200 normal non-Swarm conversation returns null (no 404 noise)
  const plain = await apiGet(`/api/hosts/local-agy/agy/conversations/${PLAIN_CID}/swarm`);
  assert.equal(plain.status, 200);
  assert.deepEqual(plain.body, { swarm: null, warning: null });

  // 400 invalid cid & invalid query params
  const badCid = await apiGet(`/api/hosts/local-agy/agy/conversations/not-a-uuid/swarm`);
  assert.equal(badCid.status, 400);
  const traversalCid = await apiGet(
    `/api/hosts/local-agy/agy/conversations/${encodeURIComponent("../../etc/passwd")}/swarm`,
  );
  assert.equal(traversalCid.status, 400);
  const badLimit = await apiGet(
    `/api/hosts/local-agy/agy/conversations/${SWARM_CID}/swarm?limit=101`,
  );
  assert.equal(badLimit.status, 400);
  const badSince = await apiGet(
    `/api/hosts/local-agy/agy/conversations/${SWARM_CID}/swarm?sinceSeq=-5`,
  );
  assert.equal(badSince.status, 400);
  const badPlan = await apiGet(
    `/api/hosts/local-agy/agy/conversations/${SWARM_CID}/swarm?includePlan=true`,
  );
  assert.equal(badPlan.status, 400);

  // 404 missing host or host without AGY/ACP
  const missingHost = await apiGet(`/api/hosts/no-such-host/agy/conversations/${SWARM_CID}/swarm`);
  assert.equal(missingHost.status, 404);
  const noAgyHost = await apiGet(`/api/hosts/codex-only/agy/conversations/${SWARM_CID}/swarm`);
  assert.equal(noAgyHost.status, 404);

  // 409 disabled host
  const disabledHost = await apiGet(
    `/api/hosts/disabled-agy/agy/conversations/${SWARM_CID}/swarm`,
  );
  assert.equal(disabledHost.status, 409);

  // 502 offline remote agent
  const offlineAgent = await apiGet(
    `/api/hosts/remote-agent-offline/agy/conversations/${SWARM_CID}/swarm`,
  );
  assert.equal(offlineAgent.status, 502);

  // ADR 0017 strictly read-only: no POST/PUT/DELETE swarm mutation endpoints
  const mutate = await fetch(
    `${baseUrl}/api/hosts/local-agy/agy/conversations/${SWARM_CID}/swarm`,
    {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ text: "should never work" }),
    },
  );
  assert.equal(mutate.status, 404);
});

test("SSE swarm_update emits initial snapshot, skips unchanged revisions, and pushes bounded deltas", async () => {
  const swarmDir = writeSwarmFixture(SSE_CID, {
    swarm: JSON.stringify({ version: 1, backend: "local", swarm_id: SSE_CID }),
    members: JSON.stringify({
      title: "Live Stream Swarm",
      members: {
        coordinator: { role: "coordinator", phase: "RUNNING", wake_mode: "working", killed: false },
      },
    }),
    board: JSON.stringify({
      seq: 1,
      agent: "coordinator",
      text: "initial message",
      time: "2026-12-04 12:00:00",
    }),
  });

  const localHost = db.getHost("swarm-user", "local-agy")!;
  const events: Array<{ event: string; data: Record<string, unknown> }> = [];
  const stop = startAgySwarmStream({
    userId: "swarm-user",
    host: localHost,
    conversationId: SSE_CID,
    pollIntervalMs: 60,
    minEmitIntervalMs: 120,
    deps: { localAppDataDir: agyAppDataDir },
    send: (event, data) => {
      events.push({ event, data: data as unknown as Record<string, unknown> });
    },
  });

  const waitForCount = async (count: number, timeoutMs = 3_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (events.length >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`timed out waiting for ${count} swarm_update events (got ${events.length})`);
  };

  try {
    await waitForCount(1);
    assert.equal(events[0].event, "swarm_update");
    assert.equal((events[0].data.summary as { boardHeadSeq: number }).boardHeadSeq, 1);
    assert.equal((events[0].data.boardDelta as unknown[]).length, 1);

    // Wait a couple poll cycles without changes -> must NOT emit duplicate event
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(events.length, 1);

    // Append 25 new messages -> delta must be capped to MAX_SSE_BOARD_DELTA (20) & truncated=true
    const extraLines = Array.from({ length: 25 }, (_, i) =>
      JSON.stringify({
        seq: 2 + i,
        agent: "coordinator",
        text: `delta-${2 + i} token=topsecret${i}`,
        time: "2026-12-04 12:01:00",
      }),
    ).join("\n");
    fs.appendFileSync(path.join(swarmDir, "board.jsonl"), `\n${extraLines}`, "utf8");

    await waitForCount(2);
    const second = events[1].data;
    assert.notEqual(second.revision, events[0].data.revision);
    assert.equal((second.summary as { boardHeadSeq: number }).boardHeadSeq, 26);
    const delta = second.boardDelta as Array<{ seq: number; text: string }>;
    assert.equal(delta.length, MAX_SSE_BOARD_DELTA);
    assert.equal(delta[0].seq, 7);
    assert.equal(delta.at(-1)?.seq, 26);
    assert.equal(second.truncated, true);
    assert.ok(delta[0].text.includes("token=[REDACTED]"));
    assert.ok(!delta[0].text.includes("topsecret"));
  } finally {
    stop();
  }
});

test("assembleAgySwarmSnapshot handles remote agent pre-parsed payload with memberActivity", () => {
  const result = assembleAgySwarmSnapshot(
    SWARM_CID,
    {
      exists: true,
      swarmJson: JSON.stringify({ version: 1, swarm_id: SWARM_CID }),
      membersJson: JSON.stringify({
        title: "Remote Host Swarm",
        members: {
          coordinator: { role: "coordinator", phase: "RUNNING", wake_mode: "working", killed: false },
          worker: { role: "worker", phase: "RUNNING", wake_mode: "mentions", killed: false },
        },
      }),
      boardLines: [
        {
          seq: 12,
          agent: "worker",
          text: "@coordinator done on /root/.gemini/antigravity-cli/file.db",
          time: "2026-12-04 12:10:00",
        },
      ],
      memberActivity: {
        coordinator: { lastSeq: 11, lastActiveAt: "2026-12-04 12:05:00" },
        worker: { lastSeq: 12, lastActiveAt: "2026-12-04 12:10:00" },
      },
      briefs: {
        worker: "Run check with sk-live-secretkey1234567890",
      },
      headSeq: 12,
      hasMore: false,
    },
    { sinceSeq: 11, limit: 20 },
  );

  assert.ok(result.swarm);
  assert.equal(result.swarm.board.headSeq, 12);
  assert.equal(result.swarm.board.messages.length, 1);
  assert.ok(result.swarm.board.messages[0].text.includes("[path-redacted]"));
  const coord = result.swarm.members.find((m) => m.name === "coordinator")!;
  const worker = result.swarm.members.find((m) => m.name === "worker")!;
  assert.equal(coord.lastSeq, 11);
  assert.equal(worker.lastSeq, 12);
  assert.equal(worker.state, "waiting");
  assert.ok(worker.briefPreview?.includes("[REDACTED]"));
  assert.ok(!worker.briefPreview?.includes("sk-live-secretkey"));
});
