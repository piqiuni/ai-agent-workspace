import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import type { HostRow } from "../src/db.js";
import {
  acpSessionSnapshot,
  cancelAcpPrompt,
  closeAllAcpSessions,
  createAcpSession,
  pendingAcpPermissionsFor,
  respondAcpPermission,
  setAcpConfigOption,
  startAcpPrompt,
} from "../src/providers/acp.js";
import { providerCapabilityDescriptor } from "../src/providers.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.resolve(here, "../../scripts/fixtures/acp/agent-fixture.mjs");
const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "acp-adapter-"));

after(async () => {
  closeAllAcpSessions();
  const target = await realpath(temp);
  assert.equal(path.dirname(target), tempBase);
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const userId = "acp-user";
const host: HostRow = {
  id: "acp-fixture-host",
  userId,
  config: {
    name: "ACP fixture host",
    kind: "local",
    agyBin: process.execPath,
    enabled: true,
  },
  createdAt: 0,
  updatedAt: 0,
};

async function waitFor(check: () => boolean, label: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test("ACP adapter streams messages, approvals, usage and process cleanup", async () => {
  try {
    const state = await createAcpSession(userId, host, temp, {
      command: process.execPath,
      args: [fixture],
    });
    assert.equal(state.acpSessionId.startsWith("fixture-"), true);
    assert.equal(state.configOptions.find((entry) => entry.id === "thought_level")?.currentValue, "medium");
    await waitFor(
      () => state.availableCommands.some((entry) => entry.name === "test"),
      "ACP available commands",
    );

    const started = await startAcpPrompt(
      userId,
      host.id,
      state.canonicalId,
      "Please run the fixture turn",
    );
    assert.equal(started.mode, "start");

    await waitFor(
      () => pendingAcpPermissionsFor(userId, host.id).length === 1,
      "ACP permission request",
    );
    const pending = pendingAcpPermissionsFor(userId, host.id)[0];
    assert.equal(pending.title, "Run fixture command");
    assert.equal(pending.options.some((entry) => entry.kind === "allow_once"), true);

    assert.equal(
      await respondAcpPermission(userId, host.id, pending.requestId, "approved"),
      "ok",
    );
    await waitFor(
      () => acpSessionSnapshot(state).session.status === "idle",
      "ACP turn completion",
    );

    const snapshot = acpSessionSnapshot(state);
    const turn = snapshot.turns[0];
    assert.equal(turn.status, "completed");
    assert.equal(
      turn.items.some(
        (entry) => entry.type === "agentMessage" && entry.text?.includes("Hello from"),
      ),
      true,
    );
    assert.equal(
      turn.items.some(
        (entry) =>
          entry.type === "reasoning" && entry.text?.includes("Inspecting"),
      ),
      true,
    );
    const tool = turn.items.find((entry) => entry.type === "functionCall")?.tool;
    assert.equal(tool?.name, "Run fixture command");
    assert.equal(tool?.status, "completed");
    assert.equal(tool?.command, "echo acp-fixture");
    assert.equal(snapshot.usage?.used, 53_000);
    assert.equal(snapshot.usage?.size, 200_000);
    assert.equal(snapshot.usage?.steps, 1);
    assert.deepEqual(snapshot.usage?.cost, { amount: 0.045, currency: "USD" });

    const options = await setAcpConfigOption(
      userId,
      host.id,
      state.canonicalId,
      "thought_level",
      "high",
    );
    assert.equal(
      options.find((entry) => entry.id === "thought_level")?.currentValue,
      "high",
    );
  } finally {
    closeAllAcpSessions();
  }
});

test("a local Host advertises the ACP adapter without changing Codex", () => {
  const descriptor = providerCapabilityDescriptor(host, "agy");
  assert.equal(descriptor.availability, "available");
  assert.equal(descriptor.adapterMode, "acp");
  assert.equal(descriptor.capabilities.send, "supported");
  assert.equal(descriptor.capabilities.approval, "supported");
  assert.equal(descriptor.capabilities.slash, "supported");
  assert.equal(descriptor.nativeInput?.slash, "native-transcript");

  const codex = providerCapabilityDescriptor(host, "codex");
  assert.equal(codex.adapterMode, "native-structured");
});

test("ACP cancellation settles the turn and clears pending permission", async () => {
  try {
    const state = await createAcpSession(userId, host, temp, {
      command: process.execPath,
      args: [fixture],
    });
    await startAcpPrompt(
      userId,
      host.id,
      state.canonicalId,
      "Start a long fixture turn",
    );
    await waitFor(
      () => acpSessionSnapshot(state).turns[0]?.status === "running",
      "ACP running turn",
    );
    assert.deepEqual(cancelAcpPrompt(userId, host.id, state.canonicalId), { ok: true });
    await waitFor(
      () => acpSessionSnapshot(state).turns[0]?.status === "cancelled",
      "ACP cancelled turn",
    );
    await waitFor(
      () => acpSessionSnapshot(state).session.status === "idle",
      "ACP idle after cancel",
    );
    assert.equal(pendingAcpPermissionsFor(userId, host.id).length, 0);
  } finally {
    closeAllAcpSessions();
  }
});
