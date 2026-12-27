import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-r4-agy-"));
const dataDir = path.join(tempRoot, "hub-data");
const brainDir = path.join(tempRoot, "agy-brain");
const paseoDir = path.join(tempRoot, "no-paseo");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(brainDir, { recursive: true });

process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "r4-agy-test-secret";
process.env.ANTIGRAVITY_BRAIN_DIR = brainDir;

const { clearAgySummariesDbCache, loadAgySummariesDbMap } = await import(
  "../src/sessions/localSessionUtils.js"
);
const {
  detectAgySubagentMarker,
  extractAgySystemMessageBody,
  recoverAgyUserText,
} = await import("../src/sessions/localAgyTranscript.js");
const { discoverLocalAgySessions, readLocalAgySessionTranscript } = await import(
  "../src/sessions/localAgySessions.js"
);
const { discoverRemoteAgySessions, clearRemoteAgyDiscoveryCache } = await import(
  "../src/sessions/remoteAgySessions.js"
);

function writeConv(cid: string, lines: Record<string, unknown>[], fileName = "transcript.jsonl"): void {
  const logsDir = path.join(brainDir, cid, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(
    path.join(logsDir, fileName),
    lines.map((row) => JSON.stringify(row)).join("\n") + "\n",
    "utf8",
  );
}

test("R4 Item #3: detectAgySubagentMarker filters subagent workers while keeping explicit user sessions visible", () => {
  assert.equal(
    detectAgySubagentMarker(
      "[Message] timestamp=2026-12-27T03:06:33Z sender=abc priority=MESSAGE_PRIORITY_HIGH content=work",
    ),
    true,
  );
  assert.equal(detectAgySubagentMarker("<subagent_reminder>do work</subagent_reminder>"), true);
  assert.equal(detectAgySubagentMarker("You are running as a subagent in a pipeline."), true);
  assert.equal(detectAgySubagentMarker("recorded on the board as #36 for @r4-sidebar-agy-open"), true);
  assert.equal(detectAgySubagentMarker("Regular user prompt about UI spacing."), false);

  const subMsgCid = "11111111-aaaa-4111-8111-111111111111";
  writeConv(subMsgCid, [
    {
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      created_at: "2026-12-27T01:00:00Z",
      content:
        "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-27T01:00:00Z sender=parent-1 priority=MESSAGE_PRIORITY_HIGH content=Investigate bug\n</SYSTEM_MESSAGE>",
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-27T01:00:05Z",
      content: "Done.",
    },
  ]);

  const subRemCid = "22222222-aaaa-4222-8222-222222222222";
  writeConv(subRemCid, [
    {
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      created_at: "2026-12-27T01:01:00Z",
      content: "<subagent_reminder>You are running as a subagent.</subagent_reminder>",
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-27T01:01:05Z",
      content: "Subagent finished.",
    },
  ]);

  const userCid = "33333333-aaaa-4333-8333-333333333333";
  writeConv(userCid, [
    {
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      created_at: "2026-12-27T01:02:00Z",
      content: "[Message] timestamp=2026-12-27T01:02:00Z sender=hub priority=LOW content=context",
    },
    {
      step_index: 1,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      created_at: "2026-12-27T01:02:01Z",
      content: "<USER_REQUEST>Explicit headless user session</USER_REQUEST>",
    },
    {
      step_index: 2,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-27T01:02:05Z",
      content: "Here is the answer.",
    },
  ]);

  const visible = discoverLocalAgySessions({ brainDir, paseoDir });
  const visibleIds = visible.map((s) => s.conversationId);
  assert.equal(visibleIds.includes(subMsgCid), false);
  assert.equal(visibleIds.includes(subRemCid), false);
  assert.equal(visibleIds.includes(userCid), true);

  // includeInternal still exposes subagent transcripts for inspection
  const all = discoverLocalAgySessions({ brainDir, paseoDir, includeInternal: true });
  assert.equal(all.find((s) => s.conversationId === subMsgCid)?.internal, true);
  assert.equal(all.find((s) => s.conversationId === subRemCid)?.internal, true);
  assert.equal(all.find((s) => s.conversationId === userCid)?.internal, false);
});

test("R4 Item #3: loadAgySummariesDbMap inspects PRAGMA table_info for is_internal/internal/is_subagent/parent_id", () => {
  const altRoot = path.join(tempRoot, "alt-agy");
  const altBrain = path.join(altRoot, "brain");
  fs.mkdirSync(altBrain, { recursive: true });
  const dbPath = path.join(altRoot, "conversation_summaries.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      preview TEXT,
      workspace_uris TEXT,
      parent_id TEXT,
      is_subagent INTEGER DEFAULT 0,
      internal INTEGER DEFAULT 0
    );
  `);
  db.prepare(
    "INSERT INTO conversation_summaries (conversation_id, title, preview, workspace_uris, parent_id, is_subagent, internal) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run("cid-flag", "Flagged Worker", "p", "[]", "", 1, 0);
  db.prepare(
    "INSERT INTO conversation_summaries (conversation_id, title, preview, workspace_uris, parent_id, is_subagent, internal) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run("cid-parent", "Child Worker", "p", "[]", "parent-uuid", 0, 0);
  db.prepare(
    "INSERT INTO conversation_summaries (conversation_id, title, preview, workspace_uris, parent_id, is_subagent, internal) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run("cid-normal", "Normal Chat", "p", "[]", "", 0, 0);
  db.close();

  clearAgySummariesDbCache();
  const map = loadAgySummariesDbMap(altBrain);
  assert.equal(map.get("cid-flag")?.internal, true);
  assert.equal(map.get("cid-parent")?.parentConversationId, "parent-uuid");
  assert.equal(map.get("cid-normal")?.internal, false);

  const flagCid = "cid-flag";
  const logs = path.join(altBrain, flagCid, ".system_generated", "logs");
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(
    path.join(logs, "transcript.jsonl"),
    JSON.stringify({
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      created_at: "2026-12-27T02:00:00Z",
      content: "Even with user step, DB internal flag wins",
    }) + "\n",
  );
  const discovered = discoverLocalAgySessions({ brainDir: altBrain, paseoDir });
  assert.equal(discovered.some((s) => s.conversationId === flagCid), false);
});

test("R4 Item #3: truncated SYSTEM_MESSAGE and USER_INPUT transcripts recover real message text", () => {
  const truncatedSystem =
    "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-27T03:06:33Z sender=coord priority=MESSAGE_PRIORITY_HIGH content=Fix sidebar dual view layout right now";
  assert.equal(
    extractAgySystemMessageBody(truncatedSystem),
    "Fix sidebar dual view layout right now",
  );

  const truncatedUser = "<CONTEXT_SUMMARY>truncated preamble without closing tag";
  assert.equal(recoverAgyUserText(truncatedUser), "truncated preamble without closing tag");

  const truncatedCid = "44444444-aaaa-4444-8444-444444444444";
  writeConv(truncatedCid, [
    {
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      created_at: "2026-12-27T03:00:00Z",
      content: truncatedSystem,
    },
    {
      step_index: 1,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      created_at: "2026-12-27T03:00:10Z",
      content: truncatedUser,
    },
    {
      step_index: 2,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-27T03:00:20Z",
      content: "Recovered response.",
    },
  ]);

  const read = readLocalAgySessionTranscript(`agy:${truncatedCid}`, { brainDir, paseoDir });
  const sysText = read.turns[0]?.items[0]?.text ?? "";
  assert.equal(sysText, "Fix sidebar dual view layout right now");
  const userText = read.turns[1]?.items.find((i) => i.type === "userMessage")?.text ?? "";
  assert.equal(userText, "truncated preamble without closing tag");
});

test("R4 Item #3: remoteAgySessions discovery script includes SYSTEM subagent peek and routes/sessions/state.ts has hostSupportsAgy fallback", async () => {
  clearRemoteAgyDiscoveryCache();
  let script = "";
  await discoverRemoteAgySessions(
    { name: "zgca", kind: "ssh", sshTarget: "user@zgca.test" },
    {
      runRemoteAsync: async (_cfg, cmd) => {
        script = cmd[2] ?? "";
        return { ok: true, code: 0, timedOut: false, stderr: "", stdout: '{"sessions":[]}' };
      },
    },
  );
  assert.match(script, /is_internal_transcript/);
  assert.match(script, /PRAGMA table_info\(conversation_summaries\)/);
  assert.match(script, /subagent_reminder/);
  assert.match(script, /You are running as a subagent/);

  const stateRouteSrc = fs.readFileSync(
    path.resolve("server/src/routes/sessions/state.ts"),
    "utf8",
  );
  const agyBranch = stateRouteSrc.slice(
    stateRouteSrc.indexOf('if (sessionId.startsWith("agy:"))'),
    stateRouteSrc.indexOf('if (sessionId.startsWith("claude:"))'),
  );
  assert.match(agyBranch, /hostSupportsAgy\(context\.host\)/);
  assert.match(agyBranch, /openAgyConversation/);
  assert.match(agyBranch, /res\.status\(404\)/);
});

test.after(() => {
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* ignore transient Windows handle release */
  }
});
