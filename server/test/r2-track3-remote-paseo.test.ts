import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-r2-track3-"));
const dataDir = path.join(tempRoot, "hub-data");
fs.mkdirSync(dataDir, { recursive: true });
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "r2-track3-test-secret";

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const taskWsDb = await import("../src/db/taskWorkspaces.js");
const {
  clearRemotePaseoCache,
  fetchRemotePaseoSnapshot,
  readRemotePaseoSessionTranscript,
} = await import("../src/sessions/remotePaseoSessions.js");
const { LocalPaseoSessionError } = await import("../src/sessions/localPaseoSessions.js");
const {
  syncPaseoTaskWorkspacesFromSnapshot,
  taskWorkspaceIdForPaseo,
} = await import("../src/sessions/paseoTaskWorkspaceSync.js");
const { importPaseoSnapshotForHost } = await import("../src/sessions/paseoImport.js");

const user = dbMod.createUser({
  id: "user-r2t3",
  username: "r2t3-user",
  passwordHash: authMod.hashPassword("secret-r2t3"),
  role: "member",
});

const localHost = dbMod.insertHost(user.id, "host-local-r2t3", {
  name: "Win",
  kind: "local",
  enabled: true,
});

const sshHostA = dbMod.insertHost(user.id, "host-zgca-r2t3", {
  name: "ZGCA",
  kind: "ssh",
  sshTarget: "zgca@10.0.0.10",
  sshPort: 22,
  enabled: true,
});

const sshHostB = dbMod.insertHost(user.id, "host-gpu2-r2t3", {
  name: "GPU2",
  kind: "ssh",
  sshTarget: "gpu2@10.0.0.11",
  sshPort: 22,
  enabled: true,
});

test("fetchRemotePaseoSnapshot performs a single SSH round-trip, caches 30s, and degrades gracefully when python3 or ~/.paseo is absent", async () => {
  clearRemotePaseoCache();
  let calls = 0;

  const runner = async (_config: unknown, command: string[]) => {
    calls += 1;
    assert.equal(command[0], "python3");
    assert.equal(command[1], "-c");
    return {
      ok: true,
      code: 0,
      timedOut: false,
      stderr: "",
      stdout: JSON.stringify({
        present: true,
        projects: [{ id: "p1", name: "ZGCA Lab", rootPath: "/home/zgca/lab" }],
        workspaces: [{ id: "wks_shared", projectId: "p1", cwd: "/home/zgca/lab", title: "实验分析" }],
        agents: [
          {
            _mtimeMs: 1700000005000,
            data: {
              id: "agent-alpha-01",
              provider: "codex",
              workspaceId: "wks_shared",
              cwd: "/home/zgca/lab",
              title: "远程排查训练",
              lastStatus: "idle",
              createdAt: 1700000001000,
              updatedAt: 1700000005000,
              persistence: { sessionId: "codex-native-123" },
            },
          },
          {
            _mtimeMs: 1700000006000,
            data: {
              id: "internal-agent",
              internal: true,
              provider: "codex",
            },
          },
        ],
      }),
    };
  };

  const first = await fetchRemotePaseoSnapshot(sshHostA.config, {
    runRemoteAsync: runner,
    now: 100_000,
  });
  assert.equal(calls, 1);
  assert.equal(first.projects.length, 1);
  assert.equal(first.workspaces.length, 1);
  assert.equal(first.agents.length, 1);
  assert.equal(first.agents[0]?.agentId, "agent-alpha-01");
  assert.equal(first.agents[0]?.underlyingSessionId, "codex-native-123");

  // Second call within 30s reuses BoundedCache
  const cached = await fetchRemotePaseoSnapshot(sshHostA.config, {
    runRemoteAsync: runner,
    now: 115_000,
  });
  assert.equal(calls, 1);
  assert.equal(cached.agents.length, 1);

  // After 30s TTL expires or fresh: true, fetches again
  await fetchRemotePaseoSnapshot(sshHostA.config, {
    runRemoteAsync: runner,
    now: 131_000,
  });
  assert.equal(calls, 2);

  await fetchRemotePaseoSnapshot(sshHostA.config, {
    runRemoteAsync: runner,
    fresh: true,
    now: 132_000,
  });
  assert.equal(calls, 3);

  // Missing python3 degrades cleanly to empty snapshot
  clearRemotePaseoCache();
  const noPython = await fetchRemotePaseoSnapshot(sshHostA.config, {
    runRemoteAsync: async () => ({
      ok: false,
      code: 127,
      timedOut: false,
      stdout: "",
      stderr: "bash: python3: command not found",
    }),
  });
  assert.deepEqual(noPython, { projects: [], workspaces: [], agents: [] });

  // Missing ~/.paseo degrades cleanly to empty snapshot
  clearRemotePaseoCache();
  const noPaseo = await fetchRemotePaseoSnapshot(sshHostA.config, {
    runRemoteAsync: async () => ({
      ok: true,
      code: 0,
      timedOut: false,
      stdout: JSON.stringify({ present: false, projects: [], workspaces: [], agents: [] }),
      stderr: "",
    }),
  });
  assert.deepEqual(noPaseo, { projects: [], workspaces: [], agents: [] });

  // Non-SSH host returns empty without calling runner
  let nonSshCalls = 0;
  const localSkip = await fetchRemotePaseoSnapshot(localHost.config, {
    runRemoteAsync: async () => {
      nonSshCalls += 1;
      return { ok: true, code: 0, timedOut: false, stdout: "{}", stderr: "" };
    },
  });
  assert.equal(nonSshCalls, 0);
  assert.deepEqual(localSkip, { projects: [], workspaces: [], agents: [] });
});

test("readRemotePaseoSessionTranscript decodes gzipped sqlite rows and rejects invalid IDs", async () => {
  await assert.rejects(
    () => readRemotePaseoSessionTranscript(sshHostA.config, "paseo:../bad"),
    (err: unknown) => err instanceof LocalPaseoSessionError && err.status === 400,
  );

  const payloadRaw = JSON.stringify({
    rows: [
      {
        seqStart: 1,
        itemType: "user_message",
        turnId: "t1",
        rowJson: JSON.stringify({
          timestamp: 1700000001000,
          item: { type: "user_message", text: "你好 ZGCA" },
        }),
      },
      {
        seqStart: 2,
        itemType: "assistant_message",
        turnId: "t1",
        rowJson: JSON.stringify({
          timestamp: 1700000002000,
          item: { type: "assistant_message", text: "" },
        }),
      },
      {
        seqStart: 3,
        itemType: "tool_call",
        turnId: "t1",
        rowJson: JSON.stringify({
          timestamp: 1700000003000,
          item: {
            type: "tool_call",
            name: "shell",
            callId: "c1",
            status: "completed",
            detail: { type: "shell", command: "ls -la", cwd: "/home/zgca/lab", output: "README.md", exitCode: 0 },
          },
        }),
      },
    ],
    textRows: [[2, JSON.stringify("已完成检查")]],
  });
  const payloadGz = zlib.deflateSync(Buffer.from(payloadRaw, "utf8")).toString("base64");

  const transcript = await readRemotePaseoSessionTranscript(
    sshHostA.config,
    "paseo:agent-alpha-01",
    {
      runRemoteAsync: async (_cfg, cmd) => {
        assert.equal(cmd[0], "python3");
        assert.equal(cmd[3], "agent-alpha-01");
        return {
          ok: true,
          code: 0,
          timedOut: false,
          stderr: "",
          stdout: JSON.stringify({
            found: true,
            dbPresent: true,
            version: "1700000003000:4096",
            metadata: {
              _mtimeMs: 1700000003000,
              data: {
                id: "agent-alpha-01",
                provider: "codex",
                cwd: "/home/zgca/lab",
                title: "远程检查",
                lastStatus: "idle",
              },
            },
            payloadGz,
          }),
        };
      },
    },
  );
  assert.ok(transcript);
  assert.equal(transcript.session.title, "远程检查");
  assert.equal(transcript.turns.length, 1);
  assert.equal(transcript.turns[0]?.items[0]?.text, "你好 ZGCA");
  assert.equal(transcript.turns[0]?.items[1]?.text, "已完成检查");
  assert.equal(transcript.turns[0]?.items[2]?.type, "commandExecution");

  const missing = await readRemotePaseoSessionTranscript(
    sshHostA.config,
    "paseo:missing-agent",
    {
      runRemoteAsync: async () => ({
        ok: true,
        code: 0,
        timedOut: false,
        stderr: "",
        stdout: JSON.stringify({ found: false }),
      }),
    },
  );
  assert.equal(missing, null);
});

test("taskWorkspaceIdForPaseo avoids collisions across hosts and allowedProjectCwds blocks silent unmanaged imports", () => {
  assert.equal(taskWorkspaceIdForPaseo("wks_1", localHost), "paseo:wks_1");
  assert.equal(taskWorkspaceIdForPaseo("wks_1", sshHostA), `paseo:${sshHostA.id}:wks_1`);
  assert.equal(taskWorkspaceIdForPaseo("wks_1", sshHostB), `paseo:${sshHostB.id}:wks_1`);

  taskWsDb.ensureTaskWorkspacesSchema();
  const snapshot = {
    workspaces: [
      { id: "wks_1", cwd: "/home/zgca/managed-lab/", title: "受管子任务" },
      { id: "wks_unmanaged", cwd: "/home/zgca/secret-unmanaged", title: "未纳管目录" },
    ],
    agents: [
      {
        id: "paseo:agent-m1",
        agentId: "agent-m1",
        paseoWorkspaceId: "wks_1",
        nativeId: "paseo:agent-m1",
        provider: "agy" as const,
        paseoProvider: "agy",
        underlyingProvider: "agy" as const,
        underlyingSessionId: "conv-m1",
        title: "受管对话",
        cwd: "/home/zgca/managed-lab",
        nativeProjectId: null,
        projectId: null,
        source: "paseo" as const,
        updatedAt: 1000,
        createdAt: 1000,
        status: "idle" as const,
        model: null,
        reasoningEffort: null,
        preview: null,
        liveOwner: null,
        ownership: "linked-readonly" as const,
      },
      {
        id: "paseo:agent-u1",
        agentId: "agent-u1",
        paseoWorkspaceId: "wks_unmanaged",
        nativeId: "paseo:agent-u1",
        provider: "codex" as const,
        paseoProvider: "codex",
        underlyingProvider: "codex" as const,
        underlyingSessionId: "codex-u1",
        title: "未纳管对话",
        cwd: "/home/zgca/secret-unmanaged",
        nativeProjectId: null,
        projectId: null,
        source: "paseo" as const,
        updatedAt: 1000,
        createdAt: 1000,
        status: "idle" as const,
        model: null,
        reasoningEffort: null,
        preview: null,
        liveOwner: null,
        ownership: "linked-readonly" as const,
      },
    ],
  };

  // Auto-sync filtered to already-managed paths imports ONLY wks_1 (Item 19 respected!)
  const filtered = syncPaseoTaskWorkspacesFromSnapshot(user.id, sshHostA, snapshot, {
    allowedProjectCwds: ["/home/zgca/managed-lab"],
  });
  assert.equal(filtered.importedTaskWorkspaces, 1);
  assert.equal(filtered.linkedTaskSessions, 1);

  const listA = taskWsDb.listTaskWorkspaces(user.id, { hostId: sshHostA.id });
  assert.deepEqual(
    listA.map((entry) => entry.id),
    [`paseo:${sshHostA.id}:wks_1`],
  );
  assert.equal(listA[0]?.sessions[0]?.sessionId, "agy:conv-m1");

  // Same Paseo workspace ID on sshHostB and explicit import on sshHostB do not collide with sshHostA
  const impB = importPaseoSnapshotForHost(user.id, sshHostB, {
    projects: [{ id: "p-b", name: "GPU2 Lab", rootPath: "/home/gpu2/managed-lab" }],
    workspaces: [{ id: "wks_1", projectId: "p-b", cwd: "/home/gpu2/managed-lab", title: "GPU2 子任务" }],
    agents: [
      {
        ...snapshot.agents[0]!,
        cwd: "/home/gpu2/managed-lab",
        underlyingSessionId: "conv-b1",
      },
    ],
  });
  assert.equal(impB.addedWorkspaces, 1);
  assert.equal(impB.importedTaskWorkspaces, 1);
  assert.equal(impB.syncedTitles, 1);

  const allTaskWs = taskWsDb.listTaskWorkspaces(user.id);
  const ids = new Set(allTaskWs.map((entry) => entry.id));
  assert.equal(ids.has(`paseo:${sshHostA.id}:wks_1`), true);
  assert.equal(ids.has(`paseo:${sshHostB.id}:wks_1`), true);
});
