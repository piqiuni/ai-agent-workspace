import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { prepareServerDist } from "./dist-fixture.ts";

const distDir = prepareServerDist();
const distModule = (name: string) => pathToFileURL(path.join(distDir, name)).href;

function fixtureHome(): string {
  const home = path.join(os.tmpdir(), `claude-transcript-${crypto.randomUUID()}`);
  fs.mkdirSync(path.join(home, "projects", "fixture-project"), { recursive: true });
  return home;
}

test("Claude transcript parser keeps plain text and strips raw records", async () => {
  const { parseClaudeTranscript } = await import(distModule("claude.js"));
  const text = [
    JSON.stringify({
      type: "user",
      uuid: "user-1",
      timestamp: "2026-11-27T10:00:00.000Z",
      message: { role: "user", content: [{ type: "text", text: "first prompt" }] },
    }),
    JSON.stringify({
      type: "assistant",
      uuid: "assistant-1",
      timestamp: "2026-11-27T10:01:00.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "private reasoning" },
          { type: "text", text: "first answer" },
          { type: "tool_use", id: "tool-1", name: "shell", input: { command: "secret" } },
        ],
      },
    }),
    JSON.stringify({
      type: "user",
      uuid: "tool-result-1",
      timestamp: "2026-11-27T10:02:00.000Z",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tool-1", content: "secret output" }],
      },
    }),
    "{malformed",
    "",
  ].join("\n");

  const result = parseClaudeTranscript(text, "session-1", 0, 20);
  assert.equal(result.turns.length, 1);
  assert.equal(result.turns[0]?.id, "user-1");
  assert.equal(result.turns[0]?.status, "completed");
  assert.deepEqual(
    result.turns[0]?.items.map((item) => [item.type, item.text]),
    [
      ["userMessage", "first prompt"],
      ["agentMessage", "first answer"],
    ],
  );
  for (const item of result.turns[0]?.items ?? []) {
    assert.equal(item.raw, null);
    assert.deepEqual(item.media, []);
  }
});

test("Claude transcript reader is bounded and validates discovered native IDs", async () => {
  const { readClaudeTranscript, ClaudeTranscriptError } = await import(
    distModule("claude.js")
  );
  const { HostDisabledError } = await import(distModule("hostDisabled.js"));
  const home = fixtureHome();
  const project = path.join(home, "projects", "fixture-project");
  const session = path.join(project, "session-1.jsonl");
  fs.writeFileSync(
    session,
    [
      JSON.stringify({
        type: "user",
        uuid: "user-1",
        timestamp: "2026-11-27T10:00:00.000Z",
        cwd: "C:\\fixture\\claude",
        slug: "Fixture Claude",
        message: { role: "user", content: [{ type: "text", text: "fixture prompt" }] },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "assistant-1",
        timestamp: "2026-11-27T10:01:00.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "x".repeat(9000) }],
        },
      }),
    ].join("\n"),
  );

  const config = { name: "claude fixture", kind: "local", claudeHome: home };
  const result = await readClaudeTranscript(config, "session-1", { turns: 20 });
  assert.equal(result.session.id, "claude:session-1");
  assert.equal(result.session.title, "Fixture Claude");
  assert.equal(result.nextCursor, null);
  assert.equal(result.warning, null);
  assert.equal(result.turns.length, 1);
  assert.equal(result.turns[0]?.items.length, 2);
  const answer = result.turns[0]?.items[1]?.text ?? "";
  assert.ok(answer.endsWith("[truncated]"));
  assert.ok(answer.length <= 8020);

  await assert.rejects(
    readClaudeTranscript(config, "missing-session"),
    (error: unknown) =>
      error instanceof ClaudeTranscriptError &&
      error.status === 404 &&
      error.code === "not_found",
  );
  await assert.rejects(
    readClaudeTranscript(config, "../session-1"),
    (error: unknown) =>
      error instanceof ClaudeTranscriptError &&
      error.status === 400 &&
      error.code === "validation_failed",
  );
  await assert.rejects(
    readClaudeTranscript({ name: "ws fixture", kind: "ws", wsUrl: "ws://127.0.0.1:1" }, "session-1"),
    (error: unknown) =>
      error instanceof ClaudeTranscriptError &&
      error.status === 409 &&
      error.code === "conflict",
  );
  await assert.rejects(
    readClaudeTranscript({ ...config, enabled: false }, "session-1"),
    HostDisabledError,
  );
});

test("Claude transcript reads only the bounded tail of a large session", async () => {
  const { readClaudeTranscript } = await import(distModule("claude.js"));
  const home = fixtureHome();
  const session = path.join(home, "projects", "fixture-project", "large-session.jsonl");
  const oldRecords = Array.from({ length: 20000 }, (_, index) =>
    JSON.stringify({
      type: "assistant",
      uuid: `old-${index}`,
      timestamp: "2026-11-26T10:00:00.000Z",
      message: { role: "assistant", content: [{ type: "text", text: "old record" }] },
    }),
  );
  const newest = [
    JSON.stringify({
      type: "user",
      uuid: "new-user",
      timestamp: "2026-11-27T10:00:00.000Z",
      message: { role: "user", content: [{ type: "text", text: "new prompt" }] },
    }),
    JSON.stringify({
      type: "assistant",
      uuid: "new-assistant",
      timestamp: "2026-11-27T10:01:00.000Z",
      message: { role: "assistant", content: [{ type: "text", text: "new answer" }] },
    }),
  ];
  fs.writeFileSync(session, `${[...oldRecords, ...newest].join("\n")}\n`);
  fs.truncateSync(session, 37 * 1024 * 1024);
  assert.ok(fs.statSync(session).size > 36 * 1024 * 1024);

  const result = await readClaudeTranscript(
    { name: "claude fixture", kind: "local", claudeHome: home },
    "large-session",
    { turns: 1 },
  );
  assert.equal(result.turns.length, 1);
  assert.equal(result.turns[0]?.items[0]?.text, "new prompt");
  assert.equal(result.turns[0]?.items[1]?.text, "new answer");
  assert.equal(result.warning, "transcript is bounded to the most recent 36 MiB");
});
