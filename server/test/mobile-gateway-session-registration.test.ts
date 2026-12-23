import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { createMobileGatewayRuntime } from "../src/mobile/gateway/runtime.js";
import type {
  GatewayNoiseEngine,
  GatewayNoiseHandshake,
} from "../src/mobile/gateway/noiseTransport.js";
import { FakeMobileSessionReadModel } from "../src/mobile/protocol/fixtures/fakeSessionDomain.js";

const unusedNoiseEngine: GatewayNoiseEngine = {
  async startResponder(): Promise<GatewayNoiseHandshake> {
    throw new Error("not_used_in_registration_test");
  },
};

function runtimeWith(model?: FakeMobileSessionReadModel) {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  return {
    database,
    runtime: createMobileGatewayRuntime({
      database,
      masterSecret: Buffer.alloc(32, 0x31),
      gatewayVersion: "0.1.73-test",
      enabled: false,
      noiseEngine: unusedNoiseEngine,
      ...(model ? { sessionReadModel: model } : {}),
    }),
  };
}

test("Gateway runtime registers an injected mobile session read model", async () => {
  const model = new FakeMobileSessionReadModel({
    userId: "64b000000000000000000001",
    sessions: [{
      id: "session-1",
      title: "Mobile session",
      provider: "codex",
      status: "idle",
      workspaceLabel: "workspace",
      updatedAt: 1_800_000_000_000,
    }],
  });
  const { database, runtime } = runtimeWith(model);
  try {
    const capabilities = runtime.registry.resolve({
      userId: "64b000000000000000000001",
      deviceId: "dev:v1:44444444-4444-4444-8444-444444444444",
      grantRevision: "1",
      grants: ["sessions.read", "transcripts.read"],
    });
    const sessions = capabilities.capabilities.find((capability) => capability.id === "core.sessions");
    assert.equal(sessions?.support, "supported");
    assert.deepEqual(
      sessions?.methods.map((method) => [method.name, method.safety]),
      [
        ["sessions.follow", "stream"],
        ["sessions.list", "read"],
      ],
    );
    const listed = await model.listSessions(
      { limit: 10 },
      {
        userId: "64b000000000000000000001",
        deviceId: "dev:v1:44444444-4444-4444-8444-444444444444",
        grantRevision: "1",
        grants: ["sessions.read"],
      },
      new AbortController().signal,
    );
    assert.equal(listed.sessions[0]?.id, "session-1");
  } finally {
    await runtime.close();
    database.close();
  }
});

test("Gateway runtime does not advertise core.sessions without a real read model", async () => {
  const { database, runtime } = runtimeWith();
  try {
    const capabilities = runtime.registry.resolve({
      userId: "64b000000000000000000001",
      deviceId: "dev:v1:44444444-4444-4444-8444-444444444444",
      grantRevision: "1",
      grants: ["sessions.read", "transcripts.read"],
    });
    assert.equal(
      capabilities.capabilities.some((capability) => capability.id === "core.sessions"),
      false,
    );
  } finally {
    await runtime.close();
    database.close();
  }
});
