import assert from "node:assert/strict";
import test from "node:test";

import {
  AcpProviderError,
  AcpStdioClient,
  respondAcpPermission,
  respondAcpPermissionOption,
} from "../src/providers/acp.js";
import {
  sessions,
  sessionKey,
  type AcpSessionState,
} from "../src/providers/acp/sessionStore.js";
import type {
  AcpPermissionOptionScope,
  AcpPendingPermission,
} from "../src/providers/acp/types.js";

const USER = "acp-option-user";
const HOST = "acp-option-host";
const CANONICAL = "agy:option-session";

function fixture(options: Array<{
  optionId: string;
  name: string;
  kind: string;
  scope: AcpPermissionOptionScope;
}>, respond: () => boolean | Promise<boolean>) {
  const calls: Array<{ id: number | string; result: unknown }> = [];
  let invalidated = 0;
  const state = {
    userId: USER,
    hostId: HOST,
    hostName: "Option Host",
    acpSessionId: "option-session",
    canonicalId: CANONICAL,
    cwd: "C:\\isolated",
    title: "Option fixture",
    status: "waiting",
    createdAt: 1,
    updatedAt: 1,
    turns: [],
    currentTurnId: null,
    usage: null,
    configOptions: [],
    availableCommands: [],
    pendingPermissions: new Map<string, AcpPendingPermission>(),
    listeners: new Set<(event: string, data: unknown) => void>([
      (event) => {
        if (event === "request-invalidated") invalidated += 1;
      },
    ]),
    adapter: {
      respond(id: number | string, result: unknown): boolean | Promise<boolean> {
        calls.push({ id, result });
        return respond();
      },
    },
    turnCounter: 0,
    toolCallIds: new Set<string>(),
    error: null,
    sessionCapabilities: null,
    promptCapabilities: null,
    sharedAdapter: false,
    idleReleaseMs: 0,
    idleReleaseTimer: null,
  } as unknown as AcpSessionState;
  const pending: AcpPendingPermission = {
    requestId: "acp-permission-option",
    agentRequestId: 42,
    sessionId: "option-session",
    canonicalSessionId: CANONICAL,
    hostId: HOST,
    title: "Run isolated option",
    toolCallId: null,
    options,
    at: 1,
  };
  state.pendingPermissions.set(pending.requestId, pending);
  sessions.set(sessionKey(USER, HOST, CANONICAL), state);
  return {
    state,
    calls,
    invalidated: () => invalidated,
    cleanup() {
      sessions.delete(sessionKey(USER, HOST, CANONICAL));
    },
  };
}

test("generic ACP approval never silently selects persistent allow_always", async () => {
  const harness = fixture([
    {
      optionId: "allow-always",
      name: "Always allow",
      kind: "allow_always",
      scope: "persistent",
    },
  ], () => true);
  try {
    await assert.rejects(
      respondAcpPermission(
        USER,
        HOST,
        "acp-permission-option",
        "approved",
        CANONICAL,
      ),
      (error: unknown) =>
        error instanceof AcpProviderError && error.status === 409,
    );
    assert.equal(harness.calls.length, 0);
    assert.equal(harness.state.pendingPermissions.size, 1);

    assert.equal(
      await respondAcpPermissionOption(
        USER,
        HOST,
        "acp-permission-option",
        "allow-always",
        CANONICAL,
      ),
      "ok",
    );
    assert.deepEqual(harness.calls, [
      {
        id: 42,
        result: { outcome: { outcome: "selected", optionId: "allow-always" } },
      },
    ]);
    assert.equal(harness.state.pendingPermissions.size, 0);
    assert.equal(harness.invalidated(), 1);
  } finally {
    harness.cleanup();
  }
});

test("dead ACP stdin leaves permission pending and reports outcome_unknown", async () => {
  const harness = fixture([
    {
      optionId: "allow-once",
      name: "Allow once",
      kind: "allow_once",
      scope: "once",
    },
  ], () => false);
  try {
    assert.equal(
      await respondAcpPermissionOption(
        USER,
        HOST,
        "acp-permission-option",
        "allow-once",
        CANONICAL,
      ),
      "outcome_unknown",
    );
    assert.equal(harness.calls.length, 1);
    assert.equal(harness.state.pendingPermissions.size, 1);
    assert.equal(harness.invalidated(), 0);

    assert.equal(
      await respondAcpPermission(
        USER,
        HOST,
        "acp-permission-option",
        "approved",
        CANONICAL,
      ),
      "outcome_unknown",
    );
    assert.equal(harness.state.pendingPermissions.size, 1);
  } finally {
    harness.cleanup();
  }
});

test("permission pending state waits for async write confirmation", async () => {
  const writes: Array<(success: boolean) => void> = [];
  const harness = fixture([
    {
      optionId: "allow-once",
      name: "Allow once",
      kind: "allow_once",
      scope: "once",
    },
  ], () =>
    new Promise<boolean>((resolve) => {
      writes.push(resolve);
    }),
  );
  try {
    let settled = false;
    const failed = respondAcpPermissionOption(
      USER,
      HOST,
      "acp-permission-option",
      "allow-once",
      CANONICAL,
    ).then((outcome) => {
      settled = true;
      return outcome;
    });
    await Promise.resolve();
    assert.equal(settled, false);
    assert.equal(harness.state.pendingPermissions.size, 1);
    assert.equal(harness.invalidated(), 0);

    writes.shift()!(false);
    assert.equal(await failed, "outcome_unknown");
    assert.equal(harness.state.pendingPermissions.size, 1);
    assert.equal(harness.invalidated(), 0);

    const succeeded = respondAcpPermissionOption(
      USER,
      HOST,
      "acp-permission-option",
      "allow-once",
      CANONICAL,
    );
    await Promise.resolve();
    assert.equal(harness.state.pendingPermissions.size, 1);
    writes.shift()!(true);
    assert.equal(await succeeded, "ok");
    assert.equal(harness.state.pendingPermissions.size, 0);
    assert.equal(harness.invalidated(), 1);
  } finally {
    harness.cleanup();
  }
});

test("concurrent permission responses never dispatch a second ACP write", async () => {
  const writes: Array<(success: boolean) => void> = [];
  const harness = fixture([
    {
      optionId: "allow-once",
      name: "Allow once",
      kind: "allow_once",
      scope: "once",
    },
  ], () =>
    new Promise<boolean>((resolve) => {
      writes.push(resolve);
    }),
  );
  try {
    const first = respondAcpPermissionOption(
      USER,
      HOST,
      "acp-permission-option",
      "allow-once",
      CANONICAL,
    );
    const second = respondAcpPermissionOption(
      USER,
      HOST,
      "acp-permission-option",
      "allow-once",
      CANONICAL,
    );
    assert.equal(await second, "outcome_unknown");
    assert.equal(writes.length, 1);
    assert.equal(harness.calls.length, 1);
    assert.equal(harness.state.pendingPermissions.size, 1);

    writes.shift()!(true);
    assert.equal(await first, "ok");
    assert.equal(harness.calls.length, 1);
    assert.equal(harness.state.pendingPermissions.size, 0);
    assert.equal(harness.invalidated(), 1);
  } finally {
    harness.cleanup();
  }
});

test("closed AcpStdioClient refuses permission responses instead of silently succeeding", async () => {
  const client = new AcpStdioClient({
    host: { name: "closed fixture", kind: "local", enabled: true },
    command: process.execPath,
    args: ["-e", "setInterval(() => {}, 1000)"],
  });
  try {
    client.close();
    assert.equal(client.alive, false);
    assert.equal(await client.respond(1, { outcome: { outcome: "selected" } }), false);
    assert.equal(client.respondError(2, -32601, "closed"), false);
    assert.equal(client.notify("session/cancel", {}), false);
  } finally {
    client.close();
  }
});
