import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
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
  cancelAcpPrompt,
  closeAllAcpSessions,
  createAcpSession,
  listAcpSessionsForHost,
  startAcpPrompt,
} from "../src/providers/acp.js";
import { executeSessionInterruptInput } from "../src/mobile/composer/sessionInputApplication.js";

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
  child: ChildProcessWithoutNullStreams;
} {
  return client as unknown as {
    pending: Map<number, unknown>;
    stdoutBuffer: string;
    child: ChildProcessWithoutNullStreams;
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

test("ACP responses wait for stdin write confirmation and fail on write or transport closure", async () => {
  const createClient = (): AcpStdioClient =>
    new AcpStdioClient({
      host: { name: "local fixture", kind: "local", enabled: true },
      command: process.execPath,
      args: [fixture, "silent"],
    });

  const confirmable = createClient();
  const child = internals(confirmable).child;
  const writes: Array<{
    payload: string;
    callback: (error?: Error | null) => void;
  }> = [];
  const originalWrite = child.stdin.write;
  child.stdin.write = ((
    chunk: string,
    callback?: (error?: Error | null) => void,
  ) => {
    writes.push({ payload: chunk, callback: callback! });
    return true;
  }) as typeof child.stdin.write;
  try {
    let settled = false;
    const pending = confirmable
      .respond(1, { outcome: { outcome: "selected", optionId: "allow-once" } })
      .then((success) => {
        settled = true;
        return success;
      });
    assert.equal(writes.length, 1);
    assert.match(writes[0]!.payload, /"id":1/);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(settled, false);

    writes[0]!.callback();
    assert.equal(await pending, true);
    assert.equal(confirmable.alive, true);

    const failed = confirmable.respond(2, { outcome: { outcome: "cancelled" } });
    assert.equal(writes.length, 2);
    writes[1]!.callback(new Error("EPIPE"));
    assert.equal(await failed, false);
    assert.equal(confirmable.alive, false);
  } finally {
    child.stdin.write = originalWrite;
    confirmable.close();
  }

  const exited = createClient();
  const exitedChild = internals(exited).child;
  const originalExitWrite = exitedChild.stdin.write;
  exitedChild.stdin.write = ((_chunk: string, _callback?: () => void) =>
    true) as typeof exitedChild.stdin.write;
  try {
    const pending = exited.respond(3, { outcome: { outcome: "cancelled" } });
    exitedChild.kill();
    assert.equal(await pending, false);
    assert.equal(exited.alive, false);
  } finally {
    exitedChild.stdin.write = originalExitWrite;
    exited.close();
  }

  const closed = createClient();
  const closedChild = internals(closed).child;
  const originalClosedWrite = closedChild.stdin.write;
  closedChild.stdin.write = ((_chunk: string, _callback?: () => void) =>
    true) as typeof closedChild.stdin.write;
  try {
    const pending = closed.respond(4, { outcome: { outcome: "cancelled" } });
    closed.close();
    assert.equal(await pending, false);
    assert.equal(closed.alive, false);
  } finally {
    closedChild.stdin.write = originalClosedWrite;
    closed.close();
  }

  const unavailable = createClient();
  try {
    internals(unavailable).child.stdin.destroy();
    assert.equal(
      await unavailable.respond(5, { outcome: { outcome: "cancelled" } }),
      false,
    );
    assert.equal(unavailable.alive, false);
  } finally {
    unavailable.close();
  }
});

test("dead ACP adapter interrupt reports outcome unknown without mutating the turn", async () => {
  try {
    const state = await createAcpSession(userId, localHost, temp, launch("silent"));
    state.status = "running";
    state.currentTurnId = "turn-live";
    state.adapter.close();
    const before = {
      status: state.status,
      currentTurnId: state.currentTurnId,
      turns: state.turns.length,
      pending: state.pendingPermissions.size,
    };
    assert.deepEqual(cancelAcpPrompt(userId, localHost.id, state.canonicalId), {
      ok: false,
      outcomeUnknown: true,
    });
    assert.deepEqual(
      {
        status: state.status,
        currentTurnId: state.currentTurnId,
        turns: state.turns.length,
        pending: state.pendingPermissions.size,
      },
      before,
    );
    const result = await executeSessionInterruptInput({
      userId,
      host: localHost,
      target: {
        provider: "agy",
        nativeId: state.acpSessionId,
        threadId: `agy:${state.acpSessionId}`,
      },
      body: {},
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.status, 502);
      assert.equal(result.code, "operation_outcome_unknown");
      assert.equal(result.protocolCode, "operation_outcome_unknown");
    }
  } finally {
    closeAllAcpSessions();
  }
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
