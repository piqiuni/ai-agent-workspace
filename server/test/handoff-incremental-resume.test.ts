import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-inc-"));
process.env.CODEX_HUB_DATA = path.join(root, "data");

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const turnLinksMod = await import("../src/db/turnLinks.js");
const { stripHandoffEnvelope, extractCleanSessionTitleText } = await import("../src/sessions/titleSanitize.js");
const { collectGroupTurnSegments, buildFullHandoffBrief } = await import("../src/sessions/handoffFullContext.js");
const { createConversationSideChat } = await import("../src/conversationSideChats.js");
const { sidePolicy } = await import("../src/sideChats/nativeDispatch.js");
const { db: connection } = await import("../src/db/core.js");

test.after(() => {
  connection.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test("stripHandoffEnvelope and title sanitization strip nested handoff headers", () => {
  const envelope = [
    "[Cross-Agent Handoff Context]",
    "- Source Agent: Codex",
    "- Conversation: 初始测试",
    "",
    "### Recent Conversation Summary — Full History (1 turn(s))",
    "1. User: old prompt",
    "",
    "### Next Turn Instruction",
    "现在是什么模型",
  ].join("\n");
  assert.equal(stripHandoffEnvelope(envelope), "现在是什么模型");
  assert.equal(extractCleanSessionTitleText(envelope), "现在是什么模型");

  const unclosed = "[Cross-Agent Handoff Context]\n- Source Agent: Codex\n";
  assert.equal(stripHandoffEnvelope(unclosed), "");
  assert.equal(extractCleanSessionTitleText(unclosed), null);
});

test("findReusableProviderLink normalizes slashes, trailing slash, and listTurnLinkGroupsForUser batches chains", () => {
  const user = dbMod.createUser({
    id: "u-link",
    username: "link-user",
    passwordHash: authMod.hashPassword("pw"),
    role: "member",
  });
  const first = turnLinksMod.appendTurnLink({
    userId: user.id,
    hostId: "h1",
    provider: "agy",
    sessionId: "agy:s2",
    cwd: "C:\\Projects\\ZGCA\\",
    source: { provider: "codex", sessionId: "codex-1", cwd: "C:/Projects/ZGCA" },
    createdAt: 2000,
  });
  const reusable = turnLinksMod.findReusableProviderLink(
    first.links,
    "h1",
    "codex",
    "c:/projects/zgca///",
    first.groupId,
  );
  assert.equal(reusable?.sessionId, "codex-1");

  const groups = turnLinksMod.listTurnLinkGroupsForUser(user.id);
  const codexMeta = groups.get("h1\u0000codex-1");
  const agyMeta = groups.get("h1\u0000agy:s2");
  assert.equal(codexMeta?.groupId, first.groupId);
  assert.equal(agyMeta?.groupId, first.groupId);
  assert.deepEqual(codexMeta?.providers, ["codex", "agy"]);
});

test("collectGroupTurnSegments excludes reused session and turns before cutoff and strips nested handoff text", async () => {
  const host = { id: "h1", userId: "u-link", config: { name: "local", kind: "local" as const } } as never;
  const existingLinks = [
    { id: "l1", groupId: "g1", seq: 1, userId: "u-link", hostId: "h1", provider: "codex" as const, sessionId: "codex-1", cwd: "/repo", title: "T", handoffSummary: null, createdAt: 1000 },
    { id: "l2", groupId: "g1", seq: 2, userId: "u-link", hostId: "h1", provider: "agy" as const, sessionId: "agy:2", cwd: "/repo", title: "T", handoffSummary: null, createdAt: 2000 },
  ];
  const segments = await collectGroupTurnSegments({
    userId: "u-link",
    host,
    sourceSessionId: "agy:2",
    currentProvider: "agy",
    existingLinks,
    afterSessionId: "codex-1",
    excludeSessionId: "codex-1",
    afterTimestampMs: 1500,
    primarySourceContext: {
      provider: "agy",
      title: "T",
      cwd: "/repo",
      turns: [
        { id: "old", status: "completed", startedAt: 1000, completedAt: 1200, durationMs: 200, items: [{ id: "i1", type: "userMessage", text: "already seen", media: [], raw: null }], error: null },
        { id: "new", status: "completed", startedAt: 2000, completedAt: 2500, durationMs: 500, items: [{ id: "i2", type: "userMessage", text: "[Cross-Agent Handoff Context]\n### Next Turn Instruction\nfresh question", media: [], raw: null }, { id: "i3", type: "agentMessage", text: "AGY answer", media: [], raw: null }], error: null },
      ],
    },
    readContext: async () => ({ provider: "codex", title: "T", cwd: "/repo", turns: [] }),
  });

  assert.equal(segments.length, 1);
  assert.equal(segments[0]!.sessionId, "agy:2");
  assert.equal(segments[0]!.turns.length, 1);
  const brief = buildFullHandoffBrief({
    sourceProvider: "agy",
    sourceTitle: "T",
    recentTurns: [],
    turnSegments: segments,
    userPrompt: "back to codex",
  });
  assert.match(brief.prompt, /fresh question/);
  assert.match(brief.prompt, /AGY answer/);
  assert.doesNotMatch(brief.prompt, /already seen/);
  assert.equal((brief.prompt.match(/\[Cross-Agent Handoff Context\]/g) ?? []).length, 1);
});

test("sideChat permission defaults to readonly and supports workspace-write policy", async () => {
  const boundary = { at: 1, sourceTurnId: "t1", sourceItems: 0, digest: "abc" };
  assert.match(sidePolicy("codex", boundary), /read-only/i);
  assert.match(sidePolicy("codex", boundary, "workspace-write"), /read-write fix mode/i);

  const user = dbMod.createUser({
    id: "u-sc",
    username: "sc-user",
    passwordHash: authMod.hashPassword("pw"),
    role: "member",
  });
  const host = dbMod.insertHost(user.id, "h-sc", { name: "Local", kind: "local" });
  const ws = dbMod.insertWorkspace({
    id: "ws-sc",
    userId: user.id,
    projectId: null,
    hostId: host.id,
    cwd: root,
    branch: "main",
    kind: "checkout",
    parentWorkspaceId: null,
  });
  dbMod.savePathMapping({
    userId: user.id,
    hostId: host.id,
    workspaceId: ws.id,
    localRoot: null,
    hostRoot: root,
    state: "verified",
    platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
    homePath: null,
    verifiedAt: Date.now(),
    errorCode: null,
    error: null,
  });
  let seenSandbox: unknown = null;
  const mockConn = {
    request: async (method: string, params?: Record<string, unknown>) => {
      if (method === "command/exec") {
        return { exitCode: 0, stdout: "SOVREL_COMMAND_RUNNER_OK\n", stderr: "" };
      }
      if (method === "thread/turns/list") return { data: [] };
      if (method === "thread/fork") {
        seenSandbox = params?.sandbox;
        return { thread: { id: "child-rw-1", title: "RW" } };
      }
      if (method === "turn/start") return { turn: { id: "turn-1" } };
      return {};
    },
    subscribe: () => () => {},
  };
  const created = await createConversationSideChat(
    user.id,
    {
      parentConversationId: `conversation:v1:${JSON.stringify(["codex", "default", host.id, "parent-1"])}`,
      workspaceId: ws.id,
      storage: "ephemeral",
      mode: "native",
      permission: "workspace-write",
      initialMessage: "fix error",
    },
    { connection: mockConn as never },
  );
  assert.equal(created.sideChat.permission, "workspace-write");
  assert.equal(seenSandbox, "workspace-write");
});
