import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { prepareServerDist } from "./dist-fixture.ts";

const distDir = prepareServerDist();
const distModule = (name: string) => pathToFileURL(path.join(distDir, name)).href;

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "session-usage-"));

interface FixtureSummary {
  id: string;
  title: string;
  cwd: string | null;
  nativeProjectId: string | null;
  projectId: string | null;
  source: string | null;
  updatedAt: number | null;
  createdAt: number | null;
  status: string;
  model: string | null;
  reasoningEffort: string | null;
  preview: string | null;
  liveOwner: unknown;
  ownership: string;
  rolloutPath: string | null;
}

function line(
  type: "event_msg" | "response_item",
  timestamp: string,
  ordinal: number,
  payload: Record<string, unknown>,
): string {
  return JSON.stringify({ timestamp, type, ordinal, payload });
}

function tokenCount(
  timestamp: string,
  info: Record<string, unknown>,
  ordinal = 9,
): string {
  return line("event_msg", timestamp, ordinal, { type: "token_count", info });
}

function started(turnId: string, timestamp = "2026-11-25T00:00:00.000Z"): string {
  return line("event_msg", timestamp, 1, { type: "task_started", turn_id: turnId });
}

function toolCall(
  type: "function_call" | "custom_tool_call",
  turnId: string,
  id: string,
  timestamp = "2026-11-25T00:00:01.000Z",
): string {
  return line(
    "response_item",
    timestamp,
    2,
    type === "function_call"
      ? { type, turn_id: turnId, id, name: "exec_command", arguments: '{"cmd":"pwd"}' }
      : { type, turn_id: turnId, id, name: "apply_patch", input: "*** Begin Patch" },
  );
}

function summary(id: string, file: string): FixtureSummary {
  return {
    id,
    title: "Usage fixture",
    cwd: "/repo",
    nativeProjectId: null,
    projectId: null,
    source: null,
    updatedAt: Date.now(),
    createdAt: Date.now() - 60_000,
    status: "idle",
    model: "fixture",
    reasoningEffort: null,
    preview: null,
    liveOwner: null,
    ownership: "unknown",
    rolloutPath: file,
  };
}

function connection(hostId: string): unknown {
  return {
    host: {
      id: hostId,
      config: { name: "fixture", kind: "local", codexHome: tempDir },
    },
    async request(): Promise<never> {
      throw new Error("fixture has no app-server");
    },
  };
}

function writeFixture(name: string, lines: string[]): string {
  const file = path.join(tempDir, `${name}.jsonl`);
  fs.writeFileSync(file, lines.map((entry) => `${entry}\n`).join(""));
  return file;
}

test("the newest rollout token_count projects a bounded usage snapshot", async () => {
  const { readSession } = await import(distModule("sessions.js"));
  const { clearRolloutCache } = await import(distModule("rolloutCache.js"));
  clearRolloutCache();
  const file = writeFixture("latest", [
    started("turn-1"),
    toolCall("function_call", "turn-1", "call-1"),
    line("response_item", "2026-11-25T00:00:01.500Z", 2, {
      type: "function_call_output",
      turn_id: "turn-1",
      call_id: "call-1",
      output: "ok",
    }),
    tokenCount(
      "2026-11-25T00:00:02.000Z",
      {
        total_token_usage: { total_tokens: 45_721 },
        last_token_usage: { input_tokens: 45_173 },
        model_context_window: 1_048_576,
      },
    ),
    toolCall("custom_tool_call", "turn-1", "call-2", "2026-11-25T00:00:03.000Z"),
    tokenCount(
      "2026-11-25T00:00:04.000Z",
      {
        total_token_usage: { total_tokens: 104_123 },
        last_token_usage: { input_tokens: 102_986 },
        model_context_window: 1_048_576,
      },
      11,
    ),
  ]);
  const result = await readSession(
    connection("host-latest") as never,
    "host-latest",
    "thread-latest",
    {
      turns: 20,
      fresh: true,
      session: summary("thread-latest", file) as never,
    },
  );

  assert.deepEqual(result.usage, {
    used: 102_986,
    peakUsed: 102_986,
    size: 1_048_576,
    totalTokens: 104_123,
    steps: 2,
    sampledAt: Date.parse("2026-11-25T00:00:04.000Z"),
  });
  assert.deepEqual(Object.keys(result.usage ?? {}).sort(), [
    "peakUsed",
    "sampledAt",
    "size",
    "steps",
    "totalTokens",
    "used",
  ]);
  assert.equal(
    result.turns.some((turn) => turn.items.some((item) => item.text?.includes("token_count"))),
    false,
    "usage records must not become transcript text",
  );
});

test("an appended token_count refreshes usage without a full reparse", async () => {
  const { readSession } = await import(distModule("sessions.js"));
  const { clearRolloutCache, rolloutCacheStats } = await import(
    distModule("rolloutCache.js")
  );
  clearRolloutCache();
  const file = writeFixture("append", [
    started("turn-1"),
    tokenCount("2026-11-25T00:00:02.000Z", {
      last_token_usage: { input_tokens: 10 },
      total_token_usage: { total_tokens: 20 },
      model_context_window: 8_192,
    }),
  ]);
  const options = {
    turns: 20,
    fresh: true,
    session: summary("thread-append", file) as never,
  };
  await readSession(connection("host-append") as never, "host-append", "thread-append", options);
  const before = rolloutCacheStats();
  fs.appendFileSync(
    file,
    `${tokenCount(
      "2026-11-25T00:00:05.000Z",
      {
        last_token_usage: { input_tokens: 20 },
        total_token_usage: { total_tokens: 40 },
        model_context_window: 8_192,
      },
      12,
    )}\n`,
  );
  const result = await readSession(
    connection("host-append") as never,
    "host-append",
    "thread-append",
    options,
  );
  const after = rolloutCacheStats();

  assert.equal(after.appendParses - before.appendParses, 1);
  assert.equal(after.fullParses - before.fullParses, 0);
  assert.equal(result.usage?.used, 20);
  assert.equal(result.usage?.totalTokens, 40);
  assert.equal(result.usage?.sampledAt, Date.parse("2026-11-25T00:00:05.000Z"));
});

test("missing and malformed token_count fields stay null", async () => {
  const { readSession } = await import(distModule("sessions.js"));
  const { clearRolloutCache } = await import(distModule("rolloutCache.js"));
  clearRolloutCache();
  const file = writeFixture("malformed", [
    started("turn-1"),
    tokenCount("2026-11-25T00:00:02.000Z", {
      last_token_usage: { input_tokens: 7 },
      total_token_usage: { total_tokens: 9 },
    }),
  ]);
  const options = {
    turns: 20,
    fresh: true,
    session: summary("thread-malformed", file) as never,
  };
  const missing = await readSession(
    connection("host-malformed") as never,
    "host-malformed",
    "thread-malformed",
    options,
  );
  assert.deepEqual(missing.usage, {
    used: 7,
    peakUsed: 7,
    size: null,
    totalTokens: 9,
    steps: 0,
    sampledAt: Date.parse("2026-11-25T00:00:02.000Z"),
  });

  fs.appendFileSync(
    file,
    `${tokenCount("2026-11-25T00:00:03.000Z", {
      last_token_usage: { input_tokens: "not-a-number" },
      total_token_usage: { total_tokens: -1 },
      model_context_window: 0,
    }, 10)}\n`,
  );
  const result = await readSession(
    connection("host-malformed") as never,
    "host-malformed",
    "thread-malformed",
    options,
  );

  assert.deepEqual(result.usage, {
    used: null,
    peakUsed: 7,
    size: null,
    totalTokens: null,
    steps: 0,
    sampledAt: Date.parse("2026-11-25T00:00:03.000Z"),
  });
});

test("a token_count without info is ignored instead of fabricated", async () => {
  const { readSession } = await import(distModule("sessions.js"));
  const { clearRolloutCache } = await import(distModule("rolloutCache.js"));
  clearRolloutCache();
  const file = writeFixture("no-info", [
    started("turn-1"),
    line("event_msg", "2026-11-25T00:00:02.000Z", 9, { type: "token_count" }),
  ]);
  const result = await readSession(
    connection("host-no-info") as never,
    "host-no-info",
    "thread-no-info",
    {
      turns: 20,
      fresh: true,
      session: summary("thread-no-info", file) as never,
    },
  );

  assert.equal(result.usage, null);
});
