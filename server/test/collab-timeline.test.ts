import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import express, { type Request } from "express";
import { listenOnEphemeralPort } from "./ephemeral-port.js";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-collab-timeline-"));
const dataDir = path.join(tempRoot, "hub-data");
const agyAppDataDir = path.join(tempRoot, "agy-appdata");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(path.join(agyAppDataDir, "brain"), { recursive: true });

process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "collab-timeline-test-secret";
process.env.CODEX_HUB_AGY_APP_DATA_DIR = agyAppDataDir;

const db = await import("../src/db.js");
const auth = await import("../src/auth.js");
const { renderWorkerResult, WORKER_RESULT_VERSION } = await import(
  "../src/delegationWorkerResult.js"
);
const {
  COLLAB_TIMELINE_SCHEMA_VERSION,
  MAX_TIMELINE_SUMMARY_CHARS,
  collectCollabTimeline,
  parseCollabTimelineQuery,
} = await import("../src/plugins/collabTimeline.js");
const { createPluginsRouter } = await import("../src/routes/plugins.js");

const SWARM_CID = "c62d83f8-e959-47db-b035-184c27c44e42";

function writeSwarmFixture(): void {
  const dir = path.join(agyAppDataDir, "brain", SWARM_CID, ".system_generated", "swarm");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "swarm.json"),
    JSON.stringify({ version: 1, swarm_id: SWARM_CID, title: "M4 Delivery Swarm" }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "members.json"),
    JSON.stringify({
      title: "M4 Delivery Swarm",
      members: {
        coordinator: { role: "coordinator", state: "working" },
        "m4-plugins": { role: "worker", state: "working" },
      },
    }),
    "utf8",
  );
  const longText = `Checked C:\\Users\\admin\\secret.db Bearer sk-proj-supersecret1234567890 Cookie: ch_session=abcdef123456 ${"a".repeat(
    700,
  )}`;
  fs.writeFileSync(
    path.join(dir, "board.jsonl"),
    [
      JSON.stringify({
        seq: 10,
        agent: "coordinator",
        kind: "brief",
        text: "@m4-plugins please deliver #63",
        timestamp: 1_700_000_010_000,
      }),
      JSON.stringify({
        seq: 11,
        agent: "m4-plugins",
        kind: "message",
        text: longText,
        timestamp: 1_700_000_050_000,
      }),
    ].join("\n") + "\n",
    "utf8",
  );
}

writeSwarmFixture();

const user = db.createUser({
  id: "user-collab-tester",
  username: "collab-tester",
  passwordHash: auth.hashPassword("secret-pass-123"),
  role: "member",
});
const localHost = db.insertHost(user.id, "host-local-1", {
  name: "Dev Workstation",
  kind: "local",
  enabled: true,
});
const remoteHost = db.insertHost(user.id, "host-ssh-2", {
  name: "Build Box",
  kind: "ssh",
  sshTarget: "builder@10.0.0.2",
  enabled: true,
});

const normalizedWorkerDoc = renderWorkerResult({
  version: WORKER_RESULT_VERSION,
  status: "succeeded",
  changedFiles: ["server/src/plugins/manifestDiscovery.ts", "web/src/lib/pluginPrefs.ts"],
  commands: ["npm run typecheck"],
  tests: ["plugins-manifest.test.ts"],
  failureReason: null,
  tokensUsed: 4200,
  summary:
    "Completed manifest loader; leaked path /home/dev/private.sqlite3 and token ghp_1234567890abcdef123456",
});

// Create a decoy stdout.log on disk to prove CollabRoom NEVER reads raw worker stdout!
const workerExecutionId = "exec-worker-001";
const workerDir = path.join(dataDir, "delegation-workers", workerExecutionId);
fs.mkdirSync(workerDir, { recursive: true });
fs.writeFileSync(
  path.join(workerDir, "stdout.log"),
  "RAW_STDOUT_CANARY_MUST_NEVER_APPEAR_IN_TIMELINE",
  "utf8",
);

const mockDeps = {
  localAgyAppDataDir: agyAppDataDir,
  now: 1_700_000_100_000,
  listHosts: () => [localHost, remoteHost],
  listDelegations: () => [
    {
      id: "del-plan-1",
      userId: user.id,
      sourceAgentId: "agent-1",
      sourceAgentName: "Planner",
      sourceHostId: remoteHost.id,
      sourceSessionId: "codex-session-99",
      targetProviderId: "codex" as const,
      targetHostId: remoteHost.id,
      targetWorkspaceId: "ws-1",
      targetWorkspaceRoot: "/srv/repo",
      taskPrompt: "Review plugin boundary in /etc/shadow",
      permission: "workspace" as const,
      acceptanceProfileIds: [],
      acceptanceCommands: [],
      dependsOn: [],
      status: "planned" as const,
      timeoutSeconds: 300,
      expiresAt: 1_700_009_000_000,
      canceledAt: null,
      createdAt: 1_700_000_020_000,
      updatedAt: 1_700_000_025_000,
      executionMode: "preview_only" as const,
      worktreeCreation: false,
    },
  ],
  listDispatchIntents: () => [
    {
      delegationId: "del-plan-1",
      userId: user.id,
      status: "confirmed" as const,
      blockers: [],
      confirmedAt: 1_700_000_030_000,
      canceledAt: null,
      createdAt: 1_700_000_026_000,
      updatedAt: 1_700_000_030_000,
    },
  ],
  listReviews: () => [
    {
      id: "rev-1",
      userId: user.id,
      aggregationAgentId: "agent-1",
      aggregationAgentName: "Reviewer",
      maxRounds: 2,
      status: "confirmed" as const,
      planIds: ["del-plan-1"],
      confirmedAt: 1_700_000_045_000,
      canceledAt: null,
      createdAt: 1_700_000_042_000,
      updatedAt: 1_700_000_045_000,
    },
  ],
  listWorkers: () => [
    {
      executionId: workerExecutionId,
      userId: user.id,
      delegationId: "del-plan-1",
      providerId: "codex",
      hostId: remoteHost.id,
      workspaceId: "ws-1",
      state: "succeeded" as const,
      revision: 3,
      cancelEpoch: 0,
      nativeRunId: workerExecutionId,
      adapterVersion: "codex-exec-worker-v1",
      result: {
        summary: normalizedWorkerDoc,
        changedFiles: ["server/src/plugins/manifestDiscovery.ts"],
        artifactRefs: [],
        errorCode: null,
        error: null,
        collectedAt: 1_700_000_040_000,
      },
      summaryReturn: null,
      worktreeCleanup: null,
      checks: null,
      errorCode: null,
      error: null,
      startedAt: 1_700_000_032_000,
      endedAt: 1_700_000_040_000,
      createdAt: 1_700_000_031_000,
      updatedAt: 1_700_000_040_000,
    },
  ],
};

test("collectCollabTimeline aggregates AGY Swarm, Codex Worker, and Delegation events with redaction and bounds", async () => {
  const res = await collectCollabTimeline(
    user.id,
    parseCollabTimelineQuery({}),
    mockDeps,
  );

  assert.equal(res.schemaVersion, COLLAB_TIMELINE_SCHEMA_VERSION);
  assert.equal(res.readOnly, true);
  assert.equal(res.order, "desc");
  assert.deepEqual(res.counts, {
    all: 6,
    "agy-swarm": 2,
    "codex-worker": 1,
    delegation: 3,
  });

  // Verify newest-first sorting
  for (let i = 1; i < res.items.length; i += 1) {
    assert.ok(res.items[i - 1]!.timestamp >= res.items[i]!.timestamp);
  }

  // Verify AGY Swarm #seq item redaction, clipping, and native session jump info
  const seq11 = res.items.find((entry) => entry.seq === 11);
  assert.ok(seq11);
  assert.equal(seq11.source, "agy-swarm");
  assert.equal(seq11.hostId, localHost.id);
  assert.equal(seq11.sessionId, `agy:${SWARM_CID}`);
  assert.ok(seq11.summary.length <= MAX_TIMELINE_SUMMARY_CHARS);
  assert.equal(seq11.truncated, true);
  assert.equal(seq11.summary.includes("C:\\Users\\admin"), false);
  assert.equal(seq11.summary.includes("sk-proj-supersecret"), false);
  assert.equal(seq11.summary.includes("abcdef123456"), false);

  // Verify Codex Worker normalized fields & zero raw stdout leak
  const workerItem = res.items.find((entry) => entry.source === "codex-worker");
  assert.ok(workerItem);
  assert.equal(workerItem.hostId, remoteHost.id);
  assert.equal(workerItem.sessionId, "codex-session-99");
  assert.equal(workerItem.changedFilesCount, 2);
  assert.equal(workerItem.tokensUsed, 4200);
  assert.equal(workerItem.summary.includes("/home/dev/private.sqlite3"), false);
  assert.equal(workerItem.summary.includes("ghp_1234567890"), false);
  assert.equal(JSON.stringify(res).includes("RAW_STDOUT_CANARY"), false);
});

test("collectCollabTimeline supports source, hostId, order, and limit filtering", async () => {
  const swarmOnly = await collectCollabTimeline(
    user.id,
    parseCollabTimelineQuery({ source: "agy-swarm", order: "asc" }),
    mockDeps,
  );
  assert.equal(swarmOnly.items.length, 2);
  assert.deepEqual(
    swarmOnly.items.map((item) => item.seq),
    [10, 11],
  );

  const remoteOnly = await collectCollabTimeline(
    user.id,
    parseCollabTimelineQuery({ hostId: remoteHost.id, limit: "2" }),
    mockDeps,
  );
  assert.equal(remoteOnly.totalMatched, 4);
  assert.equal(remoteOnly.items.length, 2);
  assert.equal(remoteOnly.truncated, true);
  assert.ok(remoteOnly.items.every((item) => item.hostId === remoteHost.id));

  assert.throws(() => parseCollabTimelineQuery({ source: "invalid" }));
  assert.throws(() => parseCollabTimelineQuery({ order: "random" }));
  assert.throws(() => parseCollabTimelineQuery({ limit: "0" }));
  assert.throws(() => parseCollabTimelineQuery({ limit: "201" }));
});

test("GET /api/collab/timeline requires auth, returns no-store, rejects bad params, and has no write routes", async () => {
  const token = auth.createSessionToken(user.id);
  const app = express();
  app.use((req: Request, _res, next) => {
    const header = req.headers.cookie ?? "";
    const cookies: Record<string, string> = {};
    for (const part of header.split(";")) {
      const idx = part.indexOf("=");
      if (idx > 0) cookies[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
    }
    (req as Request & { cookies: Record<string, string> }).cookies = cookies;
    next();
  });
  app.use("/api", createPluginsRouter({ timelineDeps: mockDeps }));

  const { server, url: base } = await listenOnEphemeralPort(() => createServer(app));
  try {
    assert.equal((await fetch(`${base}/api/collab/timeline`)).status, 401);

    const okRes = await fetch(`${base}/api/collab/timeline?source=codex-worker`, {
      headers: { Cookie: `ch_session=${token}` },
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get("cache-control"), "no-store");
    const payload = (await okRes.json()) as {
      readOnly: boolean;
      items: Array<{ source: string }>;
    };
    assert.equal(payload.readOnly, true);
    assert.equal(payload.items.length, 1);
    assert.equal(payload.items[0]?.source, "codex-worker");

    const badRes = await fetch(`${base}/api/collab/timeline?limit=999`, {
      headers: { Cookie: `ch_session=${token}` },
    });
    assert.equal(badRes.status, 400);

    const postRes = await fetch(`${base}/api/collab/timeline`, {
      method: "POST",
      headers: { Cookie: `ch_session=${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "broadcast to all agents" }),
    });
    assert.equal(postRes.status, 404);
  } finally {
    server.close();
  }
});

test("static ADR 0017 guard: collabTimeline never forwards messages or mutates state", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const file = path.resolve(here, "../src/plugins/collabTimeline.ts");
  const source = fs.readFileSync(file, "utf8");
  assert.ok(source.split(/\r?\n/).length <= 800);
  const codeOnly = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
  for (const forbidden of [
    /\bsendMessage\b/,
    /\bagySend\b/,
    /\bspawn\s*\(/,
    /child_process/,
    /stdout\.log/,
    /\bINSERT\s+INTO\b/i,
    /\bUPDATE\s+\w+\s+SET\b/i,
    /\bDELETE\s+FROM\b/i,
  ]) {
    assert.equal(
      forbidden.test(codeOnly),
      false,
      `collabTimeline.ts must not match forbidden pattern ${forbidden}`,
    );
  }
});

test.after(() => {
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    /* Windows SQLite lock on hub.db is released on process exit */
  }
});
