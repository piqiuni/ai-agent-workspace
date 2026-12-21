import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import {
  createOpenAICompatibleAdapter,
} from "../src/modelGateway/providers/openaiCompatible.js";
import {
  OpenAICompatibleAdapterError,
  type CanonicalChatRequest,
  type CanonicalModelEvent,
  type OpenAICompatibleEndpointLease,
  type OpenAICompatibleEndpointResolver,
} from "../src/modelGateway/providers/openaiCompatibleTypes.js";
import {
  DEFAULT_MODEL_ENDPOINT_TIMEOUTS,
  type ModelEndpointTimeouts,
} from "../src/modelGateway/types.js";
import { ModelGatewayError } from "../src/modelGateway/errors.js";

const encoder = new TextEncoder();
const TEST_TIMEOUTS: ModelEndpointTimeouts = Object.freeze({
  connectTimeoutMs: 200,
  firstEventTimeoutMs: 200,
  streamIdleTimeoutMs: 200,
  maxAttemptDurationMs: 1_000,
});

function sse(frames: readonly string[], delayMs = 0): ReadableStream<Uint8Array> {
  const chunks = frames.map((frame) => encoder.encode(frame));
  if (delayMs <= 0) {
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
  }
  let canceled = false;
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const chunk of chunks) {
        if (canceled) return;
        controller.enqueue(chunk);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      if (!canceled) controller.close();
    },
    cancel() {
      canceled = true;
    },
  });
}

function responseFromStream(
  stream: ReadableStream<Uint8Array>,
  init: ResponseInit = {},
): Response {
  return new Response(stream, {
    ...init,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      ...(init.headers ?? {}),
    },
  });
}

interface ResolverFixture {
  resolver: OpenAICompatibleEndpointResolver;
  released: () => number;
  zeroed: () => boolean;
}

function fixtureLease(
  overrides: Partial<OpenAICompatibleEndpointLease> = {},
): {
  lease: OpenAICompatibleEndpointLease;
  state: { released: number; zeroed: boolean };
} {
  const state = { released: 0, zeroed: false };
  const credential = overrides.authMode === "none"
    ? null
    : Buffer.from("sk-test-secret-never-log");
  const lease = {
    endpointId: "me:v1:11111111-1111-4111-8111-111111111111",
    displayName: "Fixture",
    protocol: "openai-compatible-chat",
    baseUrl: "https://api.example.com/v1",
    networkClass: "public-https",
    authMode: "bearer",
    credential,
    timeouts: TEST_TIMEOUTS,
    revision: 3,
    networkVerified: true,
    verifiedAddresses:
      overrides.networkClass === "loopback"
        ? ["127.0.0.1"]
        : overrides.networkClass === "owner-private"
          ? ["10.0.0.1"]
          : ["8.8.8.8"],
    release() {
      state.released += 1;
      credential?.fill(0);
      state.zeroed = true;
    },
    ...overrides,
  } as OpenAICompatibleEndpointLease;
  return { lease, state };
}

function fixtureResolver(
  leaseOverrides: Partial<OpenAICompatibleEndpointLease> = {},
): ResolverFixture & { lease: OpenAICompatibleEndpointLease } {
  const { lease, state } = fixtureLease(leaseOverrides);
  return {
    lease,
    resolver: {
      async acquire() {
        return lease;
      },
    },
    released: () => state.released,
    zeroed: () => state.zeroed,
  };
}

const BASE_REQUEST: CanonicalChatRequest = {
  userId: "user-1",
  endpointId: "me:v1:11111111-1111-4111-8111-111111111111",
  modelId: "fixture-model",
  messages: [{ role: "user", content: "Say hello" }],
};

async function collect(
  stream: AsyncIterable<CanonicalModelEvent>,
): Promise<CanonicalModelEvent[]> {
  const events: CanonicalModelEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

test("streams canonical events and injects the bearer only into the declared endpoint", async () => {
  const fixture = fixtureResolver();
  let capturedUrl = "";
  let capturedInit: RequestInit | undefined;
  let capturedAddresses: readonly string[] = [];
  const adapter = createOpenAICompatibleAdapter({
    resolver: fixture.resolver,
    transport: async ({ url: input, init, lease }) => {
      capturedUrl = String(input);
      capturedInit = init;
      capturedAddresses = lease.verifiedAddresses;
      return responseFromStream(
        sse([
          "data: {\"id\":\"resp-1\",\"choices\":[{\"index\":0,\"delta\":{\"reasoning_content\":\"plan \",\"content\":\"Hel\"}}]}\n\n",
          "data: {\"id\":\"resp-1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"lo\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":4,\"completion_tokens\":2,\"total_tokens\":6}}\n\n",
          "data: [DONE]\n\n",
        ]),
      );
    },
  });

  const events = await collect(
    adapter.streamChat({
      ...BASE_REQUEST,
      messages: [
        { role: "system", content: "Be concise\nUse one word." },
        { role: "user", content: [{ type: "text", text: "Say hello" }] },
      ],
      maxOutputTokens: 32,
      includeUsage: true,
      tools: [
        {
          type: "function",
          function: {
            name: "read_file",
            parameters: { type: "object", properties: { path: { type: "string" } } },
          },
        },
      ],
      toolChoice: "auto",
    }),
  );

  assert.equal(capturedUrl, "https://api.example.com/v1/chat/completions");
  assert.equal(capturedInit?.method, "POST");
  assert.equal(capturedInit?.redirect, "manual");
  assert.deepEqual(capturedAddresses, ["8.8.8.8"]);
  const headers = new Headers(capturedInit?.headers);
  assert.equal(headers.get("authorization"), "Bearer sk-test-secret-never-log");
  assert.equal(headers.get("accept"), "text/event-stream");
  const sent = JSON.parse(String(capturedInit?.body)) as Record<string, unknown>;
  assert.equal(sent.model, "fixture-model");
  assert.equal(sent.stream, true);
  assert.equal(
    (sent.messages as Array<{ content: string }>)[0]?.content,
    "Be concise\nUse one word.",
  );
  assert.equal(sent.max_tokens, 32);
  assert.deepEqual(sent.stream_options, { include_usage: true });
  assert.equal(Array.isArray(sent.tools), true);
  assert.equal(fixture.released(), 1);
  assert.equal(fixture.zeroed(), true);
  assert.deepEqual(events, [
    { type: "response_started", upstreamRequestId: "resp-1" },
    { type: "text_delta", text: "Hel" },
    { type: "reasoning_delta", text: "plan " },
    { type: "text_delta", text: "lo" },
    {
      type: "usage",
      usage: {
        inputTokens: 4,
        cachedInputTokens: null,
        outputTokens: 2,
        reasoningTokens: null,
        totalTokens: 6,
      },
    },
    {
      type: "finish",
      reason: "stop",
      usage: {
        inputTokens: 4,
        cachedInputTokens: null,
        outputTokens: 2,
        reasoningTokens: null,
        totalTokens: 6,
      },
    },
  ]);
});

test("supports unauthenticated loopback endpoints without an Authorization header", async () => {
  const fixture = fixtureResolver({
    authMode: "none",
    networkClass: "loopback",
    baseUrl: "http://localhost:11434/v1",
  });
  let headers: Headers | null = null;
  const adapter = createOpenAICompatibleAdapter({
    resolver: fixture.resolver,
    transport: async ({ init }) => {
      headers = new Headers(init?.headers);
      return responseFromStream(
        sse([
          "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\n",
          "data: [DONE]\n\n",
        ]),
      );
    },
  });
  const events = await collect(adapter.streamChat(BASE_REQUEST));
  assert.equal(headers?.has("authorization"), false);
  assert.equal(events.at(-1)?.type, "finish");
});

test("rejects unverified or malformed endpoint policy before any fetch", async () => {
  for (const [overrides, code] of [
    [{ networkVerified: false }, "endpoint_network_unverified"],
    [{ verifiedAddresses: [] }, "endpoint_network_unverified"],
    [{ verifiedAddresses: ["169.254.169.254"] }, "endpoint_network_unverified"],
    [{ verifiedAddresses: ["::ffff:127.0.0.1"] }, "endpoint_network_unverified"],
    [{ baseUrl: "https://api.example.com/v1?secret=x" }, "endpoint_policy_invalid"],
    [{ protocol: "openai-responses" }, "endpoint_protocol_mismatch"],
  ] as const) {
    const fixture = fixtureResolver(overrides);
    let calls = 0;
    const adapter = createOpenAICompatibleAdapter({
      resolver: fixture.resolver,
      transport: async () => {
        calls += 1;
        throw new Error("must not run");
      },
    });
    const events = await collect(adapter.streamChat(BASE_REQUEST));
    assert.deepEqual(events, [
      { type: "error", code, phase: "resolve", retryable: false },
    ]);
    assert.equal(calls, 0);
  }
});

test("never follows redirects and never leaks upstream body or credential", async () => {
  const fixture = fixtureResolver();
  let calls = 0;
  const adapter = createOpenAICompatibleAdapter({
    resolver: fixture.resolver,
    transport: async () => {
      calls += 1;
      return new Response("UPSTREAM_SECRET_BODY", {
        status: 302,
        headers: { location: "https://attacker.example/steal" },
      });
    },
  });
  const events = await collect(adapter.streamChat(BASE_REQUEST));
  assert.equal(calls, 1);
  assert.deepEqual(events, [
    {
      type: "error",
      code: "upstream_redirect_blocked",
      phase: "connect",
      retryable: false,
    },
  ]);
  const serialized = JSON.stringify(events);
  assert.equal(serialized.includes("UPSTREAM_SECRET_BODY"), false);
  assert.equal(serialized.includes("sk-test-secret"), false);
});

test("classifies non-2xx responses without exposing their bodies", async () => {
  for (const [status, code] of [
    [401, "upstream_auth_failed"],
    [403, "upstream_auth_failed"],
    [429, "upstream_rate_limited"],
    [400, "upstream_invalid_request"],
    [408, "upstream_request_timeout"],
    [503, "upstream_failed"],
  ] as const) {
    const fixture = fixtureResolver();
    const adapter = createOpenAICompatibleAdapter({
      resolver: fixture.resolver,
      transport: async () => new Response("sensitive upstream explanation sk-test-secret-never-log", { status }),
    });
    const events = await collect(adapter.streamChat(BASE_REQUEST));
    assert.deepEqual(events, [
      { type: "error", code, phase: "connect", retryable: false },
    ]);
    assert.equal(JSON.stringify(events).includes("sensitive"), false);
    assert.equal(JSON.stringify(events).includes("sk-test"), false);
  }
});

test("maps malformed, deep, oversized and incomplete streams to stable errors", async () => {
  const cases: Array<{ frames: string[]; limits: Record<string, number>; code: string }> = [
    { frames: ["data: not-json\n\n"], limits: {}, code: "json_invalid" },
    {
      frames: ["data: {\"a\":{\"b\":{\"c\":1}}}\n\n"],
      limits: { maxJsonDepth: 2 },
      code: "json_too_deep",
    },
    { frames: ["data: 0123456789\n\n"], limits: { maxSseBytes: 8 }, code: "response_too_large" },
    { frames: ["data: {\"choices\":[]}\n\ndata: [DONE]\n\n"], limits: {}, code: "upstream_stream_incomplete" },
  ];
  for (const item of cases) {
    const fixture = fixtureResolver();
    const adapter = createOpenAICompatibleAdapter({
      resolver: fixture.resolver,
      limits: item.limits,
      transport: async () => responseFromStream(sse(item.frames)),
    });
    const events = await collect(adapter.streamChat(BASE_REQUEST));
    const errors = events.filter((event) => event.type === "error");
    assert.equal(errors.length, 1);
    assert.equal(errors[0]?.code, item.code);
  }
});

test("ignores unknown named events and maps provider stream errors without raw messages", async () => {
  const fixture = fixtureResolver();
  const adapter = createOpenAICompatibleAdapter({
    resolver: fixture.resolver,
    transport: async () =>
      responseFromStream(
        sse([
          "event: heartbeat\ndata: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"must-not-be-text\"}}]}\n\n",
          "data: {\"error\":{\"type\":\"rate_limit_exceeded\",\"message\":\"raw sensitive provider text\"}}\n\n",
        ]),
      ),
  });
  const events = await collect(adapter.streamChat(BASE_REQUEST));
  assert.deepEqual(events, [
    {
      type: "error",
      code: "upstream_rate_limited",
      phase: "stream",
      retryable: false,
    },
  ]);
  assert.equal(JSON.stringify(events).includes("raw sensitive"), false);
  assert.equal(events.some((event) => event.type === "text_delta"), false);
});

test("connect timeout, first-event timeout, idle timeout and total timeout are terminal", async () => {
  const connect = fixtureResolver({
    timeouts: { ...TEST_TIMEOUTS, connectTimeoutMs: 20 },
  });
  const connectAdapter = createOpenAICompatibleAdapter({
    resolver: connect.resolver,
    transport: async () => await new Promise<Response>(() => {}),
  });
  assert.deepEqual(await collect(connectAdapter.streamChat(BASE_REQUEST)), [
    { type: "error", code: "connect_timeout", phase: "connect", retryable: false },
  ]);

  const first = fixtureResolver({
    timeouts: { ...TEST_TIMEOUTS, firstEventTimeoutMs: 20 },
  });
  const openStream = new ReadableStream<Uint8Array>({ start() {} });
  const firstAdapter = createOpenAICompatibleAdapter({
    resolver: first.resolver,
    transport: async () => responseFromStream(openStream),
  });
  assert.deepEqual(await collect(firstAdapter.streamChat(BASE_REQUEST)), [
    {
      type: "error",
      code: "first_event_timeout",
      phase: "first_event",
      retryable: false,
    },
  ]);

  const idle = fixtureResolver({
    timeouts: {
      ...TEST_TIMEOUTS,
      firstEventTimeoutMs: 100,
      streamIdleTimeoutMs: 20,
    },
  });
  let timer: ReturnType<typeof setTimeout> | null = null;
  const idleStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        encoder.encode(
          "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"first\"}}]}\n\n",
        ),
      );
      timer = setTimeout(() => {
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      }, 80);
    },
    cancel() {
      if (timer) clearTimeout(timer);
    },
  });
  const idleAdapter = createOpenAICompatibleAdapter({
    resolver: idle.resolver,
    transport: async () => responseFromStream(idleStream),
  });
  const idleEvents = await collect(idleAdapter.streamChat(BASE_REQUEST));
  assert.equal(idleEvents[0]?.type, "response_started");
  assert.equal(idleEvents[1]?.type, "text_delta");
  assert.deepEqual(idleEvents.at(-1), {
    type: "error",
    code: "stream_idle_timeout",
    phase: "stream",
    retryable: false,
  });

  const total = fixtureResolver({
    timeouts: {
      ...TEST_TIMEOUTS,
      firstEventTimeoutMs: 100,
      streamIdleTimeoutMs: 100,
      maxAttemptDurationMs: 25,
    },
  });
  const slowAdapter = createOpenAICompatibleAdapter({
    resolver: total.resolver,
    transport: async () =>
      responseFromStream(
        sse(
          [
            "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"a\"}}]}\n\n",
            "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"b\"}}]}\n\n",
            "data: [DONE]\n\n",
          ],
          15,
        ),
      ),
  });
  const totalEvents = await collect(slowAdapter.streamChat(BASE_REQUEST));
  assert.deepEqual(totalEvents.at(-1), {
    type: "error",
    code: "attempt_timeout",
    phase: "stream",
    retryable: false,
  });
});

test("external cancellation stops the stream and never starts a second request", async () => {
  const fixture = fixtureResolver();
  const controller = new AbortController();
  let calls = 0;
  const adapter = createOpenAICompatibleAdapter({
    resolver: fixture.resolver,
    transport: async () => {
      calls += 1;
      return responseFromStream(
        new ReadableStream<Uint8Array>({
          start(stream) {
            stream.enqueue(
              encoder.encode(
                "data: {\"id\":\"resp-cancel\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"first\"}}]}\n\n",
              ),
            );
          },
        }),
      );
    },
  });
  const iterator = adapter
    .streamChat({ ...BASE_REQUEST, signal: controller.signal })
    [Symbol.asyncIterator]();
  assert.deepEqual((await iterator.next()).value, {
    type: "response_started",
    upstreamRequestId: "resp-cancel",
  });
  assert.deepEqual((await iterator.next()).value, {
    type: "text_delta",
    text: "first",
  });
  controller.abort();
  assert.deepEqual((await iterator.next()).value, {
    type: "error",
    code: "canceled",
    phase: "stream",
    retryable: false,
  });
  assert.equal((await iterator.next()).done, true);
  assert.equal(calls, 1);
});

test("maps a bounded DNS verification timeout to connect_timeout before transport", async () => {
  let transportCalls = 0;
  const adapter = createOpenAICompatibleAdapter({
    resolver: {
      async acquire() {
        throw new ModelGatewayError(
          504,
          "network_verification_timeout",
          "Model endpoint network verification timed out",
        );
      },
    },
    transport: async () => {
      transportCalls += 1;
      throw new Error("must not run");
    },
  });
  assert.deepEqual(await collect(adapter.streamChat(BASE_REQUEST)), [
    {
      type: "error",
      code: "connect_timeout",
      phase: "connect",
      retryable: false,
    },
  ]);
  assert.equal(transportCalls, 0);
});

test("propagates cancellation into resolver acquisition and releases no unverified lease", async () => {
  const controller = new AbortController();
  let receivedSignal: AbortSignal | undefined;
  let signalResolverStarted: (() => void) | undefined;
  const resolverStarted = new Promise<void>((resolve) => {
    signalResolverStarted = resolve;
  });
  const adapter = createOpenAICompatibleAdapter({
    resolver: {
      async acquire(request) {
        receivedSignal = request.signal;
        signalResolverStarted?.();
        return await new Promise((_resolve, reject) => {
          request.signal?.addEventListener(
            "abort",
            () => reject(new ModelGatewayError(499, "request_canceled", "canceled")),
            { once: true },
          );
        });
      },
    },
  });
  const iterator = adapter
    .streamChat({ ...BASE_REQUEST, signal: controller.signal })
    [Symbol.asyncIterator]();
  const next = iterator.next();
  await resolverStarted;
  controller.abort();
  assert.deepEqual((await next).value, {
    type: "error",
    code: "canceled",
    phase: "connect",
    retryable: false,
  });
  assert.equal(receivedSignal, controller.signal);
});

test("resolver and credential failures are safely surfaced", async () => {
  const unavailable = createOpenAICompatibleAdapter({
    resolver: {
      async acquire() {
        throw new Error("database path sk-test-secret-never-log");
      },
    },
    transport: async () => {
      throw new Error("must not run");
    },
  });
  assert.deepEqual(await collect(unavailable.streamChat(BASE_REQUEST)), [
    { type: "error", code: "endpoint_unavailable", phase: "resolve", retryable: false },
  ]);

  const credential = fixtureResolver({ credential: Buffer.from("bad key with space") });
  let calls = 0;
  const invalidCredential = createOpenAICompatibleAdapter({
    resolver: credential.resolver,
    transport: async () => {
      calls += 1;
      throw new Error("must not run");
    },
  });
  assert.deepEqual(await collect(invalidCredential.streamChat(BASE_REQUEST)), [
    { type: "error", code: "credential_invalid", phase: "resolve", retryable: false },
  ]);
  assert.equal(calls, 0);
  assert.equal(credential.released(), 1);
});

test("default timeouts remain bounded constants", () => {
  assert.equal(DEFAULT_MODEL_ENDPOINT_TIMEOUTS.connectTimeoutMs, 10_000);
  assert.equal(DEFAULT_MODEL_ENDPOINT_TIMEOUTS.maxAttemptDurationMs, 1_800_000);
  assert.ok(
    (() => {
      try {
        createOpenAICompatibleAdapter({
          resolver: fixtureResolver().resolver,
          limits: { maxSseBytes: 0 },
        });
        return false;
      } catch {
        return true;
      }
    })(),
  );
});

test("pinned native transport preserves Host and blocks an upstream redirect without a second request", async () => {
  let requests = 0;
  let host = "";
  const upstream = createServer((request, response) => {
    requests += 1;
    host = String(request.headers.host ?? "");
    response.writeHead(302, { location: "http://127.0.0.1:1/steal" });
    response.end();
  });
  upstream.listen(0, "127.0.0.2");
  await once(upstream, "listening");
  const address = upstream.address();
  assert.ok(address && typeof address === "object");
  const fixture = fixtureResolver({
    authMode: "none",
    networkClass: "loopback",
    baseUrl: `http://localhost:${address.port}/v1`,
    verifiedAddresses: ["127.0.0.2"],
  });
  const adapter = createOpenAICompatibleAdapter({
    resolver: fixture.resolver,
  });

  try {
    assert.deepEqual(await collect(adapter.streamChat(BASE_REQUEST)), [
      {
        type: "error",
        code: "upstream_redirect_blocked",
        phase: "connect",
        retryable: false,
      },
    ]);
    assert.equal(requests, 1);
    assert.equal(host, `localhost:${address.port}`);
  } finally {
    upstream.close();
    await once(upstream, "close").catch(() => undefined);
  }
});
