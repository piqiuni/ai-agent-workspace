import assert from "node:assert/strict";
import test from "node:test";
import { NativeProtocolModelAdapter } from "../src/modelGateway/providers/nativeProtocolAdapter.js";
import {
  jsonResponse,
  nativeLease,
  resolverFor,
  sse,
  sseResponse,
} from "./model-gateway-native-test-helpers.js";

test("Anthropic Messages maps requests, SSE events, tools and usage without leaking its key", async () => {
  const { lease, releases } = nativeLease(
    "anthropic-messages",
    "https://api.anthropic.com/v1",
    "anthropic-secret-key",
  );
  let capturedUrl = "";
  let capturedHeaders: Headers | null = null;
  let capturedBody: Record<string, unknown> | null = null;
  let capturedLease: unknown = null;
  const adapter = new NativeProtocolModelAdapter({
    resolver: resolverFor(lease),
    transport: async ({ url: input, init, lease: leased }) => {
      capturedUrl = String(input);
      capturedHeaders = new Headers(init?.headers);
      capturedBody = JSON.parse(String(init?.body));
      capturedLease = leased;
      return sseResponse([
        sse("message_start", {
          type: "message_start",
          message: {
            id: "msg_01",
            usage: { input_tokens: 10, cache_read_input_tokens: 2, output_tokens: 0 },
          },
        }),
        sse("content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        }),
        sse("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Hello" },
        }),
        sse("content_block_start", {
          type: "content_block_start",
          index: 1,
          content_block: { type: "tool_use", id: "toolu_01", name: "read_file", input: {} },
        }),
        sse("content_block_delta", {
          type: "content_block_delta",
          index: 1,
          delta: { type: "input_json_delta", partial_json: "{\"path\":" },
        }),
        sse("content_block_delta", {
          type: "content_block_delta",
          index: 1,
          delta: { type: "input_json_delta", partial_json: "\"README.md\"}" },
        }),
        sse("message_delta", {
          type: "message_delta",
          delta: { stop_reason: "tool_use" },
          usage: { output_tokens: 4 },
        }),
        sse("message_stop", { type: "message_stop" }),
      ]);
    },
  });

  const events = [];
  for await (const event of adapter.streamChat({
    userId: "owner",
    endpointId: "me:v1:test-endpoint",
    modelId: "claude-test",
    messages: [
      { role: "system", content: "Be precise" },
      {
        role: "user",
        content: [
          { type: "text", text: "Inspect" },
          { type: "image", imageUrl: "data:image/png;base64,AAEC" },
        ],
      },
      {
        role: "assistant",
        content: null,
        toolCalls: [
          {
            id: "call-1",
            type: "function",
            function: { name: "read_file", arguments: "{\"path\":\"a.txt\"}" },
          },
        ],
      },
      { role: "tool", toolCallId: "call-1", content: "contents" },
    ],
    tools: [
      {
        type: "function",
        function: {
          name: "read_file",
          description: "Read a file",
          parameters: { type: "object", properties: { path: { type: "string" } } },
        },
      },
    ],
    toolChoice: { type: "function", function: { name: "read_file" } },
    temperature: 0.2,
    maxOutputTokens: 256,
  })) {
    events.push(event);
  }

  assert.equal(capturedUrl, "https://api.anthropic.com/v1/messages");
  assert.equal(capturedLease, lease);
  assert.equal(capturedHeaders?.get("x-api-key"), "anthropic-secret-key");
  assert.equal(capturedHeaders?.get("authorization"), null);
  assert.equal(capturedHeaders?.get("anthropic-version"), "2023-06-01");
  assert.equal(capturedBody?.model, "claude-test");
  assert.equal(capturedBody?.stream, true);
  assert.equal(capturedBody?.max_tokens, 256);
  assert.equal(capturedBody?.system, "Be precise");
  assert.deepEqual(capturedBody?.tool_choice, { type: "tool", name: "read_file" });
  const bodyMessages = capturedBody?.messages as Array<{ role: string; content: unknown[] }>;
  assert.deepEqual(bodyMessages.map((entry) => entry.role), ["user", "assistant", "user"]);
  assert.deepEqual(bodyMessages[0]?.content[1], {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: "AAEC" },
  });
  assert.deepEqual(bodyMessages[2]?.content[0], {
    type: "tool_result",
    tool_use_id: "call-1",
    content: "contents",
  });

  assert.deepEqual(events[0], { type: "response_started", upstreamRequestId: "msg_01" });
  assert.deepEqual(events[1], {
    type: "usage",
    usage: {
      inputTokens: 10,
      cachedInputTokens: 2,
      outputTokens: 0,
      reasoningTokens: null,
      totalTokens: 10,
    },
  });
  assert.deepEqual(events[2], { type: "text_delta", text: "Hello" });
  assert.deepEqual(events[3], {
    type: "tool_call_delta",
    callId: "toolu_01",
    name: "read_file",
    argumentsDelta: "",
  });
  assert.deepEqual(events.at(-1), {
    type: "finish",
    reason: "tool_calls",
    usage: {
      inputTokens: 10,
      cachedInputTokens: 2,
      outputTokens: 4,
      reasoningTokens: null,
      totalTokens: 14,
    },
  });
  assert.equal(releases(), 1);
  assert.equal(lease.credential?.every((byte) => byte === 0), true);
});

test("native adapter maps pre-abort, rate limits and manual model fallback fail closed", async () => {
  const { lease } = nativeLease(
    "anthropic-messages",
    "https://api.anthropic.com/v1",
    "secret",
  );
  let calls = 0;
  const adapter = new NativeProtocolModelAdapter({
    resolver: resolverFor(lease),
    transport: async () => {
      calls += 1;
      return jsonResponse({ error: "ignored" }, 429);
    },
  });
  const controller = new AbortController();
  controller.abort();
  const aborted = [];
  for await (const event of adapter.streamChat({
    userId: "owner",
    endpointId: "me:v1:test-endpoint",
    modelId: "claude-test",
    messages: [{ role: "user", content: "hi" }],
    signal: controller.signal,
  })) {
    aborted.push(event);
  }
  assert.equal(calls, 0);
  assert.deepEqual(aborted, [
    { type: "error", code: "canceled", phase: "connect", retryable: false },
  ]);

  const rateLimitedAdapter = new NativeProtocolModelAdapter({
    resolver: resolverFor(
      nativeLease("anthropic-messages", "https://api.anthropic.com/v1", "secret").lease,
    ),
    transport: async () => jsonResponse({ error: "ignored" }, 429),
  });
  const rateLimited = [];
  for await (const event of rateLimitedAdapter.streamChat({
    userId: "owner",
    endpointId: "me:v1:test-endpoint",
    modelId: "claude-test",
    messages: [{ role: "user", content: "hi" }],
  })) {
    rateLimited.push(event);
  }
  assert.deepEqual(rateLimited, [
    {
      type: "error",
      code: "upstream_rate_limited",
      phase: "connect",
      retryable: false,
    },
  ]);

  const discovery = new NativeProtocolModelAdapter({
    resolver: resolverFor(
      nativeLease("anthropic-messages", "https://api.anthropic.com/v1", "secret").lease,
    ),
    transport: async () =>
      jsonResponse({
        data: [
          { id: "claude-a", type: "model" },
          { id: "claude-a", type: "model" },
        ],
      }),
  });
  const discovered = await discovery.listModels({
    userId: "owner",
    endpointId: "me:v1:test-endpoint",
    manualModels: [{ modelId: "manual-a" }],
  });
  assert.equal(discovered.source, "discovered");
  assert.deepEqual(discovered.models.map((model) => model.modelId), ["claude-a"]);
  assert.equal(discovered.models[0]?.capabilities.streaming, "supported");
  assert.equal(discovered.models[0]?.capabilities.toolCalling, "unknown");
  assert.equal(discovered.models[0]?.capabilities.imageInput, "unknown");

  const fallbackAdapter = new NativeProtocolModelAdapter({
    resolver: resolverFor(
      nativeLease("anthropic-messages", "https://api.anthropic.com/v1", "secret").lease,
    ),
    transport: async () => jsonResponse({ error: "missing" }, 404),
  });
  const fallback = await fallbackAdapter.listModels({
    userId: "owner",
    endpointId: "me:v1:test-endpoint",
    manualModels: [{ modelId: "manual-a" }],
  });
  assert.equal(fallback.source, "manual_fallback");
  assert.equal(fallback.warningCode, "models_endpoint_unavailable");
  assert.equal(fallback.models[0]?.modelId, "manual-a");
});
