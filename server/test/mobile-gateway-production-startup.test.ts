import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createProductionMobileGatewayRuntime } from "../src/mobile/gateway/startup.js";
import type {
  GatewayNoiseEngine,
  GatewayNoiseHandshake,
} from "../src/mobile/gateway/noiseTransport.js";

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const unusedNoiseEngine: GatewayNoiseEngine = {
  async startResponder(): Promise<GatewayNoiseHandshake> {
    throw new Error("not_used_in_startup_test");
  },
};

test("production Gateway composition injects the real mobile session read model at startup", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  const runtime = createProductionMobileGatewayRuntime({
    database,
    masterSecret: Buffer.alloc(32, 0x41),
    gatewayVersion: "0.1.73-test",
    enabled: false,
    noiseEngine: unusedNoiseEngine,
  });
  try {
    const capabilities = runtime.registry.resolve({
      userId: "64b000000000000000000001",
      deviceId: "dev:v1:44444444-4444-4444-8444-444444444444",
      grantRevision: "1",
      grants: [
        "sessions.read",
        "transcripts.read",
        "sessions.send",
        "sessions.interrupt",
        "files.upload",
      ],
    });
    const sessions = capabilities.capabilities.find(
      (capability) => capability.id === "core.sessions",
    );
    assert.equal(sessions?.support, "supported");
    assert.deepEqual(
      sessions?.methods.map((method) => method.name),
      [
        "sessions.follow",
        "sessions.history",
        "sessions.input.snapshot",
        "sessions.interrupt",
        "sessions.list",
        "sessions.send",
        "sessions.snapshot",
        "sessions.work.follow",
        "sessions.work.snapshot",
      ],
    );
    const attachments = capabilities.capabilities.find(
      (capability) => capability.id === "core.attachments",
    );
    assert.equal(attachments?.support, "supported");
    assert.deepEqual(
      attachments?.methods.map((method) => method.name),
      [
        "attachments.upload.begin",
        "attachments.upload.cancel",
        "attachments.upload.complete",
        "attachments.upload.status",
      ],
    );
    assert.equal(typeof runtime.registry.getBinaryTransferHandler(), "function");
  } finally {
    await runtime.close();
    database.close();
  }
});

test("server entry uses the production mobile startup composition", () => {
  const source = fs.readFileSync(path.join(serverRoot, "src", "index.ts"), "utf8");
  assert.match(source, /createProductionMobileGatewayRuntime/);
  assert.match(
    source,
    /from "\.\/mobile\/gateway\/startup\.js"/,
  );
  assert.doesNotMatch(source, /createMobileGatewayRuntime\s*\(/);
});
