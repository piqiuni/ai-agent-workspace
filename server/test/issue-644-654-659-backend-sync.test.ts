import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import zlib from "node:zlib";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-644-654-659-"));
const dataDir = path.join(tempRoot, "hub-data");
fs.mkdirSync(dataDir, { recursive: true });
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "test-secret-644-654-659";

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const taskWsDb = await import("../src/db/taskWorkspaces.js");
const { discoverLocalAgySessions } = await import("../src/sessions/localAgySessions.js");
const { readLocalPaseoSessionTranscript } = await import("../src/sessions/localPaseoSessions.js");
const {
  clearRemoteAgyDiscoveryCache,
  discoverRemoteAgySessions,
  evaluateRemoteAgyRuntimeActivity,
  readRemoteAgySessionTranscript,
  recordRemoteAgySpeedEvent,
} = await import("../src/sessions/remoteAgySessions.js");
const {
  resolveAllowedProjectCwdsForHost,
  syncPaseoTaskWorkspacesFromSnapshot,
  taskWorkspaceIdForPaseo,
} = await import("../src/sessions/paseoTaskWorkspaceSync.js");
const { getSpeedSnapshot, resetSpeedTracker } = await import("../src/usage/speedTracker.js");

const user = dbMod.createUser({
  id: "user-644-654-659",
  username: "swarm-sync-user",
  passwordHash: authMod.hashPassword("secret-644-654-659"),
  role: "member",
});

const sshHost = dbMod.insertHost(user.id, "host-zgca-sync", {
  name: "ZGCA",
  kind: "ssh",
  sshTarget: "zgca@10.0.0.20",
  sshPort: 22,
  homePath: "/homes/250404017",
  enabled: true,
});

function hasPython3(): boolean {
  const res = spawnSync("python3", ["--version"], { encoding: "utf8" });
  return res.status === 0;
}

test("#644: discoverLocalAgySessions sorts by mtimeMs descending before truncating to MAX_CONVERSATIONS=400", () => {
  const brainDir = path.join(tempRoot, "agy-brain-over-400");
  const paseoDir = path.join(tempRoot, "no-paseo-over-400");
  fs.mkdirSync(brainDir, { recursive: true });
  const baseMs = Date.UTC(2026, 11, 20, 0, 0, 0);

  for (let i = 0; i < 420; i += 1) {
    const cid = `${String(i).padStart(4, "0")}-aaaa-4000-8000-000000000000`;
    const logs = path.join(brainDir, cid, ".system_generated", "logs");
    fs.mkdirSync(logs, { recursive: true });
    const file = path.join(logs, "transcript.jsonl");
    const ts = new Date(baseMs + i * 1000).toISOString();
    fs.writeFileSync(
      file,
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: ts,
        content: `<USER_REQUEST>old-${i}</USER_REQUEST>`,
      }) + "\n",
      "utf8",
    );
    const dt = new Date(baseMs + i * 1000);
    fs.utimesSync(file, dt, dt);
  }

  // High-lexicographic active session that would be dropped if capped before sorting.
  const hotCid = "zzz-fb027c83-bb24-408e-b293-14ae77a05eb4";
  const hotLogs = path.join(brainDir, hotCid, ".system_generated", "logs");
  fs.mkdirSync(hotLogs, { recursive: true });
  const hotFile = path.join(hotLogs, "transcript.jsonl");
  const hotTime = baseMs + 10_000_000;
  fs.writeFileSync(
    hotFile,
    JSON.stringify({
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      created_at: new Date(hotTime).toISOString(),
      content: "<USER_REQUEST>active high-lex session</USER_REQUEST>",
    }) + "\n",
    "utf8",
  );
  fs.utimesSync(hotFile, new Date(hotTime), new Date(hotTime));

  const discovered = discoverLocalAgySessions({ brainDir, paseoDir, limit: 400, now: hotTime + 2_000 });
  assert.equal(discovered.length, 400);
  assert.equal(discovered[0]?.conversationId, hotCid);
  assert.equal(discovered[0]?.title, "active high-lex session");
  assert.equal(discovered.some((s) => s.conversationId === "0000-aaaa-4000-8000-000000000000"), false);
});

test("#644: readLocalPaseoSessionTranscript keeps the latest 4000 rows instead of freezing at row 4000", () => {
  const paseoDir = path.join(tempRoot, "paseo-long-timeline");
  const agentId = "long-agent-644";
  const agentsDir = path.join(paseoDir, "agents", "proj");
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.writeFileSync(
    path.join(agentsDir, `${agentId}.json`),
    JSON.stringify({ id: agentId, provider: "antigravity", title: "Long chat", lastStatus: "running" }),
    "utf8",
  );
  const dbPath = path.join(paseoDir, "paseo.db");
  const writer = new DatabaseSync(dbPath);
  writer.exec(`
    CREATE TABLE timeline_scopes (id INTEGER PRIMARY KEY, agent_id TEXT NOT NULL, subagent_id TEXT);
    CREATE TABLE timeline_rows (
      scope_id INTEGER NOT NULL, seq_start INTEGER NOT NULL, seq_end INTEGER NOT NULL,
      retired_by INTEGER, turn_id TEXT, item_type TEXT NOT NULL, row TEXT NOT NULL,
      PRIMARY KEY (scope_id, seq_start)
    );
    CREATE TABLE timeline_text (
      scope_id INTEGER NOT NULL, seq_start INTEGER NOT NULL, seq INTEGER NOT NULL, text_json TEXT NOT NULL,
      PRIMARY KEY (scope_id, seq_start, seq)
    );
  `);
  writer.prepare("INSERT INTO timeline_scopes (id, agent_id, subagent_id) VALUES (1, ?, NULL)").run(agentId);
  const insertRow = writer.prepare(
    "INSERT INTO timeline_rows (scope_id, seq_start, seq_end, retired_by, turn_id, item_type, row) VALUES (1, ?, ?, NULL, ?, ?, ?)",
  );
  const insertText = writer.prepare(
    "INSERT INTO timeline_text (scope_id, seq_start, seq, text_json) VALUES (1, ?, ?, ?)",
  );
  writer.exec("BEGIN");
  for (let seq = 1; seq <= 4050; seq += 1) {
    const isUser = seq === 1 || seq === 4049;
    insertRow.run(
      seq,
      seq,
      isUser ? `t-${seq}` : "t-tail",
      isUser ? "user_message" : "assistant_message",
      JSON.stringify({
        timestamp: 1_700_000_000_000 + seq * 1000,
        item: { type: isUser ? "user_message" : "assistant_message", text: "" },
      }),
    );
    insertText.run(seq, seq, JSON.stringify(seq === 4050 ? "LATEST_TAIL_MESSAGE" : `msg-${seq}`));
  }
  writer.exec("COMMIT");
  writer.close();

  const transcript = readLocalPaseoSessionTranscript(`paseo:${agentId}`, { paseoDir, turns: 10 });
  const texts = transcript.turns.flatMap((turn) => turn.items.map((item) => item.text ?? ""));
  assert.equal(texts.includes("LATEST_TAIL_MESSAGE"), true);
  assert.equal(texts.includes("msg-1"), false);
  assert.match(String(transcript.warning ?? ""), /4000/);
});

test("#654: remote AGY dynamically detects running status (clock-skew safe) and feeds speedTracker", async () => {
  clearRemoteAgyDiscoveryCache();
  resetSpeedTracker(user.id);

  // Clock-skew safety: local clock is +120s ahead of serverNowMs, mtime is 2s before serverNowMs.
  const serverNow = 1_700_000_100_000;
  const localNow = serverNow + 120_000;
  const openFresh = evaluateRemoteAgyRuntimeActivity({
    fileMtimeMs: serverNow - 2_000,
    fileSize: 1024,
    hasOpenTurn: true,
    serverNowMs: serverNow,
    now: localNow,
  });
  assert.equal(openFresh.status, "running");
  assert.equal(openFresh.externalBusy, true);
  assert.equal(openFresh.liveOwner, "external");

  const closedFresh = evaluateRemoteAgyRuntimeActivity({
    fileMtimeMs: serverNow - 2_000,
    fileSize: 1024,
    hasOpenTurn: false,
    serverNowMs: serverNow,
    now: localNow,
  });
  assert.equal(closedFresh.status, "idle");
  assert.equal(closedFresh.externalBusy, false);

  const openStale = evaluateRemoteAgyRuntimeActivity({
    fileMtimeMs: serverNow - 60_000,
    fileSize: 1024,
    hasOpenTurn: true,
    serverNowMs: serverNow,
    now: localNow,
  });
  assert.equal(openStale.status, "idle");

  // Growth between polls marks session running even when turn appears closed momentarily.
  const grew = evaluateRemoteAgyRuntimeActivity({
    fileMtimeMs: serverNow - 30_000,
    fileSize: 2048,
    hasOpenTurn: false,
    serverNowMs: serverNow,
    previous: openStale.nextObserved,
    now: localNow + 3_000,
  });
  assert.equal(grew.status, "running");
  assert.equal(grew.externalBusy, true);

  // Full discoverRemoteAgySessions + readRemoteAgySessionTranscript path
  const cid = "09ef0519-064e-421f-a576-1f5568c754f4";
  const remoteNow = Date.now();
  const discovered = await discoverRemoteAgySessions(sshHost.config, {
    runRemoteAsync: async () => ({
      ok: true,
      code: 0,
      timedOut: false,
      stderr: "",
      stdout: JSON.stringify({
        serverNowMs: remoteNow,
        sessions: [
          {
            cid,
            updatedAt: remoteNow - 1_500,
            size: 4096,
            hasOpenTurn: true,
            title: "ZGCA active task",
            cwd: "/homes/250404017/interactive-nav-platform",
          },
        ],
      }),
    }),
  });
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0]?.status, "running");
  assert.equal(discovered[0]?.externalBusy, true);
  assert.equal(discovered[0]?.liveOwner, "external");

  const lines = [
    JSON.stringify({
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      created_at: new Date(remoteNow - 5_000).toISOString(),
      content: "<USER_REQUEST>Run training</USER_REQUEST>",
    }),
    JSON.stringify({
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: new Date(remoteNow - 1_000).toISOString(),
      model: "gemini-4-neon",
      output_tokens: 120,
      input_tokens: 500,
      tool_calls: [{ name: "run_command", args: { CommandLine: '"nvidia-smi"' } }],
    }),
  ];
  const linesGz = zlib.deflateSync(Buffer.from(lines.join("\n"), "utf8")).toString("base64");
  const read = await readRemoteAgySessionTranscript(sshHost.config, cid, {
    runRemoteAsync: async () => ({
      ok: true,
      code: 0,
      timedOut: false,
      stderr: "",
      stdout: JSON.stringify({
        found: true,
        serverNowMs: remoteNow,
        mtimeMs: remoteNow - 1_000,
        size: 1024,
        linesGz,
      }),
    }),
  });
  assert.ok(read);
  assert.equal(read.session.status, "running");
  assert.equal(read.session.externalBusy, true);
  assert.equal(read.turns.at(-1)?.status, "running");

  // Verify speedTracker receives active: true + output tokens delta
  recordRemoteAgySpeedEvent({
    userId: user.id,
    hostId: sshHost.id,
    hostName: sshHost.config.name,
    sessionId: `agy:${cid}`,
    snapshot: read as unknown as { session: Record<string, unknown>; usage?: unknown },
    isInitial: true,
  });
  const snap = getSpeedSnapshot(user.id, Date.now());
  assert.equal(snap.activeConcurrency, 1);
  assert.equal(snap.activeSessions[0]?.hostName, "ZGCA");
  assert.equal(snap.activeSessions[0]?.provider, "agy");
  assert.equal(snap.activeSessions[0]?.active, true);
  resetSpeedTracker(user.id);

  // Route wiring guards
  const agyRoute = fs.readFileSync(path.resolve("server/src/routes/agy.ts"), "utf8");
  assert.match(agyRoute, /startRemoteAgySseStream/);
  const streamRoute = fs.readFileSync(path.resolve("server/src/routes/sessions/stream.ts"), "utf8");
  assert.match(streamRoute, /readRemotePaseoSessionTranscript/);
  assert.match(streamRoute, /startRemoteAgySseStream/);
  const remoteAgySse = fs.readFileSync(path.resolve("server/src/routes/remoteAgySse.ts"), "utf8");
  assert.match(remoteAgySse, /recordRemoteAgySpeedEvent/);
  assert.match(remoteAgySse, /REMOTE_AGY_ACTIVE_POLL_MS/);
});

test("#659: remote AGY discovery Python script avoids false-positive internal filtering and raises 4000 dir cap", async (t) => {
  if (!hasPython3()) {
    t.skip("python3 unavailable");
    return;
  }
  clearRemoteAgyDiscoveryCache();
  let discoverScript = "";
  await discoverRemoteAgySessions(sshHost.config, {
    runRemoteAsync: async (_cfg, cmd) => {
      discoverScript = cmd[2] ?? "";
      return { ok: true, code: 0, timedOut: false, stderr: "", stdout: '{"sessions":[]}' };
    },
  });
  assert.match(discoverScript, /MAX_SCAN_DIRS = 20000/);
  assert.doesNotMatch(discoverScript, /if idx >= 4000:/);

  const fakeAgyHome = path.join(tempRoot, "fake-remote-agy");
  const brain = path.join(fakeAgyHome, "brain");
  const writeConv = (cid: string, rows: Record<string, unknown>[]) => {
    const dir = path.join(brain, cid, ".system_generated", "logs");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "transcript.jsonl"),
      rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
      "utf8",
    );
  };

  // True internal subagent messages (must be filtered)
  writeConv("real-sub-msg", [
    {
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      content: "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-27T01:00:00Z sender=coord priority=HIGH content=Fix bug\n</SYSTEM_MESSAGE>",
    },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "Done." },
  ]);
  writeConv("real-sub-rem", [
    {
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      content: "<subagent_reminder>You are running as a subagent.</subagent_reminder>",
    },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "Done." },
  ]);
  writeConv("real-sub-meta", [
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", is_subagent: true, content: "Worker" },
  ]);

  // False-positive traps (MUST remain visible!)
  writeConv("normal-quoted-prose", [
    {
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      content: "<user_information>\nNote: issue #659 mentions You are running as a subagent and <subagent_reminder> and recorded on the board as #12 for @worker\n</user_information>",
    },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "Reading the issue spec." },
  ]);
  const manySystemRows: Record<string, unknown>[] = [];
  for (let i = 0; i < 42; i += 1) {
    manySystemRows.push({
      step_index: i,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      content: i === 5 ? "Quoted context:\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-01 sender=x content=y\n</SYSTEM_MESSAGE>" : "context line",
    });
  }
  manySystemRows.push({
    step_index: 42,
    source: "USER_EXPLICIT",
    type: "USER_INPUT",
    content: "<USER_REQUEST>Real prompt after 42 system lines</USER_REQUEST>",
  });
  writeConv("normal-late-user", manySystemRows);

  const run = spawnSync("python3", ["-c", discoverScript, "200"], {
    encoding: "utf8",
    env: { ...process.env, CODEX_HUB_AGY_APP_DATA_DIR: fakeAgyHome },
  });
  assert.equal(run.status, 0, run.stderr);
  const parsed = JSON.parse(run.stdout) as { sessions: Array<{ cid: string }> };
  const ids = new Set(parsed.sessions.map((s) => s.cid));
  assert.equal(ids.has("real-sub-msg"), false);
  assert.equal(ids.has("real-sub-rem"), false);
  assert.equal(ids.has("real-sub-meta"), false);
  assert.equal(ids.has("normal-quoted-prose"), true);
  assert.equal(ids.has("normal-late-user"), true);
});

test("#659: remote Paseo incremental sync resolves projects.json rootPath, normalizes ~/ and slashes, and binds newly added sessions", () => {
  taskWsDb.ensureTaskWorkspacesSchema();
  const ws = dbMod.insertWorkspaceIfMissing({
    id: "ws-zgca-nav",
    userId: user.id,
    projectId: dbMod.insertProject(user.id, "proj-zgca-nav", "interactive-nav-platform").id,
    hostId: sshHost.id,
    cwd: "/homes/250404017/interactive-nav-platform/",
    branch: "main",
    kind: "checkout",
    parentWorkspaceId: null,
  });
  assert.ok(ws.workspace.id);

  const allowed = resolveAllowedProjectCwdsForHost(user.id, sshHost.id);
  assert.ok(allowed && allowed.length >= 1);

  const first = syncPaseoTaskWorkspacesFromSnapshot(
    user.id,
    sshHost,
    {
      projects: [{ id: "proj_nav", rootPath: "~/interactive-nav-platform" }],
      workspaces: [
        {
          id: "wks_assets",
          projectId: "proj_nav",
          // Worktree path differs from project root; mainRepoRoot intentionally omitted.
          cwd: "/homes/250404017/.paseo/worktrees/assets-wt",
          title: "资产处理",
        },
        {
          id: "wks_unmanaged_other",
          cwd: "/homes/250404017/unrelated-repo",
          title: "无关项目",
        },
      ],
      agents: [
        {
          id: "paseo:a-old",
          agentId: "a-old",
          paseoWorkspaceId: "wks_assets",
          nativeId: "paseo:a-old",
          provider: "agy",
          paseoProvider: "antigravity",
          underlyingProvider: "agy",
          underlyingSessionId: "old-conv-1",
          title: "旧会话",
          cwd: "/homes/250404017/.paseo/worktrees/assets-wt",
          nativeProjectId: null,
          projectId: null,
          source: "paseo",
          updatedAt: 1000,
          createdAt: 1000,
          status: "idle",
          model: null,
          reasoningEffort: null,
          preview: null,
          liveOwner: null,
          ownership: "linked-readonly",
        },
      ],
    },
    { allowedProjectCwds: allowed },
  );
  assert.equal(first.importedTaskWorkspaces, 1);
  assert.equal(first.linkedTaskSessions, 1);

  const second = syncPaseoTaskWorkspacesFromSnapshot(
    user.id,
    sshHost,
    {
      projects: [{ id: "proj_nav", rootPath: "~/interactive-nav-platform" }],
      workspaces: [
        {
          id: "wks_assets",
          projectId: "proj_nav",
          cwd: "/homes/250404017/.paseo/worktrees/assets-wt",
          title: "资产处理",
        },
      ],
      agents: [
        {
          id: "paseo:a-old",
          agentId: "a-old",
          paseoWorkspaceId: "wks_assets",
          nativeId: "paseo:a-old",
          provider: "agy",
          paseoProvider: "antigravity",
          underlyingProvider: "agy",
          underlyingSessionId: "old-conv-1",
          title: "旧会话",
          cwd: "/homes/250404017/.paseo/worktrees/assets-wt",
          nativeProjectId: null,
          projectId: null,
          source: "paseo",
          updatedAt: 1000,
          createdAt: 1000,
          status: "idle",
          model: null,
          reasoningEffort: null,
          preview: null,
          liveOwner: null,
          ownership: "linked-readonly",
        },
        {
          id: "paseo:a-new",
          agentId: "a-new",
          paseoWorkspaceId: "wks_assets",
          nativeId: "paseo:a-new",
          provider: "agy",
          paseoProvider: "antigravity",
          underlyingProvider: "agy",
          underlyingSessionId: "09ef0519-064e-421f-a576-1f5568c754f4",
          title: "资产处理新对话",
          cwd: "/homes/250404017/.paseo/worktrees/assets-wt",
          nativeProjectId: null,
          projectId: null,
          source: "paseo",
          updatedAt: 2000,
          createdAt: 2000,
          status: "running",
          model: null,
          reasoningEffort: null,
          preview: null,
          liveOwner: null,
          ownership: "linked-readonly",
        },
      ],
    },
    { allowedProjectCwds: allowed },
  );
  assert.equal(second.importedTaskWorkspaces, 0);
  assert.equal(second.linkedTaskSessions, 2);

  const row = taskWsDb.getTaskWorkspace(user.id, taskWorkspaceIdForPaseo("wks_assets", sshHost));
  assert.ok(row);
  assert.deepEqual(
    row.sessions.map((s) => s.sessionId),
    ["agy:old-conv-1", "agy:09ef0519-064e-421f-a576-1f5568c754f4"],
  );
  assert.equal(
    taskWsDb.getTaskWorkspace(user.id, taskWorkspaceIdForPaseo("wks_unmanaged_other", sshHost)),
    null,
  );

  // Confirm sessionIndex.ts & taskWorkspaces.ts incremental sync wiring
  const indexSrc = fs.readFileSync(path.resolve("server/src/sessionIndex.ts"), "utf8");
  assert.match(indexSrc, /syncPaseoTaskWorkspacesFromSnapshot/);
  const twRouteSrc = fs.readFileSync(path.resolve("server/src/routes/taskWorkspaces.ts"), "utf8");
  assert.match(twRouteSrc, /fetchRemotePaseoSnapshot\(host\.config, \{ fresh \}\)/);
});

test.after(() => {
  try {
    dbMod.db.close();
  } catch {
    /* ignore */
  }
  fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});
