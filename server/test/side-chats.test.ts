import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-side-chat-"));
process.env.CODEX_HUB_DATA = path.join(tempRoot, "data");
process.env.CODEX_HUB_SECRET = "side-chat-test-secret";

const here = path.dirname(fileURLToPath(import.meta.url));
const acpFixture = path.resolve(here, "../../scripts/fixtures/acp/agent-fixture.mjs");
process.env.CODEX_HUB_AGY_ACP_ARGS = JSON.stringify([acpFixture]);

const db = await import("../src/db.js");
const {
  closeConversationSideChat,
  createConversationSideChat,
  listPublicSideChats,
  reopenConversationSideChat,
  saveConversationSideChat,
} = await import("../src/conversationSideChats.js");
const { conversationIdentityKey } = await import("../src/contracts.js");
const {
  buildLocalClaudeResumeCommand,
  closeAllLocalClaudeResumeTurns,
  sendLocalClaudeResumeMessage,
  subscribeLocalClaudeStream,
} = await import("../src/providers/claude/localResume.js");
const {
  closeAllAcpSessions,
  closeAcpSession,
  createAcpSession,
  forkAcpSession,
} = await import("../src/providers/acp.js");

const user = db.createUser({
  id: "side-chat-user",
  username: "side-chat-user",
  passwordHash: "hash",
  role: "member",
});
const host = db.insertHost(user.id, "side-chat-host", {
  name: "Side Chat Host",
  kind: "ws",
  wsUrl: "ws://127.0.0.1:1",
  enabled: true,
});
const workspace = db.insertWorkspace({
  id: "side-chat-workspace",
  userId: user.id,
  projectId: null,
  hostId: host.id,
  cwd: "/workspace/side",
  branch: null,
  kind: "checkout",
  parentWorkspaceId: null,
});
db.savePathMapping({
  userId: user.id,
  hostId: host.id,
  workspaceId: workspace.id,
  localRoot: null,
  hostRoot: "/workspace/side",
  state: "verified",
  platform: "posix",
  caseSensitivity: "sensitive",
  homePath: "/home/tester",
  verifiedAt: Date.now(),
  errorCode: null,
  error: null,
});

const parentCodexId = conversationIdentityKey({
  providerId: "codex",
  hostId: host.id,
  nativeId: "parent-thread",
});

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 4242;
  constructor() {
    super();
    this.stdin.setEncoding("utf8");
  }
  kill(): boolean {
    this.emit("close", null, "SIGTERM");
    return true;
  }
}

test("Codex side chat forks with side boundary and closes its ephemeral thread", async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const connection = {
    request: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === "command/exec") {
        return { exitCode: 0, stdout: "SOVREL_COMMAND_RUNNER_OK\n", stderr: "" };
      }
      if (method === "thread/turns/list") {
        return {
          data: [
            { id: "turn-complete", status: "completed" },
            { id: "turn-running", status: "inProgress" },
          ],
        };
      }
      if (method === "thread/fork") {
        return {
          thread: {
            id: "side-thread",
            name: "Side thread",
            cwd: "/workspace/side",
            status: "idle",
            updatedAt: Date.now(),
          },
        };
      }
      if (method === "thread/delete") return {};
      throw new Error(`unexpected RPC ${method}`);
    },
  } as unknown as ReturnType<typeof import("../src/hub.js").connectionFor>;

  const created = await createConversationSideChat(
    user.id,
    {
      parentConversationId: parentCodexId,
      workspaceId: workspace.id,
      storage: "ephemeral",
      model: null,
      reasoningEffort: null,
    },
    { connection, now: Date.now() },
  );
  assert.equal(created.sideChat.status, "ready");
  assert.equal(created.sideChat.storage, "ephemeral");
  assert.equal(created.sideChat.storageDowngraded, false);
  assert.equal(created.sideChat.permission, "readonly");
  assert.match(created.sideChat.boundary.digest, /^[a-f0-9]{64}$/);
  assert.equal(created.session.id, "side-thread");
  assert.equal(created.session.sideChat?.id, created.sideChat.id);

  const fork = calls.find((entry) => entry.method === "thread/fork");
  assert.equal(fork?.params.threadId, "parent-thread");
  assert.equal(fork?.params.cwd, "/workspace/side");
  assert.equal(fork?.params.excludeTurns, false);
  assert.equal(fork?.params.ephemeral, true);
  assert.equal(fork?.params.threadSource, "tui_side_chat");
  assert.equal(fork?.params.lastTurnId, "turn-complete");
  assert.match(String(fork?.params.developerInstructions), /Sovrel Side Chat boundary/);

  const listed = listPublicSideChats(user.id, parentCodexId);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.id, created.sideChat.id);

  const closed = await closeConversationSideChat(
    user.id,
    created.sideChat.id,
    { connection },
  );
  assert.equal(closed.status, "closed");
  assert.equal(
    calls.some(
      (entry) =>
        entry.method === "thread/delete" &&
        entry.params.threadId === "side-thread",
    ),
    true,
  );
  assert.equal(db.getConversationState(user.id, created.sideChat.childConversationId!), null);
  assert.throws(
    () => reopenConversationSideChat(user.id, created.sideChat.id),
    (error: unknown) =>
      error instanceof Error &&
      (error as { code?: string }).code === "storage_unsupported",
  );
  assert.throws(
    () => saveConversationSideChat(user.id, created.sideChat.id),
    (error: unknown) =>
      error instanceof Error &&
      (error as { code?: string }).code === "storage_unsupported",
  );
});

test("Claude native fork captures the child session id and honors session persistence flags", async () => {
  const claudeHome = path.join(tempRoot, "claude-home");
  const parentId = "11111111-2222-3333-8444-555555555555";
  const childId = "66666666-7777-8888-8999-aaaaaaaaaaaa";
  fs.mkdirSync(path.join(claudeHome, "projects", "demo"), { recursive: true });
  const parentTranscript = path.join(claudeHome, "projects", "demo", `${parentId}.jsonl`);
  fs.writeFileSync(
    parentTranscript,
    JSON.stringify({
      type: "user",
      cwd: "/workspace/side",
      message: { role: "user", content: [{ type: "text", text: "parent" }] },
    }) + "\n",
  );
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(parentTranscript, old, old);
  const claudeHost = db.insertHost(user.id, "side-chat-claude-host", {
    name: "Side Chat Claude Host",
    kind: "local",
    claudeHome,
    claudeBin: "claude",
    enabled: true,
  });

  const spec = buildLocalClaudeResumeCommand({
    hostConfig: claudeHost.config,
    sessionId: parentId,
    forkSession: true,
    persistSession: false,
    permissionMode: "plan",
    binaryOverride: "claude",
  });
  assert.deepEqual(spec.args.slice(0, 7), [
    "--resume",
    parentId,
    "--fork-session",
    "-p",
    "--output-format",
    "stream-json",
    "--include-partial-messages",
  ]);
  assert.equal(spec.args.includes("--no-session-persistence"), true);
  assert.equal(spec.args.includes("--session-id"), false);

  let spawnedArgs: readonly string[] = [];
  const events: Array<{ event: string; data: unknown }> = [];
  const unsubscribe = subscribeLocalClaudeStream(childId, (event, data) => {
    events.push({ event, data });
  });
  const child = new FakeChild();
  const spawned = await sendLocalClaudeResumeMessage({
    userId: user.id,
    host: claudeHost,
    sessionId: parentId,
    forkSession: true,
    persistSession: false,
    text: "Continue as a side chat",
    permissionMode: "plan",
    paseoDir: path.join(tempRoot, "no-paseo"),
    binaryOverride: "claude",
    spawnGraceMs: 25,
    spawnFn: (command, args, options) => {
      spawnedArgs = args;
      setTimeout(() => {
        child.stdout.write(
          JSON.stringify({
            type: "system",
            subtype: "init",
            session_id: childId,
            model: "claude-fixture",
          }) + "\n",
        );
      }, 5);
      return child as unknown as import("node:child_process").ChildProcessWithoutNullStreams;
    },
  });
  unsubscribe();
  assert.equal(spawned.nativeId, childId);
  assert.equal(spawned.sessionId, `claude:${childId}`);
  assert.equal(spawnedArgs.includes("--fork-session"), true);
  assert.equal(spawnedArgs.includes("--no-session-persistence"), true);
  assert.equal(events.some((entry) => entry.event === "status"), true);

  child.emit("close", 0, null);
  closeAllLocalClaudeResumeTurns();
});

test("AGY ACP capability gate creates a persistent side chat and rejects ephemeral silently", async () => {
  const acpHost = db.insertHost(user.id, "side-chat-acp-host", {
    name: "Side Chat ACP Host",
    kind: "local",
    agyBin: process.execPath,
    enabled: true,
  });
  const launch = { command: process.execPath, args: [acpFixture] };
  const acpCwd = path.join(tempRoot, "acp-workspace");
  fs.mkdirSync(acpCwd, { recursive: true });
  const parent = await createAcpSession(
    user.id,
    acpHost,
    acpCwd,
    launch,
  );
  const fork = await forkAcpSession(
    user.id,
    acpHost,
    parent.acpSessionId,
    acpCwd,
    { launchOverride: launch },
  );
  assert.notEqual(fork.acpSessionId, parent.acpSessionId);
  assert.deepEqual(fork.sessionCapabilities?.fork, {});
  closeAcpSession(user.id, acpHost.id, fork.canonicalId);

  const acpWorkspace = db.insertWorkspace({
    id: "side-chat-acp-workspace",
    userId: user.id,
    projectId: null,
    hostId: acpHost.id,
    cwd: acpCwd,
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  db.savePathMapping({
    userId: user.id,
    hostId: acpHost.id,
    workspaceId: acpWorkspace.id,
    localRoot: null,
    hostRoot: acpCwd,
    state: "verified",
    platform: "win32",
    caseSensitivity: "insensitive",
    homePath: "/home/tester",
    verifiedAt: Date.now(),
    errorCode: null,
    error: null,
  });
  const parentId = conversationIdentityKey({
    providerId: "agy",
    hostId: acpHost.id,
    nativeId: parent.acpSessionId,
  });
  const created = await createConversationSideChat(
    user.id,
    {
      parentConversationId: parentId,
      workspaceId: acpWorkspace.id,
      storage: "ephemeral",
    },
  );
  assert.equal(created.sideChat.requestedStorage, "ephemeral");
  assert.equal(created.sideChat.storage, "persistent");
  assert.equal(created.sideChat.storageDowngraded, true);
  assert.equal(created.session.sideChat?.storageDowngraded, true);
  closeAcpSession(user.id, acpHost.id, parent.canonicalId);
});

test.after(() => {
  closeAllLocalClaudeResumeTurns();
  closeAllAcpSessions();
});
