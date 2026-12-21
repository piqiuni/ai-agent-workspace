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
          output_index: 0,
          item: {
            id: "fc_01",
            type: "function_call",
            call_id: "call_01",
            name: "search",
            arguments: "",
          },
        }),
        sse("response.function_call_arguments.delta", {
          type: "response.function_call_arguments.delta",
          item_id: "fc_01",
          output_index: 0,
          delta: "{\"q\":\"x\"}",
        }),
        sse("response.function_call_arguments.done", {
          type: "response.function_call_arguments.done",
          item_id: "fc_01",
          output_index: 0,
          arguments: "{\"q\":\"x\"}",
        }),
        sse("response.output_item.done", {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            id: "fc_01",
            type: "function_call",
            call_id: "call_01",
            name: "search",
            arguments: "{\"q\":\"x\"}",
          },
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

test("OpenAI Responses final-only arguments emit once after item/call mapping", async () => {
  const adapter = new NativeProtocolModelAdapter({
    resolver: resolverFor(
      nativeLease("openai-responses", "https://api.openai.com/v1", "secret").lease,
    ),
    transport: async () =>
      sseResponse([
        sse("response.created", { type: "response.created", response: { id: "resp_final" } }),
        sse("response.output_item.added", {
          type: "response.output_item.added",
          output_index: 0,
          item: {
            id: "fc_final",
            type: "function_call",
            call_id: "call_final",
            name: "search",
            arguments: "",
          },
        }),
        sse("response.function_call_arguments.done", {
          type: "response.function_call_arguments.done",
          item_id: "fc_final",
          output_index: 0,
          arguments: "{\"q\":\"final\"}",
        }),
        sse("response.output_item.done", {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            id: "fc_final",
            type: "function_call",
            call_id: "call_final",
            name: "search",
            arguments: "{\"q\":\"final\"}",
          },
        }),
        sse("response.completed", {
          type: "response.completed",
          response: { id: "resp_final", usage: {} },
        }),
      ]),
  });

  const events = [];
  for await (const event of adapter.streamChat({
    userId: "owner",
    endpointId: "me:v1:test-endpoint",
    modelId: "gpt-test",
    messages: [{ role: "user", content: "search" }],
  })) {
    events.push(event);
  }

  assert.deepEqual(
    events.filter((event) => event.type === "tool_call_delta"),
    [
      {
        type: "tool_call_delta",
        callId: "call_final",
        name: "search",
        argumentsDelta: "",
      },
      {
        type: "tool_call_delta",
        callId: "call_final",
        argumentsDelta: "{\"q\":\"final\"}",
      },
    ],
  );
});

test("OpenAI Responses keeps interleaved function calls on their added call_id", async () => {
  const adapter = new NativeProtocolModelAdapter({
    resolver: resolverFor(
      nativeLease("openai-responses", "https://api.openai.com/v1", "secret").lease,
    ),
    transport: async () =>
      sseResponse([
        sse("response.created", { type: "response.created", response: { id: "resp_multi" } }),
        sse("response.output_item.added", {
          type: "response.output_item.added",
          output_index: 0,
          item: {
            id: "fc_a",
            type: "function_call",
            call_id: "call_a",
            name: "lookup",
          },
        }),
        sse("response.output_item.added", {
          type: "response.output_item.added",
          output_index: 1,
          item: {
            id: "fc_b",
            type: "function_call",
            call_id: "call_b",
            name: "calculate",
          },
        }),
        sse("response.function_call_arguments.delta", {
          type: "response.function_call_arguments.delta",
          item_id: "fc_b",
          output_index: 1,
          delta: "{\"x\":",
        }),
        sse("response.function_call_arguments.delta", {
          type: "response.function_call_arguments.delta",
          item_id: "fc_a",
          output_index: 0,
          delta: "{\"q\":",
        }),
        sse("response.function_call_arguments.delta", {
          type: "response.function_call_arguments.delta",
          item_id: "fc_b",
          output_index: 1,
          delta: "1}",
        }),
        sse("response.output_item.done", {
          type: "response.output_item.done",
          output_index: 1,
          item: {
            id: "fc_b",
            type: "function_call",
            call_id: "call_b",
            name: "calculate",
            arguments: "{\"x\":1}",
          },
        }),
        sse("response.function_call_arguments.delta", {
          type: "response.function_call_arguments.delta",
          item_id: "fc_a",
          output_index: 0,
          delta: "\"z\"}",
        }),
        sse("response.function_call_arguments.done", {
          type: "response.function_call_arguments.done",
          item_id: "fc_a",
          output_index: 0,
          arguments: "{\"q\":\"z\"}",
        }),
        sse("response.completed", {
          type: "response.completed",
          response: { id: "resp_multi", usage: {} },
        }),
      ]),
  });

  const toolEvents = [];
  for await (const event of adapter.streamChat({
    userId: "owner",
    endpointId: "me:v1:test-endpoint",
    modelId: "gpt-test",
    messages: [{ role: "user", content: "run tools" }],
  })) {
    if (event.type === "tool_call_delta") toolEvents.push(event);
  }

  assert.deepEqual(
    toolEvents.map((event) => ({
      callId: event.callId,
      name: event.name ?? null,
      delta: event.argumentsDelta ?? null,
    })),
    [
      { callId: "call_a", name: "lookup", delta: "" },
      { callId: "call_b", name: "calculate", delta: "" },
      { callId: "call_b", name: null, delta: "{\"x\":" },
      { callId: "call_a", name: null, delta: "{\"q\":" },
      { callId: "call_b", name: null, delta: "1}" },
      { callId: "call_a", name: null, delta: "\"z\"}" },
    ],
  );
});

test("OpenAI Responses accepts vendor call_id deltas and rejects mismatched final arguments", async () => {
  const vendorAdapter = new NativeProtocolModelAdapter({
    resolver: resolverFor(
      nativeLease("openai-responses", "https://api.openai.com/v1", "secret").lease,
    ),
    transport: async () =>
      sseResponse([
        sse("response.created", { type: "response.created", response: { id: "resp_vendor" } }),
        sse("response.output_item.added", {
          type: "response.output_item.added",
          item: {
            id: "fc_vendor",
            type: "function_call",
            call_id: "call_vendor",
            name: "search",
          },
        }),
        sse("response.function_call_arguments.delta", {
          type: "response.function_call_arguments.delta",
          call_id: "call_vendor",
          delta: "{}",
        }),
        sse("response.completed", {
          type: "response.completed",
          response: { id: "resp_vendor", usage: {} },
        }),
      ]),
  });
  const vendorEvents = [];
  for await (const event of vendorAdapter.streamChat({
    userId: "owner",
    endpointId: "me:v1:test-endpoint",
    modelId: "gpt-test",
    messages: [{ role: "user", content: "vendor" }],
  })) {
    vendorEvents.push(event);
  }
  const vendorDelta = vendorEvents.find(
    (event) => event.type === "tool_call_delta" && event.argumentsDelta === "{}",
  );
  assert.equal(
    vendorDelta?.type === "tool_call_delta" ? vendorDelta.callId : null,
    "call_vendor",
  );

  const mismatchAdapter = new NativeProtocolModelAdapter({
    resolver: resolverFor(
      nativeLease("openai-responses", "https://api.openai.com/v1", "secret").lease,
    ),
    transport: async () =>
      sseResponse([
        sse("response.created", { type: "response.created", response: { id: "resp_bad" } }),
        sse("response.output_item.added", {
          type: "response.output_item.added",
          output_index: 0,
          item: {
            id: "fc_bad",
            type: "function_call",
            call_id: "call_bad",
            name: "search",
          },
        }),
        sse("response.function_call_arguments.delta", {
          type: "response.function_call_arguments.delta",
          item_id: "fc_bad",
          output_index: 0,
          delta: "{\"q\":\"a\"}",
        }),
        sse("response.function_call_arguments.done", {
          type: "response.function_call_arguments.done",
          item_id: "fc_bad",
          output_index: 0,
          arguments: "{\"q\":\"b\"}",
        }),
      ]),
  });
  const mismatchEvents = [];
  for await (const event of mismatchAdapter.streamChat({
    userId: "owner",
    endpointId: "me:v1:test-endpoint",
    modelId: "gpt-test",
    messages: [{ role: "user", content: "bad final" }],
  })) {
    mismatchEvents.push(event);
  }
  const terminal = mismatchEvents.at(-1);
  assert.equal(terminal?.type, "error");
  assert.equal(terminal?.type === "error" ? terminal.code : null, "stream_tool_call_invalid");
  assert.equal(terminal?.type === "error" ? terminal.phase : null, "parse");
});

test("OpenAI Responses fails closed for orphan and conflicting item mappings", async () => {
  async function run(events: ReturnType<typeof sse>[]) {
    const adapter = new NativeProtocolModelAdapter({
      resolver: resolverFor(
        nativeLease("openai-responses", "https://api.openai.com/v1", "secret").lease,
      ),
      transport: async () => sseResponse(events),
    });
    const decoded = [];
    for await (const event of adapter.streamChat({
      userId: "owner",
      endpointId: "me:v1:test-endpoint",
      modelId: "gpt-test",
      messages: [{ role: "user", content: "invalid mapping" }],
    })) {
      decoded.push(event);
    }
    return decoded.at(-1);
  }

  const orphan = await run([
    sse("response.created", { type: "response.created", response: { id: "resp_orphan" } }),
    sse("response.function_call_arguments.delta", {
      type: "response.function_call_arguments.delta",
      item_id: "fc_missing",
      output_index: 0,
      delta: "{}",
    }),
  ]);
  assert.equal(orphan?.type === "error" ? orphan.code : null, "stream_tool_call_invalid");

  const conflict = await run([
    sse("response.created", { type: "response.created", response: { id: "resp_conflict" } }),
    sse("response.output_item.added", {
      type: "response.output_item.added",
      output_index: 0,
      item: {
        id: "fc_left",
        type: "function_call",
        call_id: "call_left",
        name: "left",
      },
    }),
    sse("response.output_item.added", {
      type: "response.output_item.added",
      output_index: 1,
      item: {
        id: "fc_right",
        type: "function_call",
        call_id: "call_right",
        name: "right",
      },
    }),
    sse("response.function_call_arguments.delta", {
      type: "response.function_call_arguments.delta",
      item_id: "fc_left",
      output_index: 1,
      delta: "{}",
    }),
  ]);
  assert.equal(conflict?.type === "error" ? conflict.code : null, "stream_tool_call_invalid");

  const oversized = await run([
    sse("response.created", { type: "response.created", response: { id: "resp_long" } }),
    sse("response.output_item.added", {
      type: "response.output_item.added",
      output_index: 0,
      item: {
        id: "fc_long",
        type: "function_call",
        call_id: "x".repeat(513),
        name: "search",
      },
    }),
  ]);
  assert.equal(oversized?.type === "error" ? oversized.code : null, "stream_tool_call_invalid");

  const tooMany = await run([
    sse("response.created", { type: "response.created", response: { id: "resp_many" } }),
    ...Array.from({ length: 257 }, (_, index) =>
      sse("response.output_item.added", {
        type: "response.output_item.added",
        output_index: index,
        item: {
          id: `fc_${index}`,
          type: "function_call",
          call_id: `call_${index}`,
          name: "search",
        },
      }),
    ),
  ]);
  assert.equal(tooMany?.type === "error" ? tooMany.code : null, "stream_tool_call_invalid");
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
