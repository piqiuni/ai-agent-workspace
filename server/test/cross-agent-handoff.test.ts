import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import type { HostRow } from "../src/db.js";
import {
  appendTurnLink,
  ensureTurnLinksSchema,
  findReusableProviderLink,
  listTurnLinkGroup,
} from "../src/db/turnLinks.js";
import {
  buildHandoffBrief,
  collectLightweightGitDiffStat,
  executeCrossAgentHandoff,
  HandoffError,
} from "../src/sessions/handoff.js";
import type { TranscriptTurn } from "../src/sessions/types.js";

function createTestHost(id = "host-local"): HostRow {
  return {
    id,
    userId: "user-1",
    config: {
      name: "Local Dev",
      kind: "local",
      enabled: true,
    },
    createdAt: 1,
    updatedAt: 1,
  } as HostRow;
}

function sampleTurn(id: string, userText: string, assistantText: string): TranscriptTurn {
  return {
    id,
    status: "completed",
    startedAt: 1000,
    completedAt: 2000,
    durationMs: 1000,
    items: [
      { id: `${id}-u`, type: "userMessage", text: userText, media: [], raw: null },
      { id: `${id}-a`, type: "agentMessage", text: assistantText, media: [], raw: null },
    ],
    error: null,
  };
}

test("turnLinks persists multi-hop handoff chains in SQLite and queries from any member", () => {
  const memDb = new DatabaseSync(":memory:");
  ensureTurnLinksSchema(memDb);
  ensureTurnLinksSchema(memDb); // idempotent

  const first = appendTurnLink(
    {
      userId: "user-1",
      hostId: "host-1",
      provider: "agy",
      sessionId: "agy:conv-a",
      cwd: "/repo/demo",
      title: "Refactor auth",
      handoffSummary: "Handoff from Codex · 2 turns",
      source: {
        provider: "codex",
        sessionId: "codex-thread-1",
        cwd: "/repo/demo",
        title: "Refactor auth",
      },
      createdAt: 100,
    },
    memDb,
  );

  assert.ok(first.groupId.startsWith("tlg-"));
  assert.equal(first.links.length, 2);
  assert.equal(first.links[0]!.seq, 1);
  assert.equal(first.links[0]!.provider, "codex");
  assert.equal(first.links[0]!.sessionId, "codex-thread-1");
  assert.equal(first.links[1]!.seq, 2);
  assert.equal(first.links[1]!.provider, "agy");
  assert.equal(first.links[1]!.sessionId, "agy:conv-a");

  const second = appendTurnLink(
    {
      userId: "user-1",
      hostId: "host-1",
      provider: "claude-code",
      sessionId: "claude:11111111-1111-4111-8111-111111111111",
      cwd: "/repo/demo",
      title: "Add regression tests",
      handoffSummary: "Handoff from AGY · with git diff",
      source: {
        provider: "agy",
        sessionId: "agy:conv-a",
      },
      createdAt: 200,
    },
    memDb,
  );

  assert.equal(second.groupId, first.groupId);
  assert.equal(second.links.length, 3);
  assert.deepEqual(
    second.links.map((item) => item.provider),
    ["codex", "agy", "claude-code"],
  );

  // Querying by ANY member returns the complete ordered chain.
  const fromOrigin = listTurnLinkGroup("user-1", "host-1", "codex-thread-1", memDb);
  const fromMiddle = listTurnLinkGroup("user-1", "host-1", "agy:conv-a", memDb);
  const fromLatest = listTurnLinkGroup(
    "user-1",
    "host-1",
    "claude:11111111-1111-4111-8111-111111111111",
    memDb,
  );
  assert.equal(fromOrigin.groupId, first.groupId);
  assert.equal(fromMiddle.groupId, first.groupId);
  assert.equal(fromLatest.groupId, first.groupId);
  assert.equal(fromOrigin.links.length, 3);
  assert.equal(fromLatest.links.length, 3);

  // User isolation
  const otherUser = listTurnLinkGroup("user-2", "host-1", "codex-thread-1", memDb);
  assert.equal(otherUser.groupId, null);
  assert.equal(otherUser.links.length, 0);

  // Reusable provider lookup enforces matching host and cwd
  const matchSameCwd = findReusableProviderLink(second.links, "host-1", "codex", "/repo/demo/");
  assert.equal(matchSameCwd?.sessionId, "codex-thread-1");
  const mismatchCwd = findReusableProviderLink(second.links, "host-1", "codex", "/repo/other");
  assert.equal(mismatchCwd, null);

  memDb.close();
});

test("buildHandoffBrief builds compact structured context and collectLightweightGitDiffStat handles git & non-git dirs", async () => {
  const brief = buildHandoffBrief({
    sourceProvider: "codex",
    sourceTitle: "Implement handoff API",
    recentTurns: [
      sampleTurn("t1", "Design the SQLite schema", "Created conversation_turn_links with group_id and seq."),
      sampleTurn("t2", "Add the route", "Mounted GET turn-links and POST handoff routes."),
    ],
    cwd: "/workspace/app",
    userPrompt: "Write comprehensive unit tests for edge cases",
    gitDiffStat: " server/src/db/turnLinks.ts | 120 ++++\n 1 file changed, 120 insertions(+)",
  });

  assert.match(brief.prompt, /\[Cross-Agent Handoff Context\]/);
  assert.match(brief.prompt, /Source Agent: Codex/);
  assert.match(brief.prompt, /Workspace: \/workspace\/app/);
  assert.match(brief.prompt, /Recent Conversation Summary/);
  assert.match(brief.prompt, /Design the SQLite schema/);
  assert.match(brief.prompt, /Workspace Git Changes/);
  assert.match(brief.prompt, /turnLinks\.ts/);
  assert.match(brief.prompt, /### Next Turn Instruction\nWrite comprehensive unit tests for edge cases/);
  assert.match(brief.summary, /Handoff from Codex/);

  // Non-git directory silently returns null
  const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-nongit-"));
  try {
    const noStat = await collectLightweightGitDiffStat(nonGitDir);
    assert.equal(noStat, null);
  } finally {
    fs.rmSync(nonGitDir, { recursive: true, force: true });
  }

  // Real temporary git repo returns diff stat cleanly
  const gitDir = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-git-"));
  try {
    execFileSync("git", ["-C", gitDir, "init"], { stdio: "ignore" });
    execFileSync("git", ["-C", gitDir, "config", "user.email", "test@example.com"], { stdio: "ignore" });
    execFileSync("git", ["-C", gitDir, "config", "user.name", "Test"], { stdio: "ignore" });
    fs.writeFileSync(path.join(gitDir, "hello.txt"), "v1\n", "utf8");
    execFileSync("git", ["-C", gitDir, "add", "hello.txt"], { stdio: "ignore" });
    execFileSync("git", ["-C", gitDir, "commit", "-m", "init"], { stdio: "ignore" });
    fs.writeFileSync(path.join(gitDir, "hello.txt"), "v1\nv2\n", "utf8");

    const stat = await collectLightweightGitDiffStat(gitDir);
    assert.ok(stat && stat.includes("hello.txt"), `expected diff stat to mention hello.txt, got: ${stat}`);
  } finally {
    fs.rmSync(gitDir, { recursive: true, force: true });
  }
});

test("executeCrossAgentHandoff routes same-provider natively, creates new cross-provider segment, and reuses idle segments", async () => {
  const memDb = new DatabaseSync(":memory:");
  ensureTurnLinksSchema(memDb);
  const host = createTestHost();

  const existingCalls: Array<{ provider: string; sessionId: string; text: string; cwd: string | null }> = [];
  const createCalls: Array<{ provider: string; text: string; cwd: string | null }> = [];

  // 1. Same provider (Codex -> Codex) stays in native session with zero new link rows
  const same = await executeCrossAgentHandoff({
    userId: "user-1",
    host,
    sourceSessionId: "codex-1",
    targetProvider: "codex",
    text: "Continue refactoring",
    cwd: "/repo/work",
    deps: {
      database: memDb,
      sendToExisting: async (params) => {
        existingCalls.push({
          provider: params.provider,
          sessionId: params.sessionId,
          text: params.text,
          cwd: params.cwd,
        });
        return { sessionId: params.sessionId, turnId: "turn-same-1" };
      },
      createAndSend: async () => {
        throw new Error("should not create a new session for same-provider turn");
      },
    },
  });

  assert.equal(same.handedOff, false);
  assert.equal(same.reused, true);
  assert.equal(same.targetSessionId, "codex-1");
  assert.equal(same.links.length, 0);
  assert.equal(existingCalls.length, 1);
  assert.equal(existingCalls[0]!.text, "Continue refactoring");

  // 2. Cross provider (Codex -> AGY) preserves hostId & cwd and creates a linked native AGY session
  const toAgy = await executeCrossAgentHandoff({
    userId: "user-1",
    host,
    sourceSessionId: "codex-1",
    targetProvider: "agy",
    text: "Review the diff and check UI layout",
    deps: {
      database: memDb,
      collectGitDiffStat: async () => " web/src/components/Composer.tsx | 12 ++--",
      readSourceContext: async () => ({
        provider: "codex",
        title: "Cross-agent handoff",
        cwd: "/repo/work",
        turns: [sampleTurn("t1", "Build backend", "Backend done.")],
      }),
      createAndSend: async (params) => {
        createCalls.push({ provider: params.provider, text: params.text, cwd: params.cwd });
        return { sessionId: "agy:conv-99", turnId: "turn-agy-1", title: "AGY review" };
      },
    },
  });

  assert.equal(toAgy.handedOff, true);
  assert.equal(toAgy.reused, false);
  assert.equal(toAgy.targetProvider, "agy");
  assert.equal(toAgy.targetSessionId, "agy:conv-99");
  assert.equal(toAgy.links.length, 2);
  assert.equal(createCalls.length, 1);
  assert.equal(createCalls[0]!.cwd, "/repo/work");
  assert.match(createCalls[0]!.text, /\[Cross-Agent Handoff Context\]/);
  assert.match(createCalls[0]!.text, /Composer\.tsx/);
  assert.match(createCalls[0]!.text, /Review the diff and check UI layout/);

  // 3. Cross provider back (AGY -> Codex) reuses the idle native Codex segment from the same chain!
  const backToCodex = await executeCrossAgentHandoff({
    userId: "user-1",
    host,
    sourceSessionId: "agy:conv-99",
    targetProvider: "codex",
    text: "Apply the review fixes",
    deps: {
      database: memDb,
      collectGitDiffStat: async () => null,
      readSourceContext: async () => ({
        provider: "agy",
        title: "AGY review",
        cwd: "/repo/work",
        turns: [sampleTurn("t2", "Review UI", "Found one spacing tweak.")],
      }),
      isSessionIdle: (_u, _h, provider, sid) => provider === "codex" && sid === "codex-1",
      sendToExisting: async (params) => {
        existingCalls.push({
          provider: params.provider,
          sessionId: params.sessionId,
          text: params.text,
          cwd: params.cwd,
        });
        return { sessionId: params.sessionId, turnId: "turn-codex-2" };
      },
      createAndSend: async () => {
        throw new Error("should reuse idle Codex segment in the same turn link group");
      },
    },
  });

  assert.equal(backToCodex.handedOff, true);
  assert.equal(backToCodex.reused, true);
  assert.equal(backToCodex.groupId, toAgy.groupId);
  assert.equal(backToCodex.targetSessionId, "codex-1");
  assert.equal(backToCodex.links.length, 3);
  assert.deepEqual(
    backToCodex.links.map((entry) => entry.provider),
    ["codex", "agy", "codex"],
  );

  // 4. Busy reusable segment falls back to creating a fresh segment instead of colliding
  const busyFallback = await executeCrossAgentHandoff({
    userId: "user-1",
    host,
    sourceSessionId: "codex-1",
    targetProvider: "agy",
    text: "Run parallel verification",
    deps: {
      database: memDb,
      collectGitDiffStat: async () => null,
      readSourceContext: async () => ({
        provider: "codex",
        title: "Cross-agent handoff",
        cwd: "/repo/work",
        turns: [],
      }),
      isSessionIdle: () => false,
      createAndSend: async (params) => {
        createCalls.push({ provider: params.provider, text: params.text, cwd: params.cwd });
        return { sessionId: "agy:conv-100", turnId: "turn-agy-2" };
      },
    },
  });

  assert.equal(busyFallback.reused, false);
  assert.equal(busyFallback.targetSessionId, "agy:conv-100");
  assert.equal(busyFallback.links.length, 4);

  // 5. Validation & read-only guardrails
  await assert.rejects(
    () =>
      executeCrossAgentHandoff({
        userId: "user-1",
        host,
        sourceSessionId: "codex-1",
        targetProvider: "agy",
        text: "   ",
        deps: { database: memDb },
      }),
    (err: unknown) => err instanceof HandoffError && err.status === 400,
  );

  await assert.rejects(
    () =>
      executeCrossAgentHandoff({
        userId: "user-1",
        host,
        sourceSessionId: "paseo:mirror-1",
        targetProvider: "codex",
        text: "Cannot hand off from read-only mirror",
        deps: { database: memDb },
      }),
    (err: unknown) => err instanceof HandoffError && err.status === 409,
  );

  memDb.close();
});

test("Issue #165/#11 handoff never reuses an unrelated Codex conversation from another groupId on the same host & cwd", async () => {
  const memDb = new DatabaseSync(":memory:");
  ensureTurnLinksSchema(memDb);
  const host = createTestHost();

  // Seed an unrelated prior handoff chain on the EXACT same host and cwd containing an old Codex session.
  const unrelatedChain = appendTurnLink(
    {
      userId: "user-1",
      hostId: host.id,
      provider: "agy",
      sessionId: "agy:other-conv",
      cwd: "/repo/shared",
      title: "Unrelated old task",
      source: {
        provider: "codex",
        sessionId: "codex-unrelated-old",
        cwd: "/repo/shared",
        title: "Unrelated old Codex thread",
      },
      createdAt: 50,
    },
    memDb,
  );

  // findReusableProviderLink must reject entries outside expectedGroupId.
  assert.equal(
    findReusableProviderLink(
      unrelatedChain.links,
      host.id,
      "codex",
      "/repo/shared",
      "tlg-different-group",
    ),
    null,
  );

  // Handing off from a brand-new AGY session on the same host & cwd MUST create a fresh Codex thread.
  const createdPrompts: string[] = [];
  const reusedCalls: string[] = [];
  const res = await executeCrossAgentHandoff({
    userId: "user-1",
    host,
    sourceSessionId: "agy:fresh-conv-1",
    targetProvider: "codex",
    text: "Implement the parser fix",
    cwd: "/repo/shared",
    deps: {
      database: memDb,
      collectGitDiffStat: async () => " server/src/parser.ts | 4 ++--",
      readSourceContext: async () => ({
        provider: "agy",
        title: "Fresh AGY task",
        cwd: "/repo/shared",
        turns: [sampleTurn("t-agy-1", "Check parser bug", "Found root cause in parser.ts")],
      }),
      isSessionIdle: () => true,
      sendToExisting: async (params) => {
        reusedCalls.push(params.sessionId);
        return { sessionId: params.sessionId, turnId: "wrong-turn" };
      },
      createAndSend: async (params) => {
        createdPrompts.push(params.text);
        return { sessionId: "codex-fresh-real-id", turnId: "turn-fresh-1", title: "Fresh Codex thread" };
      },
    },
  });

  assert.equal(reusedCalls.length, 0, "must never send to an unrelated Codex thread");
  assert.equal(res.reused, false);
  assert.equal(res.handedOff, true);
  assert.equal(res.targetSessionId, "codex-fresh-real-id");
  assert.notEqual(res.groupId, unrelatedChain.groupId);
  assert.equal(res.cwd, "/repo/shared");
  assert.equal(res.title, "Fresh Codex thread");
  assert.equal(createdPrompts.length, 1);
  assert.match(createdPrompts[0]!, /\[Cross-Agent Handoff Context\]/);
  assert.match(createdPrompts[0]!, /Found root cause in parser\.ts/);
  assert.match(createdPrompts[0]!, /Implement the parser fix/);

  // Only the fresh chain's Codex segment may be reused on subsequent handoffs in this chain.
  const groupLinks = listTurnLinkGroup("user-1", host.id, "codex-fresh-real-id", memDb);
  assert.equal(groupLinks.groupId, res.groupId);
  assert.deepEqual(
    groupLinks.links.map((entry) => entry.sessionId),
    ["agy:fresh-conv-1", "codex-fresh-real-id"],
  );

  memDb.close();
});
