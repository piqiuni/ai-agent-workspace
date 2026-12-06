import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { prepareServerDist } from "./dist-fixture.ts";

const distDir = prepareServerDist();
const distModule = (name: string) => pathToFileURL(path.join(distDir, name)).href;

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "session-full-history-"));

function turnLines(turnNumber: number, baseEpochMs: number): string[] {
  const turnId = `turn-${turnNumber}`;
  const startIso = new Date(baseEpochMs).toISOString();
  const tokenIso = new Date(baseEpochMs + 4_000).toISOString();
  const endIso = new Date(baseEpochMs + 5_000).toISOString();
  return [
    JSON.stringify({
      timestamp: startIso,
      type: "event_msg",
      ordinal: turnNumber * 10 + 1,
      payload: { type: "task_started", turn_id: turnId },
    }),
    JSON.stringify({
      timestamp: startIso,
      type: "response_item",
      ordinal: turnNumber * 10 + 2,
      payload: {
        type: "message",
        turn_id: turnId,
        id: `user-${turnNumber}`,
        role: "user",
        content: [{ type: "input_text", text: `Prompt ${turnNumber}` }],
      },
    }),
    JSON.stringify({
      timestamp: tokenIso,
      type: "response_item",
      ordinal: turnNumber * 10 + 3,
      payload: {
        type: "message",
        turn_id: turnId,
        id: `assistant-${turnNumber}`,
        role: "assistant",
        content: [{ type: "output_text", text: `Answer ${turnNumber}` }],
      },
    }),
    JSON.stringify({
      timestamp: tokenIso,
      type: "event_msg",
      ordinal: turnNumber * 10 + 4,
      payload: {
        type: "token_count",
        turn_id: turnId,
        info: {
          model_context_window: 272_000,
          last_token_usage: { input_tokens: 1000 * turnNumber, output_tokens: 250 },
          total_token_usage: {
            input_tokens: 1000 * turnNumber,
            output_tokens: 250 * turnNumber,
            total_tokens: 1250 * turnNumber,
          },
        },
      },
    }),
    JSON.stringify({
      timestamp: endIso,
      type: "event_msg",
      ordinal: turnNumber * 10 + 5,
      payload: { type: "task_complete", turn_id: turnId },
    }),
  ];
}

function localConnection(hostId: string, codexHome: string): unknown {
  return {
    host: {
      id: hostId,
      config: { name: "local-fixture", kind: "local", codexHome },
    },
    async request(): Promise<never> {
      throw new Error("fixture has no app-server");
    },
  };
}

test("readSession returns full chronological history (> 4 turns), expands cached windows, and computes turn output/speed", async () => {
  const { readSession } = await import(distModule("sessions.js"));
  const { clearRolloutCache } = await import(distModule("rolloutCache.js"));
  clearRolloutCache();

  const threadId = "11111111-2222-3333-4444-555555555555";
  const sessionsDir = path.join(tempDir, "sessions", "2026", "12", "06");
  fs.mkdirSync(sessionsDir, { recursive: true });
  const rolloutFile = path.join(sessionsDir, `rollout-2026-12-06-${threadId}.jsonl`);

  const base = Date.parse("2026-12-06T00:00:00.000Z");
  const lines: string[] = [];
  for (let i = 1; i <= 25; i += 1) {
    lines.push(...turnLines(i, base + i * 10_000));
  }
  fs.writeFileSync(rolloutFile, `${lines.join("\n")}\n`);

  const host = localConnection("host-history", tempDir) as never;

  // 1. Even without rolloutPath supplied (thread/read fails), local fallback discovers the JSONL
  const partial = await readSession(host, "host-history", threadId, {
    turns: 10,
    fresh: true,
  });
  assert.equal(partial.turns.length, 10);
  assert.equal(partial.hasOlder, true);
  assert.equal(partial.turns[0]?.id, "turn-16");
  assert.equal(partial.turns.at(-1)?.id, "turn-25");

  // 2. Requesting full history after a smaller cached window reloads all 25 turns in order
  const full = await readSession(host, "host-history", threadId, {
    turns: 80,
    fresh: false,
  });
  assert.equal(full.turns.length, 25);
  assert.equal(full.hasOlder, undefined);
  assert.equal(full.turns[0]?.id, "turn-1");
  assert.equal(full.turns.at(-1)?.id, "turn-25");

  // 3. Per-turn output tokens, durationMs, and tokensPerSecond are computed
  const lastTurn = full.turns.at(-1);
  assert.equal(lastTurn?.outputTokens, 250);
  assert.equal(lastTurn?.durationMs, 5000);
  assert.equal(lastTurn?.tokensPerSecond, 50);
  assert.equal(full.usage?.lastOutputTokens, 250);
  assert.equal(full.usage?.lastDurationMs, 5000);
  assert.equal(full.usage?.tokensPerSecond, 50);
});

test("speedTracker getSessionSpeed returns live TPS for an active session", async () => {
  const { getSessionSpeed, recordSpeedEvent, resetSpeedTracker } = await import(
    distModule("usage/speedTracker.js")
  );
  resetSpeedTracker("u-speed");
  const t0 = 1_700_000_000_000;
  recordSpeedEvent({
    userId: "u-speed",
    hostId: "h1",
    hostName: "win",
    provider: "codex",
    sessionId: "s1",
    cumulativeOutputTokens: 100,
    active: true,
    timestamp: t0,
  });
  recordSpeedEvent({
    userId: "u-speed",
    hostId: "h1",
    hostName: "win",
    provider: "codex",
    sessionId: "s1",
    cumulativeOutputTokens: 700,
    active: true,
    timestamp: t0 + 2_000,
  });
  const live = getSessionSpeed("u-speed", "h1", "codex", "s1", t0 + 3_000);
  assert.ok(live);
  assert.equal(live.active, true);
  assert.equal(live.outputTokens60s, 600);
  assert.equal(live.currentTps, 60);
});
