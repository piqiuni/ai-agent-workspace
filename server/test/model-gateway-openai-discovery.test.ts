import assert from "node:assert/strict";
import test from "node:test";
import { createOpenAICompatibleAdapter } from "../src/modelGateway/providers/openaiCompatible.js";
import {
  OpenAICompatibleAdapterError,
  type OpenAICompatibleEndpointLease,
  type OpenAICompatibleEndpointResolver,
} from "../src/modelGateway/providers/openaiCompatibleTypes.js";
import {
  MODEL_CAPABILITIES,
  type ModelEndpointTimeouts,
} from "../src/modelGateway/types.js";

const TIMEOUTS: ModelEndpointTimeouts = Object.freeze({
  connectTimeoutMs: 200,
  firstEventTimeoutMs: 200,
  streamIdleTimeoutMs: 200,
  maxAttemptDurationMs: 1_000,
});

function fixture(overrides: Partial<OpenAICompatibleEndpointLease> = {}) {
  const state = { released: 0 };
  const credential = overrides.authMode === "none"
    ? null
    : Buffer.from("sk-discovery-secret");
  const lease: OpenAICompatibleEndpointLease = {
    endpointId: "me:v1:22222222-2222-4222-8222-222222222222",
    displayName: "Discovery Fixture",
    protocol: "openai-compatible-chat",
    baseUrl: "https://api.example.com/v1",
    networkClass: "public-https",
    authMode: "bearer",
    credential,
    timeouts: TIMEOUTS,
    revision: 7,
    networkVerified: true,
    verifiedAddresses: ["8.8.8.8"],
    release() {
      state.released += 1;
      credential?.fill(0);
    },
    ...overrides,
  };
  const resolver: OpenAICompatibleEndpointResolver = {
    async acquire() {
      return lease;
    },
  };
  return { lease, resolver, released: () => state.released };
}

function jsonResponse(value: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(value), {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
  });
}

async function errorCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof OpenAICompatibleAdapterError);
    assert.equal(error.message.includes("sk-discovery-secret"), false);
    return error.code;
  }
  assert.fail("expected OpenAICompatibleAdapterError");
}

test("discovers models with explicit capabilities and never guesses from model names", async () => {
  const f = fixture();
  let capturedUrl = "";
  let capturedInit: RequestInit | undefined;
  const adapter = createOpenAICompatibleAdapter({
    resolver: f.resolver,
    now: () => 1_234,
    transport: async ({ url: input, init }) => {
      capturedUrl = String(input);
      capturedInit = init;
      return jsonResponse({
        object: "list",
        data: [
          {
            id: "model-tools",
            supported_parameters: ["tools", "response_format"],
            capabilities: {
              streaming: true,
              vision: true,
              parallel_tool_calls: false,
              reasoning_summary: true,
              usage: true,
            },
          },
          { id: "model-plain" },
          { id: "gpt-vision-tools-with-no-metadata" },
        ],
      });
    },
  });

  const result = await adapter.listModels({
    userId: "user-1",
    endpointId: f.lease.endpointId,
  });

  assert.equal(capturedUrl, "https://api.example.com/v1/models");
  assert.equal(capturedInit?.method, "GET");
  assert.equal(capturedInit?.redirect, "manual");
  const headers = new Headers(capturedInit?.headers);
  assert.equal(headers.get("authorization"), "Bearer sk-discovery-secret");
  assert.equal(headers.get("accept"), "application/json");
  assert.equal(result.source, "discovered");
  assert.equal(result.warningCode, null);
  assert.equal(result.observedAt, 1_234);
  assert.deepEqual(
    result.models.map((model) => model.modelId),
    ["gpt-vision-tools-with-no-metadata", "model-plain", "model-tools"],
  );
  const tools = result.models.find((model) => model.modelId === "model-tools")!;
  assert.equal(tools.source, "discovered");
  assert.equal(tools.observedAt, 1_234);
  assert.equal(tools.observedEndpointRevision, 7);
  assert.equal(tools.capabilities.streaming, "supported");
  assert.equal(tools.capabilities.toolCalling, "supported");
  assert.equal(tools.capabilities.imageInput, "supported");
  assert.equal(tools.capabilities.structuredOutput, "supported");
  assert.equal(tools.capabilities.parallelToolCalls, "unsupported");
  assert.equal(tools.capabilities.reasoningSummary, "supported");
  assert.equal(tools.capabilities.usageInputTokens, "supported");
  assert.equal(tools.capabilities.usageOutputTokens, "supported");
  assert.equal(tools.capabilities.systemPrompt, "unknown");
  assert.equal(tools.capabilities.fileInput, "unknown");
  assert.equal(tools.capabilities.usageCostUsd, "unknown");

  const unadvertised = result.models.find(
    (model) => model.modelId === "gpt-vision-tools-with-no-metadata",
  )!;
  assert.deepEqual(
    Object.fromEntries(
      MODEL_CAPABILITIES.map((capability) => [capability, unadvertised.capabilities[capability]]),
    ),
    Object.fromEntries(MODEL_CAPABILITIES.map((capability) => [capability, "unknown"])),
  );
  assert.equal(f.released(), 1);
});

test("falls back to explicit manual models only when the models endpoint is unsupported", async () => {
  const f = fixture();
  const adapter = createOpenAICompatibleAdapter({
    resolver: f.resolver,
    now: () => 4_000,
    transport: async () => new Response("not found", { status: 404 }),
  });
  const result = await adapter.listModels({
    userId: "user-1",
    endpointId: f.lease.endpointId,
    manualModels: [
      {
        modelId: "manual-model",
        capabilities: { streaming: "supported" },
        source: "manual",
      },
    ],
  });
  assert.equal(result.source, "manual_fallback");
  assert.equal(result.warningCode, "models_endpoint_unavailable");
  assert.equal(result.models.length, 1);
  assert.equal(result.models[0]?.modelId, "manual-model");
  assert.equal(result.models[0]?.source, "manual");
  assert.equal(result.models[0]?.capabilities.streaming, "supported");
  assert.equal(result.models[0]?.capabilities.toolCalling, "unknown");
});

test("does not hide malformed discovery, oversized responses or missing manual fallback", async () => {
  const f = fixture();
  const missing = createOpenAICompatibleAdapter({
    resolver: f.resolver,
    transport: async () => new Response("no route", { status: 405 }),
  });
  assert.equal(
    await errorCode(
      missing.listModels({ userId: "user-1", endpointId: f.lease.endpointId }),
    ),
    "models_endpoint_unavailable",
  );

  const invalidJson = createOpenAICompatibleAdapter({
    resolver: fixture().resolver,
    transport: async () =>
      new Response("{bad", { headers: { "content-type": "application/json" } }),
  });
  assert.equal(
    await errorCode(invalidJson.listModels({ userId: "user-1", endpointId: f.lease.endpointId })),
    "models_response_invalid",
  );

  const invalidShape = createOpenAICompatibleAdapter({
    resolver: fixture().resolver,
    transport: async () => jsonResponse({ data: "not-an-array" }),
  });
  assert.equal(
    await errorCode(invalidShape.listModels({ userId: "user-1", endpointId: f.lease.endpointId })),
    "models_response_invalid",
  );

  const oversized = createOpenAICompatibleAdapter({
    resolver: fixture().resolver,
    limits: { maxDiscoveryBytes: 16 },
    transport: async () => jsonResponse({ data: [{ id: "a-very-long-model" }] }),
  });
  assert.equal(
    await errorCode(oversized.listModels({ userId: "user-1", endpointId: f.lease.endpointId })),
    "models_response_too_large",
  );
});

test("blocks discovery redirects, honors pre-abort and releases every acquired lease", async () => {
  let calls = 0;
  const redirect = createOpenAICompatibleAdapter({
    resolver: fixture().resolver,
    transport: async () => {
      calls += 1;
      return new Response(null, {
        status: 307,
        headers: { location: "https://attacker.example/model-list" },
      });
    },
  });
  assert.equal(
    await errorCode(redirect.listModels({ userId: "user-1", endpointId: "me:v1:x" })),
    "upstream_redirect_blocked",
  );
  assert.equal(calls, 1);

  const f = fixture();
  let fetchCalls = 0;
  const adapter = createOpenAICompatibleAdapter({
    resolver: f.resolver,
    transport: async () => {
      fetchCalls += 1;
      return jsonResponse({ data: [] });
    },
  });
  const abort = new AbortController();
  abort.abort();
  assert.equal(
    await errorCode(
      adapter.listModels({
        userId: "user-1",
        endpointId: f.lease.endpointId,
        signal: abort.signal,
      }),
    ),
    "canceled",
  );
  assert.equal(fetchCalls, 0);
  assert.equal(f.released(), 0);
});

test("accepts an empty discovered model list and supports unauthenticated loopback discovery", async () => {
  const f = fixture({
    authMode: "none",
    networkClass: "loopback",
    baseUrl: "http://localhost:11434/v1",
    verifiedAddresses: ["127.0.0.1"],
  });
  let headers: Headers | null = null;
  const adapter = createOpenAICompatibleAdapter({
    resolver: f.resolver,
    transport: async ({ init }) => {
      headers = new Headers(init?.headers);
      return jsonResponse({ data: [] });
    },
  });
  const result = await adapter.listModels({
    userId: "user-1",
    endpointId: f.lease.endpointId,
  });
  assert.deepEqual(result.models, []);
  assert.equal(result.source, "discovered");
  assert.equal(headers?.has("authorization"), false);
});
