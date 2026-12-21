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

test("Gemini Generate Content keeps its key in a header and maps visual, thought and tool streams", async () => {
  const { lease } = nativeLease(
    "gemini-generate-content",
    "https://generativelanguage.googleapis.com/v1beta",
    "gemini-secret",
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
        sse(null, {
          responseId: "gem-01",
          candidates: [
            {
              content: {
                role: "model",
                parts: [
                  { text: "thinking", thought: true },
                  { text: "Hel" },
                ],
              },
            },
          ],
          usageMetadata: {
            promptTokenCount: 7,
            candidatesTokenCount: 2,
            totalTokenCount: 9,
          },
        }),
        sse(null, {
          candidates: [
            {
              content: {
                role: "model",
                parts: [
                  { text: "lo" },
                  { functionCall: { name: "search", args: { q: "sovrel" } } },
                ],
              },
              finishReason: "STOP",
            },
          ],
          usageMetadata: {
            promptTokenCount: 7,
            candidatesTokenCount: 3,
            thoughtsTokenCount: 1,
            totalTokenCount: 11,
          },
        }),
      ]);
    },
  });

  const events = [];
  for await (const event of adapter.streamChat({
    userId: "owner",
    endpointId: "me:v1:test-endpoint",
    modelId: "gemini-2.5-flash",
    messages: [
      { role: "system", content: "Use tools" },
      {
        role: "user",
        content: [
          { type: "text", text: "Look" },
          { type: "image", imageUrl: "data:image/jpeg;base64,AAEC" },
        ],
      },
      {
        role: "assistant",
        toolCalls: [
          {
            id: "call-1",
            type: "function",
            function: { name: "search", arguments: "{\"q\":\"old\"}" },
          },
        ],
      },
      { role: "tool", toolCallId: "call-1", content: "done" },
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
    temperature: 0.3,
    maxOutputTokens: 128,
  })) {
    events.push(event);
  }

  assert.equal(
    capturedUrl,
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
  );
  assert.equal(capturedLease, lease);
  assert.equal(capturedHeaders?.get("x-goog-api-key"), "gemini-secret");
  assert.equal(capturedHeaders?.get("authorization"), null);
  assert.equal(capturedUrl.includes("gemini-secret"), false);
  assert.deepEqual(capturedBody?.systemInstruction, {
    parts: [{ text: "Use tools" }],
  });
  assert.deepEqual(capturedBody?.generationConfig, {
    temperature: 0.3,
    maxOutputTokens: 128,
  });
  const contents = capturedBody?.contents as Array<{
    role: string;
    parts: Record<string, unknown>[];
  }>;
  assert.deepEqual(contents.map((entry) => entry.role), ["user", "model", "user"]);
  assert.deepEqual(contents[0]?.parts[1], {
    inlineData: { mimeType: "image/jpeg", data: "AAEC" },
  });
  assert.deepEqual(contents[1]?.parts[0], {
    functionCall: { name: "search", args: { q: "old" } },
  });
  assert.deepEqual(contents[2]?.parts[0], {
    functionResponse: { name: "search", response: { result: "done" } },
  });
  assert.deepEqual(capturedBody?.tools, [
    {
      functionDeclarations: [
        {
          name: "search",
          parameters: { type: "object", properties: { q: { type: "string" } } },
        },
      ],
    },
  ]);

  assert.deepEqual(events, [
    { type: "response_started", upstreamRequestId: "gem-01" },
    { type: "reasoning_delta", text: "thinking" },
    { type: "text_delta", text: "Hel" },
    {
      type: "usage",
      usage: {
        inputTokens: 7,
        cachedInputTokens: null,
        outputTokens: 2,
        reasoningTokens: null,
        totalTokens: 9,
      },
    },
    { type: "text_delta", text: "lo" },
    {
      type: "tool_call_delta",
      callId: "gemini-call-1",
      name: "search",
      argumentsDelta: "{\"q\":\"sovrel\"}",
    },
    {
      type: "finish",
      reason: "tool_calls",
      usage: {
        inputTokens: 7,
        cachedInputTokens: null,
        outputTokens: 3,
        reasoningTokens: 1,
        totalTokens: 11,
      },
    },
  ]);
});

test("Gemini discovery reports only explicitly advertised streaming support and rejects unknown image URLs", async () => {
  const adapter = new NativeProtocolModelAdapter({
    resolver: resolverFor(
      nativeLease(
        "gemini-generate-content",
        "https://generativelanguage.googleapis.com/v1beta",
        "secret",
      ).lease,
    ),
    transport: async () =>
      jsonResponse({
        models: [
          { name: "models/gemini-stream", supportedGenerationMethods: ["generateContent", "streamGenerateContent"] },
          { name: "models/gemini-sync", supportedGenerationMethods: ["generateContent"] },
        ],
      }),
  });
  const result = await adapter.listModels({
    userId: "owner",
    endpointId: "me:v1:test-endpoint",
    manualModels: [{ modelId: "manual" }],
  });
  assert.equal(result.source, "discovered");
  assert.equal(result.models[0]?.capabilities.streaming, "supported");
  assert.equal(result.models[1]?.capabilities.streaming, "unsupported");
  assert.equal(result.models[0]?.capabilities.toolCalling, "unknown");
  assert.equal(result.models[0]?.capabilities.imageInput, "unknown");

  let calls = 0;
  const invalid = new NativeProtocolModelAdapter({
    resolver: resolverFor(
      nativeLease(
        "gemini-generate-content",
        "https://generativelanguage.googleapis.com/v1beta",
        "secret",
      ).lease,
    ),
    transport: async () => {
      calls += 1;
      return sseResponse([]);
    },
  });
  const events = [];
  for await (const event of invalid.streamChat({
    userId: "owner",
    endpointId: "me:v1:test-endpoint",
    modelId: "gemini-test",
    messages: [
      {
        role: "user",
        content: [{ type: "image", imageUrl: "https://example.com/image.png" }],
      },
    ],
  })) {
    events.push(event);
  }
  assert.equal(calls, 0);
  assert.deepEqual(events, [
    { type: "error", code: "invalid_request", phase: "resolve", retryable: false },
  ]);
});
