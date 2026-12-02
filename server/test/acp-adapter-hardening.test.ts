import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import type { HostRow } from "../src/db.js";
import {
  AcpProviderError,
  AcpStdioClient,
  acpSessionSnapshot,
  closeAllAcpSessions,
  createAcpSession,
  listAcpSessionsForHost,
  startAcpPrompt,
} from "../src/providers/acp.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.resolve(here, "../../scripts/fixtures/acp/hardening-fixture.mjs");
const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "acp-hardening-"));

after(async () => {
  closeAllAcpSessions();
  const target = await realpath(temp);
  assert.equal(path.dirname(target), tempBase);
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const userId = "acp-hardening-user";
const localHost: HostRow = {
  id: "acp-hardening-local",
  userId,
  config: {
    name: "ACP hardening fixture host",
    kind: "local",
    agyBin: process.execPath,
    enabled: true,
  },
  createdAt: 0,
  updatedAt: 0,
};

function launch(mode: string): { command: string; args: string[] } {
  return { command: process.execPath, args: [fixture, mode] };
}

function internals(client: AcpStdioClient): {
  pending: Map<number, unknown>;
  stdoutBuffer: string;
  child: { exitCode: number | null; signalCode: NodeJS.Signals | null };
} {
  return client as unknown as {
    pending: Map<number, unknown>;
    stdoutBuffer: string;
    child: { exitCode: number | null; signalCode: NodeJS.Signals | null };
  };
}

function expectAcpUpstreamFailure(error: unknown): boolean {
  assert.ok(error instanceof AcpProviderError);
  const failure = error as AcpProviderError;
  assert.equal(failure.status, 502);
  assert.equal(failure.code, "upstream_failed");
  assert.match(failure.message, /failed to start/i);
  return true;
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test("non-JSON stdout fails closed and rejects every pending request", async () => {
  const client = new AcpStdioClient({
    host: { name: "local fixture", kind: "local", enabled: true },
    command: process.execPath,
    args: [fixture, "non-json"],
  });
  try {
    const initialize = client.request("initialize", {}, 5_000);
    const second = client.request("session/new", { cwd: temp, mcpServers: [] }, 5_000);
    await assert.rejects(initialize, /non-JSON/);
    await assert.rejects(second, /non-JSON/);
    assert.equal(client.alive, false);
    assert.equal(internals(client).pending.size, 0);
    await waitFor(
      () =>
        internals(client).child.exitCode !== null ||
        internals(client).child.signalCode !== null,
      "non-JSON child termination",
      2_000,
    );
    await assert.rejects(client.request("initialize", {}, 1_000), /non-JSON/);
  } finally {
    client.close();
  }
});

test("oversized stdout line fails closed without retaining the buffer", async () => {
  const client = new AcpStdioClient({
    host: { name: "local fixture", kind: "local", enabled: true },
    command: process.execPath,
    args: [fixture, "oversize"],
  });
  try {
    await assert.rejects(
      client.request("initialize", {}, 8_000),
      /bounded line size/,
    );
    assert.equal(client.alive, false);
    assert.equal(internals(client).pending.size, 0);
    assert.equal(internals(client).stdoutBuffer.length, 0);
    await waitFor(
      () =>
        internals(client).child.exitCode !== null ||
        internals(client).child.signalCode !== null,
      "oversized child termination",
      2_000,
    );
  } finally {
    client.close();
  }
});

test("valid JSON that is not an object fails closed instead of crashing", async () => {
  const client = new AcpStdioClient({
    host: { name: "local fixture", kind: "local", enabled: true },
    command: process.execPath,
    args: [fixture, "null-line"],
  });
  try {
    await assert.rejects(
      client.request("initialize", {}, 5_000),
      /non-object JSON-RPC message/,
    );
    assert.equal(client.alive, false);
    assert.equal(internals(client).pending.size, 0);
  } finally {
    client.close();
  }
});

test("request timeout settles once and leaves no pending entry behind", async () => {
  const client = new AcpStdioClient({
    host: { name: "local fixture", kind: "local", enabled: true },
    command: process.execPath,
    args: [fixture, "late"],
  });
  try {
    await client.request("initialize", {}, 5_000);
    let settlements = 0;
    const timed = client
      .request("session/prompt", {}, 80)
      .finally(() => {
        settlements += 1;
      });
    await assert.rejects(timed, /timed out: session\/prompt/);
    assert.equal(settlements, 1);
    assert.equal(internals(client).pending.size, 0);

    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(settlements, 1);
    assert.equal(client.alive, true);
    assert.equal(internals(client).pending.size, 0);
  } finally {
    client.close();
  }
});

test("missing local binary yields a 502 upstream_failed and registers no session", async () => {
  const missing = path.join(temp, "missing-agy-binary");
  try {
    await assert.rejects(
      createAcpSession(userId, localHost, temp, { command: missing, args: [] }),
      expectAcpUpstreamFailure,
    );
    assert.equal(listAcpSessionsForHost(userId, localHost.id).length, 0);
  } finally {
    closeAllAcpSessions();
  }
});

test("invalid SSH target is an upstream failure, not a session", async () => {
  const sshHost: HostRow = {
    id: "acp-hardening-ssh-invalid",
    userId,
    config: {
      name: "ACP hardening SSH host",
      kind: "ssh",
      enabled: true,
    },
    createdAt: 0,
    updatedAt: 0,
  };
  try {
    await assert.rejects(
      createAcpSession(userId, sshHost, temp, launch("silent")),
      expectAcpUpstreamFailure,
    );
    assert.equal(listAcpSessionsForHost(userId, sshHost.id).length, 0);
  } finally {
    closeAllAcpSessions();
  }
});

test("SSH transport spawn failure rejects instead of reporting a live session", async () => {
  const emptyPath = path.join(temp, "empty-path");
  await mkdir(emptyPath, { recursive: true });
  const client = new AcpStdioClient({
    host: {
      name: "ACP hardening SSH host",
      kind: "ssh",
      sshTarget: "hardening.fixture.invalid",
      enabled: true,
    },
    command: "agy",
    args: ["acp"],
    env: { PATH: emptyPath },
  });
  try {
    await assert.rejects(
      client.request("initialize", {}, 8_000),
      /ENOENT|spawn|not found/i,
    );
    assert.equal(client.alive, false);
  } finally {
    client.close();
  }
});

test("close rejects pending requests and is idempotent", async () => {
  const client = new AcpStdioClient({
    host: { name: "local fixture", kind: "local", enabled: true },
    command: process.execPath,
    args: [fixture, "silent"],
  });
  await client.request("initialize", {}, 5_000);
  const pending = client.request("session/prompt", { sessionId: "silent" }, 60_000);
  client.close();
  await assert.rejects(pending, /ACP connection closed/);
  assert.equal(client.alive, false);
  assert.equal(internals(client).pending.size, 0);
  client.close();
  assert.equal(client.alive, false);
});

test("malformed session, tool and usage updates are ignored or bounded", async () => {
  try {
    const state = await createAcpSession(userId, localHost, temp, launch("malformed"));
    await startAcpPrompt(
      userId,
      localHost.id,
      state.canonicalId,
      "send malformed updates",
    );
    await waitFor(
      () => acpSessionSnapshot(state).session.status === "idle",
      "malformed prompt completion",
    );

    const snapshot = acpSessionSnapshot(state);
    const turn = snapshot.turns[0];
    assert.equal(turn?.status, "completed");
    const items = turn?.items ?? [];
    assert.equal(items.some((item) => item.type === "functionCall"), false);
    assert.equal(
      items.some((item) => item.text?.includes("FOREIGN SESSION UPDATE")),
      false,
    );

    const big = items.find(
      (item) => item.type === "agentMessage" && item.text?.startsWith("z"),
    );
    const bigText = big?.text ?? "";
    assert.ok(bigText.endsWith("[truncated]"));
    assert.ok(bigText.length <= 16_000 + "\n[truncated]".length);

    assert.equal(snapshot.usage?.used, null);
    assert.equal(snapshot.usage?.size, null);
    assert.equal(snapshot.usage?.cost, null);
    assert.equal(snapshot.usage?.steps, 0);
    assert.equal(snapshot.availableCommands.length, 64);
    assert.equal(
      snapshot.configOptions.find((option) => option.id === "thought_level")
        ?.currentValue,
      "medium",
    );
    assert.equal(state.adapter.alive, true);
  } finally {
    closeAllAcpSessions();
  }
});
