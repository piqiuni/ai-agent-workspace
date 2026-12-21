import assert from "node:assert/strict";
import test from "node:test";
import {
  OpenAICompatibleChunkDecoder,
  assertBoundedJsonDepth,
  normalizeOpenAIUsage,
  parseOpenAICompatibleJsonObject,
} from "../src/modelGateway/providers/openaiCompatibleProtocol.js";
import { OpenAICompatibleSseParser } from "../src/modelGateway/providers/openaiCompatibleSse.js";
import {
  OpenAICompatibleStreamError,
  type OpenAICompatibleLimits,
} from "../src/modelGateway/providers/openaiCompatibleTypes.js";
import { normalizeAdapterLimits } from "../src/modelGateway/providers/openaiCompatibleValidation.js";

function limits(overrides: Partial<OpenAICompatibleLimits> = {}): OpenAICompatibleLimits {
  return normalizeAdapterLimits({
    maxSseBytes: 4_096,
    maxSseEvents: 16,
    maxSseLineChars: 1_024,
    maxSseEventChars: 2_048,
    maxJsonDepth: 8,
    ...overrides,
  });
}

function streamCode(operation: () => unknown): string {
  try {
    operation();
  } catch (error) {
    assert.ok(error instanceof OpenAICompatibleStreamError);
    return error.code;
  }
  assert.fail("expected an OpenAICompatibleStreamError");
}

const encoder = new TextEncoder();

test("SSE parser handles arbitrary chunk boundaries, CRLF, comments and multiline data", () => {
  const parser = new OpenAICompatibleSseParser(limits());
  const events = [
    ": keepalive\r\n\r\n",
    "event: message\r\ndata: {\"a\":\r\n",
    "data: 1}\r\n\r\n",
    "data: [DONE]\n\n",
  ].join("");
  const output = [];
  for (let offset = 0; offset < events.length; offset += 7) {
    output.push(...parser.feed(encoder.encode(events.slice(offset, offset + 7))));
  }
  output.push(...parser.finish());
  assert.deepEqual(output, [
    { event: "message", data: "{\"a\":\n1}" },
    { event: null, data: "[DONE]" },
  ]);
});

test("SSE parser fails closed on byte, event, line and UTF-8 limits", () => {
  assert.equal(
    streamCode(() => {
      const parser = new OpenAICompatibleSseParser(limits({ maxSseBytes: 5 }));
      parser.feed(encoder.encode("data: 123\r\n"));
    }),
    "response_too_large",
  );
  assert.equal(
    streamCode(() => {
      const parser = new OpenAICompatibleSseParser(limits({ maxSseEvents: 1 }));
      parser.feed(encoder.encode("data: 1\n\ndata: 2\n\n"));
    }),
    "event_limit_exceeded",
  );
  assert.equal(
    streamCode(() => {
      const parser = new OpenAICompatibleSseParser(limits({ maxSseLineChars: 8 }));
      parser.feed(encoder.encode("data: too-long\n"));
    }),
    "stream_line_too_long",
  );
  assert.equal(
    streamCode(() => {
      const parser = new OpenAICompatibleSseParser(limits());
      parser.feed(Uint8Array.from([0xc3, 0x28]));
    }),
    "stream_utf8_invalid",
  );
});

test("JSON depth scanning happens before JSON.parse and enforces a hard bound", () => {
  assert.doesNotThrow(() => assertBoundedJsonDepth('{"a":[1,{"b":2}]}', 4));
  assert.equal(
    streamCode(() => assertBoundedJsonDepth('{"a":{"b":{"c":1}}}', 2)),
    "json_too_deep",
  );
  assert.deepEqual(parseOpenAICompatibleJsonObject('{"nested":{"ok":true}}', 4), {
    nested: { ok: true },
  });
  assert.equal(
    streamCode(() => parseOpenAICompatibleJsonObject("not-json", 4)),
    "json_invalid",
  );
  assert.equal(
    streamCode(() => parseOpenAICompatibleJsonObject("[]", 4)),
    "stream_chunk_invalid",
  );
});

test("usage normalization preserves missing fields as null instead of zero", () => {
  assert.deepEqual(
    normalizeOpenAIUsage({
      prompt_tokens: 12,
      completion_tokens: 4,
      total_tokens: 16,
      prompt_tokens_details: { cached_tokens: 3 },
      completion_tokens_details: { reasoning_tokens: 1 },
    }),
    {
      inputTokens: 12,
      cachedInputTokens: 3,
      outputTokens: 4,
      reasoningTokens: 1,
      totalTokens: 16,
    },
  );
  assert.deepEqual(normalizeOpenAIUsage({}), {
    inputTokens: null,
    cachedInputTokens: null,
    outputTokens: null,
    reasoningTokens: null,
    totalTokens: null,
  });
  assert.equal(
    streamCode(() => normalizeOpenAIUsage({ prompt_tokens: -1 })),
    "stream_chunk_invalid",
  );
});

test("chunk decoder emits canonical text, reasoning, tool and usage deltas", () => {
  const decoder = new OpenAICompatibleChunkDecoder();
  assert.deepEqual(
    decoder.consume({
      id: "resp-1",
      choices: [
        {
          index: 0,
          delta: {
            reasoning_content: "think ",
            content: "Hel",
            tool_calls: [
              {
                index: 0,
                id: "call-1",
                function: { name: "read_file", arguments: "{\"path\":" },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    }),
    [
      { type: "response_started", upstreamRequestId: "resp-1" },
      { type: "text_delta", text: "Hel" },
      { type: "reasoning_delta", text: "think " },
      {
        type: "tool_call_delta",
        callId: "call-1",
        name: "read_file",
        argumentsDelta: "{\"path\":",
      },
    ],
  );
  assert.deepEqual(
    decoder.consume({
      choices: [
        {
          index: 0,
          delta: {
            content: "lo",
            tool_calls: [{ index: 0, function: { arguments: "\"a.txt\"}" } }],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    }),
    [
      { type: "text_delta", text: "lo" },
      {
        type: "tool_call_delta",
        callId: "call-1",
        argumentsDelta: "\"a.txt\"}",
      },
      {
        type: "usage",
        usage: {
          inputTokens: 5,
          cachedInputTokens: null,
          outputTokens: 2,
          reasoningTokens: null,
          totalTokens: 7,
        },
      },
    ],
  );
  assert.deepEqual(decoder.finalize(), [
    {
      type: "finish",
      reason: "tool_calls",
      usage: {
        inputTokens: 5,
        cachedInputTokens: null,
        outputTokens: 2,
        reasoningTokens: null,
        totalTokens: 7,
      },
    },
  ]);
});

test("chunk decoder fails closed for multiple choices, unknown tool IDs and incomplete streams", () => {
  assert.equal(
    streamCode(() => new OpenAICompatibleChunkDecoder().consume({ choices: [{}, {}] })),
    "stream_choice_count_invalid",
  );
  assert.equal(
    streamCode(() =>
      new OpenAICompatibleChunkDecoder().consume({
        choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "{}" } }] } }],
      }),
    ),
    "stream_tool_call_invalid",
  );
  const afterFinish = new OpenAICompatibleChunkDecoder();
  afterFinish.consume({
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
  });
  assert.equal(
    streamCode(() =>
      afterFinish.consume({
        choices: [{ index: 0, delta: { content: "late" } }],
      }),
    ),
    "stream_chunk_invalid",
  );
  assert.deepEqual(new OpenAICompatibleChunkDecoder().consume({ opaque: true }), []);
  assert.deepEqual(new OpenAICompatibleChunkDecoder().finalize(), [
    {
      type: "error",
      code: "upstream_stream_incomplete",
      phase: "stream",
      retryable: false,
    },
  ]);
});
