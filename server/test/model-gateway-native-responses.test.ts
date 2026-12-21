import assert from "node:assert/strict";
import test from "node:test";
import { NativeProtocolModelAdapter } from "../src/modelGateway/providers/nativeProtocolAdapter.js";
import {
  nativeLease,
  resolverFor,
  sse,
  sseResponse,
} from "./model-gateway-native-test-helpers.js";

test("OpenAI Responses maps structured input, streamed text, tool deltas and usage", async () => {
  const { lease } = nativeLease(
    "openai-responses",
    "https://api.openai.com/v1",
    "responses-secret",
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
        sse("response.created", { type: "response.created", response: { id: "resp_01" } }),
        sse("response.reasoning_summary_text.delta", {
          type: "response.reasoning_summary_text.delta",
          delta: "checking",
        }),
        sse("response.output_text.delta", {
          type: "response.output_text.delta",
          delta: "Answer",
        }),
        sse("response.output_item.added", {
          type: "response.output_item.added",
          item: { type: "function_call", call_id: "call_01", name: "search" },
        }),
        sse("response.function_call_arguments.delta", {
          type: "response.function_call_arguments.delta",
          call_id: "call_01",
          delta: "{\"q\":\"x\"}",
        }),
        sse("response.completed", {
          type: "response.completed",
          response: {
            id: "resp_01",
            usage: {
              input_tokens: 12,
              output_tokens: 5,
              total_tokens: 17,
              input_tokens_details: { cached_tokens: 3 },
              output_tokens_details: { reasoning_tokens: 2 },
            },
          },
        }),
      ]);
    },
  });

  const events = [];
  for await (const event of adapter.streamChat({
    userId: "owner",
    endpointId: "me:v1:test-endpoint",
    modelId: "gpt-test",
    messages: [
      { role: "system", content: "Summarize" },
      { role: "user", content: [{ type: "text", text: "Find it" }] },
      {
        role: "assistant",
        toolCalls: [
          {
            id: "old-call",
            type: "function",
            function: { name: "search", arguments: "{}" },
          },
        ],
      },
      { role: "tool", toolCallId: "old-call", content: "result" },
    ],
    tools: [
      {
        type: "function",
        function: {
          name: "search",
          parameters: { type: "object", properties: { q: { type: "string" } } },
        },
      },
    ],
    toolChoice: "auto",
    maxOutputTokens: 300,
  })) {
    events.push(event);
  }

  assert.equal(capturedUrl, "https://api.openai.com/v1/responses");
  assert.equal(capturedLease, lease);
  assert.equal(capturedHeaders?.get("authorization"), "Bearer responses-secret");
  assert.equal(capturedBody?.stream, true);
  assert.equal(capturedBody?.max_output_tokens, 300);
  assert.deepEqual(capturedBody?.input, [
    { role: "system", content: "Summarize" },
    { role: "user", content: [{ type: "input_text", text: "Find it" }] },
    { type: "function_call", call_id: "old-call", name: "search", arguments: "{}" },
    { type: "function_call_output", call_id: "old-call", output: "result" },
  ]);
  assert.deepEqual(capturedBody?.tools, [
    {
      type: "function",
      name: "search",
      parameters: { type: "object", properties: { q: { type: "string" } } },
    },
  ]);
  assert.equal(capturedBody?.tool_choice, "auto");

  assert.deepEqual(events, [
    { type: "response_started", upstreamRequestId: "resp_01" },
    { type: "reasoning_delta", text: "checking" },
    { type: "text_delta", text: "Answer" },
    {
      type: "tool_call_delta",
      callId: "call_01",
      name: "search",
      argumentsDelta: "",
    },
    {
      type: "tool_call_delta",
      callId: "call_01",
      argumentsDelta: "{\"q\":\"x\"}",
    },
    {
      type: "finish",
      reason: "tool_calls",
      usage: {
        inputTokens: 12,
        cachedInputTokens: 3,
        outputTokens: 5,
        reasoningTokens: 2,
        totalTokens: 17,
      },
    },
  ]);
});

test("OpenAI Responses discovery never invents tool or vision capabilities", async () => {
  const adapter = new NativeProtocolModelAdapter({
    resolver: resolverFor(
      nativeLease("openai-responses", "https://api.openai.com/v1", "secret").lease,
    ),
    transport: async () =>
      new Response(JSON.stringify({ data: [{ id: "resp-model" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });
  const result = await adapter.listModels({
    userId: "owner",
    endpointId: "me:v1:test-endpoint",
    manualModels: [{ modelId: "manual" }],
  });
  assert.equal(result.source, "discovered");
  assert.deepEqual(result.models.map((model) => model.modelId), ["resp-model"]);
  assert.equal(result.models[0]?.capabilities.streaming, "supported");
  assert.equal(result.models[0]?.capabilities.toolCalling, "unknown");
  assert.equal(result.models[0]?.capabilities.imageInput, "unknown");
  assert.equal(result.models[0]?.capabilities.structuredOutput, "unknown");
});
