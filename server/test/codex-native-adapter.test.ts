import assert from "node:assert/strict";
import test from "node:test";
import { createCodexNativeStructuredAdapter } from "../src/codexNativeAdapter.js";

test("codex native adapter uses only structured request methods", async () => {
  const calls: Array<{ method: string; params: unknown }> = [];
  const adapter = createCodexNativeStructuredAdapter({
    async request(method, params) {
      calls.push({ method, params });
      if (method === "codex/native/start") return { accepted: true, nativeRunId: "run-1" };
      if (method === "codex/native/events") return { cursor: "1", events: [] };
      if (method === "codex/native/cancel") return { outcome: "acknowledged" };
      return { summary: "ok" };
    },
  });

  assert.equal((await adapter.start({
    executionId: "e1",
    delegationId: "d1",
    providerId: "codex",
    permission: "readonly",
    taskPrompt: "inspect",
  })).accepted, true);
  await adapter.events("run-1", "0");
  await adapter.cancel("run-1");
  await adapter.collect("run-1");
  assert.deepEqual(calls.map((call) => call.method), [
    "codex/native/start",
    "codex/native/events",
    "codex/native/cancel",
    "codex/native/collect",
  ]);
  assert.equal(adapter.descriptor.mode, "native-structured");
});

test("codex native adapter rejects unknown provider and malformed responses", async () => {
  const adapter = createCodexNativeStructuredAdapter({
    async request() {
      return { accepted: true, nativeRunId: "" };
    },
  });
  const rejected = await adapter.start({
    executionId: "e1",
    delegationId: "d1",
    providerId: "agy",
    permission: "readonly",
    taskPrompt: "inspect",
  });
  assert.deepEqual(rejected, {
    accepted: false,
    code: "provider_unsupported",
    message: "native adapter only supports codex",
  });
  await assert.rejects(
    adapter.start({
      executionId: "e1",
      delegationId: "d1",
      providerId: "codex",
      permission: "readonly",
      taskPrompt: "inspect",
    }),
    /invalid nativeRunId/,
  );
});

test("codex native adapter validates event and result schemas", async () => {
  const adapter = createCodexNativeStructuredAdapter({
    async request(method) {
      if (method === "codex/native/events") {
        return { cursor: "1", events: [{ kind: "bogus", nativeRunId: "run-1" }] };
      }
      return { accepted: true, nativeRunId: "run-1" };
    },
  });
  await assert.rejects(adapter.events("run-1"), /invalid event kind/);

  const collect = createCodexNativeStructuredAdapter({
    async request() {
      return { changedFiles: [1] };
    },
  });
  await assert.rejects(collect.collect("run-1"), /invalid changedFiles/);
});

test("cancel preserves unsupported and unknown outcomes", async () => {
  for (const outcome of ["unsupported", "unknown"] as const) {
    const adapter = createCodexNativeStructuredAdapter({
      async request() {
        return { outcome };
      },
    });
    assert.equal(await adapter.cancel("run-1"), outcome);
  }
});

test("codex native adapter rejects malformed request identifiers before transport", async () => {
  let calls = 0;
  const adapter = createCodexNativeStructuredAdapter({
    async request() {
      calls += 1;
      return { accepted: true, nativeRunId: "run-1" };
    },
  });
  await assert.rejects(adapter.events("bad\u0000id"), /invalid nativeRunId/);
  await assert.rejects(adapter.cancel(""), /invalid nativeRunId/);
  await assert.rejects(adapter.collect("x".repeat(513)), /invalid nativeRunId/);
  await assert.rejects(adapter.events("run-1", "\u0001"), /invalid cursor/);
  await assert.rejects(adapter.start({
    executionId: "",
    delegationId: "d1",
    providerId: "codex",
    permission: "readonly",
    taskPrompt: "inspect",
  }), /invalid executionId/);
  assert.equal(calls, 0);
});

