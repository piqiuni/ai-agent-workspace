import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "w19-agent-switch-test-"));
process.env.CODEX_HUB_DATA = tmpRoot;

const { buildFullHandoffBrief, collectGroupTurnSegments, MAX_FULL_CONTEXT_CHARS } = await import(
  "../src/sessions/handoffFullContext.js"
);
const { executeCrossAgentHandoff } = await import("../src/sessions/handoff.js");
const { loadUnifiedTurnLinkTimeline } = await import("../src/sessions/unifiedTimeline.js");
const { appendTurnLink, ensureTurnLinksSchema } = await import("../src/db/turnLinks.js");
const { sendLocalAgyResumeMessage } = await import("../src/providers/agy/localResume.js");
const { sendLocalClaudeResumeMessage } = await import("../src/providers/claude/localResume.js");

test.after(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    /* ignore cleanup timing */
  }
});

function makeHost(id = "host-local") {
  return {
    id,
    user_id: "user-1",
    config: { name: "win", kind: "local" as const },
    created_at: 1,
  };
}

function makeTurn(index: number, prefix = "Turn") {
  return {
    id: `turn-${prefix}-${index}`,
    status: "completed",
    startedAt: 1_700_000_000_000 + index * 1000,
    completedAt: 1_700_000_000_500 + index * 1000,
    durationMs: 500,
    error: null,
    items: [
      {
        id: `u-${prefix}-${index}`,
        type: "userMessage",
        text: `${prefix} user prompt #${index}`,
        media:
          index === 1
            ? [
                {
                  kind: "image" as const,
                  url: "/api/media/diagram.png",
                  name: "diagram.png",
                },
              ]
            : [],
        raw: null,
      },
      ...(index === 2
        ? [
            {
              id: `tool-${prefix}-${index}`,
              type: "toolCall",
              text: null,
              media: [],
              tool: {
                type: "edit_file",
                name: "edit_file",
                namespace: null,
                callId: `call-${index}`,
                status: "completed",
                arguments: { path: "src/app.ts" },
                argumentsText: null,
                command: null,
                cwd: null,
                exitCode: 0,
                durationMs: 12,
                output: null,
                stdout: null,
                stderr: null,
                error: null,
                tools: null,
                truncated: false,
              },
              raw: null,
            },
          ]
        : []),
      {
        id: `a-${prefix}-${index}`,
        type: "assistantMessage",
        text: `${prefix} assistant answer #${index}`,
        media: [],
        raw: null,
      },
    ],
  };
}

test("#205 buildFullHandoffBrief preserves >6 turns verbatim plus tools & attachments", () => {
  const turns = Array.from({ length: 25 }, (_, i) => makeTurn(i + 1, "Demo"));
  const result = buildFullHandoffBrief({
    sourceProvider: "codex",
    sourceTitle: "Long Architecture Session",
    recentTurns: turns,
    cwd: "C:/repo/demo",
    userPrompt: "Continue step 26 cleanly",
    gitDiffStat: " src/index.ts | 10 +++++++---",
    archiveDataDir: tmpRoot,
  });

  assert.equal(result.archivePath, null);
  assert.match(result.prompt, /Full History \(25 turn\(s\)\)/);
  assert.ok(result.prompt.includes("Demo user prompt #1"), "keeps earliest turn #1");
  assert.ok(result.prompt.includes("Demo assistant answer #1"));
  assert.ok(result.prompt.includes("Demo user prompt #25"), "keeps latest turn #25");
  assert.ok(result.prompt.includes("Tools: edit_file(src/app.ts) [completed]"));
  assert.ok(result.prompt.includes("Attachments: image(diagram.png)"));
  assert.match(result.prompt, /### Next Turn Instruction\nContinue step 26 cleanly$/);
});

test("#205 collectGroupTurnSegments aggregates multi-hop chain & slices strictly after latest reused session", async () => {
  const host = makeHost();
  const baseLinks = [
    {
      id: "l1",
      groupId: "grp-1",
      seq: 1,
      userId: "user-1",
      hostId: host.id,
      provider: "codex" as const,
      sessionId: "codex-A",
      cwd: "/repo",
      title: "Start",
      handoffSummary: null,
      createdAt: 1,
    },
    {
      id: "l2",
      groupId: "grp-1",
      seq: 2,
      userId: "user-1",
      hostId: host.id,
      provider: "agy" as const,
      sessionId: "agy:B",
      cwd: "/repo",
      title: "AGY leg",
      handoffSummary: "Moved to AGY",
      createdAt: 2,
    },
    {
      id: "l3",
      groupId: "grp-1",
      seq: 3,
      userId: "user-1",
      hostId: host.id,
      provider: "codex" as const,
      sessionId: "codex-A",
      cwd: "/repo",
      title: "Back to Codex",
      handoffSummary: "Back to A",
      createdAt: 3,
    },
    {
      id: "l4",
      groupId: "grp-1",
      seq: 4,
      userId: "user-1",
      hostId: host.id,
      provider: "claude-code" as const,
      sessionId: "claude:C",
      cwd: "/repo",
      title: "Claude leg",
      handoffSummary: "Moved to Claude",
      createdAt: 4,
    },
  ];

  const reads = new Map([
    ["codex-A", [makeTurn(1, "CodexA")]],
    ["agy:B", [makeTurn(1, "AgyB")]],
    ["claude:C", [makeTurn(1, "ClaudeC")]],
  ]);

  const readContext = async (_u: string, _h: typeof host, sid: string, provider: "codex" | "agy" | "claude-code") => ({
    provider,
    title: sid,
    cwd: "/repo",
    turns: reads.get(sid) ?? [],
  });

  // 1) New target segment gets full deduplicated chain chronologically (A -> B -> C)
  const full = await collectGroupTurnSegments({
    userId: "user-1",
    host,
    sourceSessionId: "claude:C",
    currentProvider: "claude-code",
    existingLinks: baseLinks,
    primarySourceContext: { provider: "claude-code", title: "Claude leg", cwd: "/repo", turns: [makeTurn(1, "ClaudeC")] },
    readContext,
    afterSessionId: null,
  });
  assert.deepEqual(
    full.map((s) => s.sessionId),
    ["codex-A", "agy:B", "claude:C"],
  );

  // 2) Reusing codex-A after l3 (lastIndexOf codex-A === index 2) gets ONLY delta after index 2 -> [claude:C]
  const delta = await collectGroupTurnSegments({
    userId: "user-1",
    host,
    sourceSessionId: "claude:C",
    currentProvider: "claude-code",
    existingLinks: baseLinks,
    primarySourceContext: { provider: "claude-code", title: "Claude leg", cwd: "/repo", turns: [makeTurn(1, "ClaudeC")] },
    readContext,
    afterSessionId: "codex-A",
  });
  assert.deepEqual(
    delta.map((s) => s.sessionId),
    ["claude:C"],
  );
});

test("#205 buildFullHandoffBrief persists unabridged archive when >120k chars and preserves footer", () => {
  const bigChunk = "A".repeat(8_000);
  const turns = Array.from({ length: 20 }, (_, i) => ({
    id: `big-${i + 1}`,
    status: "completed",
    startedAt: 1000 + i,
    completedAt: 2000 + i,
    durationMs: 1000,
    error: null,
    items: [
      { id: `u-${i}`, type: "userMessage", text: `Big question ${i + 1}: ${bigChunk}`, media: [], raw: null },
      { id: `a-${i}`, type: "assistantMessage", text: `Big answer ${i + 1}: ${bigChunk}`, media: [], raw: null },
    ],
  }));

  const brief = buildFullHandoffBrief({
    sourceProvider: "agy",
    sourceTitle: "Massive Session",
    recentTurns: turns,
    cwd: "C:/repo/massive",
    userPrompt: "Finish final verification",
    groupId: "grp-massive",
    archiveDataDir: tmpRoot,
  });

  assert.ok(brief.prompt.length <= MAX_FULL_CONTEXT_CHARS, "keeps brief within 120k budget");
  assert.ok(brief.archivePath, "writes unabridged archive file");
  assert.ok(fs.existsSync(brief.archivePath!), "archive file exists on disk");
  const archived = fs.readFileSync(brief.archivePath!, "utf8");
  assert.ok(archived.includes("Big question 1:"), "archive retains earliest turn");
  assert.ok(archived.includes("Big answer 20:"), "archive retains final turn");
  assert.match(brief.prompt, /Unabridged Conversation Archive:/);
  assert.match(brief.prompt, /### Next Turn Instruction\nFinish final verification$/);
});

test("#205 loadUnifiedTurnLinkTimeline and executeCrossAgentHandoff wire full chain end-to-end", async () => {
  const db = new DatabaseSync(":memory:");
  ensureTurnLinksSchema(db);
  const host = makeHost();

  const first = appendTurnLink(
    {
      userId: "user-1",
      hostId: host.id,
      groupId: null,
      provider: "agy",
      sessionId: "agy:seg-2",
      cwd: "/repo",
      title: "Seg 2",
      handoffSummary: "Codex -> AGY",
      source: { provider: "codex", sessionId: "codex-seg-1", cwd: "/repo", title: "Seg 1" },
    },
    db,
  );

  const dispatches: Array<{ text: string }> = [];
  const handoffResult = await executeCrossAgentHandoff({
    userId: "user-1",
    host,
    sourceSessionId: "agy:seg-2",
    targetProvider: "claude-code",
    text: "Proceed with Claude",
    cwd: "/repo",
    deps: {
      database: db,
      collectGitDiffStat: async () => null,
      isSessionIdle: () => true,
      readSourceContext: async (_u, _h, sid, provider) => ({
        provider,
        title: sid,
        cwd: "/repo",
        turns:
          sid === "codex-seg-1"
            ? Array.from({ length: 8 }, (_, idx) => makeTurn(idx + 1, "Seg1"))
            : [makeTurn(9, "Seg2")],
      }),
      createAndSend: async (params) => {
        dispatches.push({ text: params.text });
        return { sessionId: "claude:seg-3", turnId: "t-3", title: "Seg 3" };
      },
    },
  });

  assert.equal(handoffResult.groupId, first.groupId);
  assert.equal(dispatches.length, 1);
  assert.ok(dispatches[0]!.text.includes("Seg1 user prompt #1"));
  assert.ok(dispatches[0]!.text.includes("Seg1 user prompt #8"));
  assert.ok(dispatches[0]!.text.includes("Seg2 assistant answer #9"));
  assert.ok(dispatches[0]!.text.includes("--- Segment 1: Codex ---"));
  assert.ok(dispatches[0]!.text.includes("--- Segment 2: AGY ---"));

  const timeline = await loadUnifiedTurnLinkTimeline({
    userId: "user-1",
    host,
    sessionId: "agy:seg-2",
    database: db,
    readContext: async (_u, _h, sid, provider) => {
      if (sid === "claude:seg-3") throw new Error("transient read miss");
      return {
        provider,
        title: sid,
        cwd: "/repo",
        turns: [makeTurn(1, sid)],
      };
    },
  });

  assert.equal(timeline.segments.length, 3);
  assert.equal(timeline.segments[0]?.link.sessionId, "codex-seg-1");
  assert.equal(timeline.segments[1]?.active, true);
  assert.equal(timeline.segments[1]?.link.sessionId, "agy:seg-2");
  assert.deepEqual(timeline.segments[2]?.turns, []);
});

test("#205 AGY and Claude local resume allow >25k char handoff prompts without length rejection", async () => {
  const bigPrompt = "x".repeat(30_000);
  const host = makeHost();

  await assert.rejects(
    () =>
      sendLocalAgyResumeMessage({
        userId: "user-1",
        host,
        conversationId: "00000000-0000-4000-8000-000000000001",
        text: bigPrompt,
        antigravityRoot: path.join(tmpRoot, "missing-agy"),
      }),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.doesNotMatch(msg, /20,000|too long/i);
      return true;
    },
  );

  await assert.rejects(
    () =>
      sendLocalClaudeResumeMessage({
        userId: "user-1",
        host: {
          ...host,
          config: { ...host.config, claudeHome: path.join(tmpRoot, "missing-claude") },
        },
        sessionId: "00000000-0000-4000-8000-000000000002",
        text: bigPrompt,
        binaryOverride: "claude",
      }),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.doesNotMatch(msg, /20,000|too long/i);
      return true;
    },
  );
});
