import assert from "node:assert/strict";
import test from "node:test";
import {
  applyLocalAgyTranscriptLine,
  buildLocalAgyReadResult,
  createLocalAgyTranscriptState,
} from "../src/sessions/localAgyTranscript.js";

test("Issue #647: localAgyTranscript computes per-turn/step tokens, cache rate, output-phase duration and TPS without cumulative leakage", () => {
  const state = createLocalAgyTranscriptState("conv-647-metrics");

  const lines = [
    // Turn 1: single planner response 4s after user input (400 out tok / 4s = 100 tok/s)
    JSON.stringify({
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      created_at: "2026-12-29T10:00:00.000Z",
      content: "<USER_REQUEST>First question</USER_REQUEST>",
    }),
    JSON.stringify({
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-29T10:00:04.000Z",
      model: "gemini-3-pro",
      input_tokens: 1_000,
      cache_read_tokens: 9_000,
      output_tokens: 400,
      content: "First answer.",
    }),
    // Turn 2: planner step 3 (5s) calls tool, tool returns after 30s wait (step 4),
    // final planner step 5 takes 8s to output 320 tokens -> output-phase TPS = 320 / 8 = 40.0 tok/s
    JSON.stringify({
      step_index: 2,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      created_at: "2026-12-29T10:01:00.000Z",
      content: "<USER_REQUEST>Second question</USER_REQUEST>",
    }),
    JSON.stringify({
      step_index: 3,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-29T10:01:05.000Z",
      model: "gemini-3-pro",
      input_tokens: 2_000,
      cache_read_tokens: 8_000,
      output_tokens: 150,
      tool_calls: [{ name: "run_command", args: { CommandLine: "echo ok" } }],
    }),
    JSON.stringify({
      step_index: 4,
      source: "MODEL",
      type: "GENERIC",
      created_at: "2026-12-29T10:01:35.000Z",
      content: "Command exited with code 0.\nok",
    }),
    JSON.stringify({
      step_index: 5,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-29T10:01:43.000Z",
      model: "gemini-3-pro",
      input_tokens: 500,
      cache_read_tokens: 4_500,
      output_tokens: 320,
      content: "Second answer.",
    }),
  ];

  for (const line of lines) applyLocalAgyTranscriptLine(state, line);
  const result = buildLocalAgyReadResult(state, { mtimeMs: 1_700_000_000_000, size: 1024 });

  assert.equal(result.turns.length, 2);

  const turn1 = result.turns[0]!;
  assert.equal(turn1.inputTokens, 10_000);
  assert.equal(turn1.cachedInputTokens, 9_000);
  assert.equal(turn1.cacheHitRate, 90);
  assert.equal(turn1.outputTokens, 400);
  assert.equal(turn1.outputDurationMs, 4_000);
  assert.equal(turn1.durationMs, 4_000);
  assert.equal(turn1.tokensPerSecond, 100);

  const turn2 = result.turns[1]!;
  // Must reflect step 5 only (NOT session totals 25,000 / 21,500 / 870)
  assert.equal(turn2.inputTokens, 5_000);
  assert.equal(turn2.cachedInputTokens, 4_500);
  assert.equal(turn2.cacheHitRate, 90);
  assert.equal(turn2.outputTokens, 320);
  assert.equal(turn2.durationMs, 43_000);
  // Output phase duration excludes the 30s tool execution wait!
  assert.equal(turn2.outputDurationMs, 8_000);
  assert.equal(turn2.tokensPerSecond, 40);

  // Session-level cumulative usage stays accurate separately.
  assert.equal(result.usage?.inputTokens, 3_500);
  assert.equal(result.usage?.cachedInputTokens, 21_500);
  assert.equal(result.usage?.outputTokens, 870);
});

test("Issue #647: honors explicit output_duration_ms when provided on PLANNER_RESPONSE", () => {
  const state = createLocalAgyTranscriptState("conv-647-explicit");
  applyLocalAgyTranscriptLine(
    state,
    JSON.stringify({
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      created_at: "2026-12-29T10:00:00.000Z",
      content: "<USER_REQUEST>Run test</USER_REQUEST>",
    }),
  );
  applyLocalAgyTranscriptLine(
    state,
    JSON.stringify({
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-29T10:00:10.000Z",
      input_tokens: 200,
      cache_read_tokens: 1_800,
      output_tokens: 250,
      output_duration_ms: 2_500,
      content: "Done.",
    }),
  );
  const result = buildLocalAgyReadResult(state, { mtimeMs: 1_700_000_000_000, size: 512 });
  const turn = result.turns[0]!;
  assert.equal(turn.outputDurationMs, 2_500);
  assert.equal(turn.tokensPerSecond, 100);
  assert.equal(turn.cacheHitRate, 90);
});
