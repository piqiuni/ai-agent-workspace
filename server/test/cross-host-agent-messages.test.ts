import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "cross-host-agent-messages-"));
process.env.CODEX_HUB_DATA = temp;
process.env.CODEX_HUB_SECRET = "cross-host-agent-message-test-secret";
process.env.CODEX_HUB_INIT_TIMEOUT_MS = "200";

const {
  beginAgentMessage,
  createUser,
  db,
  getAgentMessage,
  getAgentMessageGeneration,
  insertHost,
  issueAgentMessageGeneration,
  listAgentMessageEvents,
  updateHost,
} = await import("../src/db.js");
const { createSessionToken } = await import("../src/auth.js");
const {
  codexInputPermission,
  registerManagedCodexInput,
} = await import("../src/codexInput.js");
const {
  effectiveCodexInputPermission,
} = await import("../src/mobile/composer/sessionInputPermission.js");
const {
  AgentMessageError,
  agentMessageEventId,
} = await import("../src/agentMessages/contracts.js");
const {
  clearActiveAgentMessagesForTests,
  getAgentMessageEvents,
  submitAgentMessage,
} = await import("../src/agentMessages/service.js");
const {
  clearAgentMessageTrackersForTests,
} = await import("../src/agentMessages/tracker.js");
const {
  resolveAgentMessageTarget,
  supplementalManagedCodexTargets,
} = await import("../src/agentMessages/targets.js");
const {
  createAgentMessagesRouter,
} = await import("../src/routes/agentMessages.js");

test.after(async () => {
  clearAgentMessageTrackersForTests();
  clearActiveAgentMessagesForTests();
  db.close();
  const target = await realpath(temp);
  assert.equal(path.dirname(target), tempBase);
  assert.match(path.basename(target), /^cross-host-agent-messages-/);
  await rm(target, { recursive: true, force: true });
});

function id(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

function messageId(): string {
  return crypto.randomUUID();
}

interface ObservedListener {
  (event: Record<string, unknown>): void;
}

function fakeConnection(epoch: string) {
  const listeners = new Set<ObservedListener>();
  const turnPages: Array<{
    data: Record<string, unknown>[];
    nextCursor: string | null;
  }> = [];
  return {
    connectionEpoch: epoch,
    connected: true,
    turns: [] as Record<string, unknown>[],
    turnPages,
    async request<T>(method: string, params?: Record<string, unknown>): Promise<T> {
      if (method !== "thread/turns/list") {
        throw new Error(`unexpected method: ${method}`);
      }
      if (turnPages.length > 0) {
        const cursor = typeof params?.cursor === "string" ? params.cursor : null;
        const index = cursor === null ? 0 : Number(cursor.replace(/^page-/, ""));
        const page = turnPages[index];
        if (page) return { data: page.data, nextCursor: page.nextCursor } as T;
      }
      return {
        data: [...this.turns],
        nextCursor: null,
        backwardsCursor: null,
      } as T;
    },
    async ensureConnected() {
      return this;
    },
    subscribeObservedWithReplay(
      _cursor: string | null,
      listener: ObservedListener,
    ) {
      listeners.add(listener);
      return {
        unsubscribe: () => listeners.delete(listener),
        replay: {
          status: "initial",
          reason: null,
          cursor: "fixture:0",
          events: [],
        },
      };
    },
    emit(event: Record<string, unknown>) {
      for (const listener of listeners) listener(event);
    },
    listenerCount: () => listeners.size,
  };
}

function correlatedTurn(
  turnId: string,
  clientId: string,
  options: {
    text?: string | null;
    status?: string;
    itemsView?: "summary" | "full";
    includeInput?: boolean;
  } = {},
): Record<string, unknown> {
  const items: Record<string, unknown>[] = [];
  if (options.includeInput !== false) {
    items.push({
      type: "userMessage",
      id: `user-${turnId}`,
      clientId,
      clientUserMessageId: clientId,
      content: [{ type: "text", text: "fixture input" }],
    });
  }
  if (options.text) {
    items.push({
      type: "agentMessage",
      id: `agent-${turnId}`,
      text: options.text,
    });
  }
  return {
    id: turnId,
    status: options.status ?? "completed",
    itemsView: options.itemsView ?? "full",
    items,
    error: null,
    startedAt: 1_800_000_000,
    completedAt: 1_800_000_002,
    durationMs: 2_000,
  };
}

function observedEvent(
  method: "turn/started" | "turn/completed",
  turnId: string,
  status: "started" | "completed" | "failed",
  threadId: string,
) {
  return {
    protocol: "codex-app-server.v2",
    kind: "turn",
    method,
    threadId,
    turnId,
    itemId: null,
    status,
    itemType: null,
    errorCode: null,
    error: null,
    at: Date.now(),
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(predicate(), true, "condition did not settle before deadline");
}

function fixture() {
  const userId = id("user");
  createUser({
    id: userId,
    username: userId,
    passwordHash: "fixture",
    role: "member",
  });
  const host = insertHost(userId, id("host"), {
    name: "remote-agent-host",
    kind: "ws",
    wsUrl: "ws://127.0.0.1:1",
  });
  const providerInstanceId = "default";
  const sessionId = `session-${crypto.randomUUID()}`;
  const generation = issueAgentMessageGeneration({
    userId,
    hostId: host.id,
    providerId: "codex",
    providerInstanceId,
    sessionId,
    hostUpdatedAt: host.updatedAt,
  }).row;
  return {
    userId,
    host,
    target: {
      userId,
      hostId: host.id,
      providerId: "codex" as const,
      providerInstanceId,
      sessionId,
      agentGeneration: generation.id,
    },
  };
}

async function withHttp(
  runtime: Parameters<typeof createAgentMessagesRouter>[0],
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use("/api/agent-messages", createAgentMessagesRouter(runtime));
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("HTTP fixture has no port");
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => error ? reject(error) : resolve()),
    );
  }
}

function authHeaders(userId: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Cookie: `ch_session=${createSessionToken(userId)}`,
  };
}

test("message API exposes live discovery separately from read-only @host context", async () => {
  const base = fixture();
  const runtime = {
    async listTargets() {
      return {
        channel: "live-agent-message" as const,
        readOnlyContextMention: {
          channel: "read-only-context" as const,
          syntax: "@host:<name>" as const,
          readOnly: true as const,
        },
        targets: [{
          identity: base.target,
          title: "Remote agent",
          status: "idle",
          hostName: base.host.config.name,
          channel: "live-agent-message" as const,
        }],
        warnings: [],
        nextCursor: null,
      };
    },
  };
  await withHttp(runtime, async (url) => {
    const response = await fetch(`${url}/api/agent-messages/targets`, {
      headers: { Cookie: authHeaders(base.userId).Cookie },
    });
    assert.equal(response.status, 200);
    const body = await response.json() as Record<string, unknown>;
    assert.equal(body.channel, "live-agent-message");
    assert.equal(
      (body.readOnlyContextMention as { channel?: string }).channel,
      "read-only-context",
    );
    assert.equal(
      (body.readOnlyContextMention as { readOnly?: boolean }).readOnly,
      true,
    );
    assert.equal(
      ((body.targets as Array<{ identity: { agentGeneration: string } }>)[0])
        .identity.agentGeneration,
      base.target.agentGeneration,
    );
  });
});

test("new managed Codex threads are message targets before rollout discovery", async () => {
  const base = fixture();
  registerManagedCodexInput(base.host, base.target.sessionId, "workspace");
  const requests: Array<{ method: string; threadId: unknown }> = [];
  const targets = await supplementalManagedCodexTargets({
    userId: base.userId,
    host: base.host,
    providerId: "codex",
    workspaces: [],
    discoveredNativeIds: new Set(),
    connection: {
      async request<T>(method: string, params?: unknown): Promise<T> {
        const threadId = (params as { threadId?: unknown } | undefined)?.threadId;
        requests.push({ method, threadId });
        return {
          thread: {
            id: base.target.sessionId,
            name: "Fresh managed thread",
            cwd: "/remote/workspace",
            status: { type: "idle" },
            updatedAt: 1_800_000_000,
          },
        } as T;
      },
    },
  });
  assert.deepEqual(requests, [{
    method: "thread/read",
    threadId: base.target.sessionId,
  }]);
  assert.equal(targets.length, 1);
  assert.equal(targets[0].identity.sessionId, base.target.sessionId);
  assert.equal(targets[0].title, "Fresh managed thread");
  assert.equal(targets[0].status, "idle");
});

test("queue receipt is idempotent and never claims turn completion", async () => {
  const base = fixture();
  const connection = fakeConnection("epoch-queue");
  registerManagedCodexInput(
    base.host,
    base.target.sessionId,
    "workspace",
  );
  let sends = 0;
  const runtime = {
    async resolveTarget() {
      return {
        host: base.host,
        connectionEpoch: connection.connectionEpoch,
        connection: connection as never,
        target: {
          identity: base.target,
          title: "Remote agent",
          status: "running",
          hostName: base.host.config.name,
          nativeId: base.target.sessionId,
          cwd: "C:\\remote\\workspace",
        },
      };
    },
    async sendMessage(request: {
      clientMessageId?: string;
      beforeWrite?: () => void;
      body: Record<string, unknown>;
    }) {
      sends += 1;
      assert.equal(request.clientMessageId, body.messageId);
      assert.equal(typeof request.beforeWrite, "function");
      assert.equal(request.body.permission, "readonly");
      assert.equal(request.body.persistPermission, false);
      const effective = effectiveCodexInputPermission({
        host: base.host,
        threadId: base.target.sessionId,
        requested: request.body.permission,
        persist: request.body.persistPermission !== false,
        runtimeDefault: "workspace",
      });
      assert.equal(effective, "readonly");
      return {
        ok: true as const,
        payload: { ok: true, mode: "queue", queued: true, turnId: "turn-active" },
      };
    },
    tracking: {
      connection: connection as never,
      async readFinalActivity() {
        return {
          state: "available" as const,
          turnId: "turn-next",
          text: "finished",
          truncated: false,
          observedAtClientMs: Date.now(),
        };
      },
    },
  };
  const body = {
    messageId: messageId(),
    target: base.target,
    mode: "queue",
    text: "continue with the checks",
  };
  const first = await submitAgentMessage(base.userId, body, runtime as never);
  assert.equal(first.replayed, false);
  assert.equal(
    codexInputPermission(base.host, base.target.sessionId),
    "workspace",
  );
  assert.equal(first.record.receipt.state, "queued");
  assert.equal(first.record.settlement.state, null);
  assert.equal(first.record.settlement.turnId, null);
  const second = await submitAgentMessage(base.userId, body, runtime as never);
  assert.equal(second.replayed, true);
  assert.equal(second.record.receipt.state, "queued");
  assert.equal(sends, 1);
  await assert.rejects(
    submitAgentMessage(base.userId, { ...body, text: "different prompt" }, runtime as never),
    (error: unknown) =>
      error instanceof AgentMessageError && error.code === "message_id_conflict",
  );
  assert.equal(sends, 1);
});

test("each queued message settles only from the turn containing its clientUserMessageId", async () => {
  const base = fixture();
  const connection = fakeConnection("epoch-queue-binding");
  const runtime = {
    async resolveTarget() {
      return {
        host: base.host,
        connectionEpoch: connection.connectionEpoch,
        connection: connection as never,
        target: {
          identity: base.target,
          title: "Queued target",
          status: "running",
          hostName: base.host.config.name,
          nativeId: base.target.sessionId,
          cwd: null,
        },
      };
    },
    async sendMessage() {
      return {
        ok: true as const,
        payload: {
          ok: true,
          mode: "queue",
          queued: true,
          turnId: "turn-active",
        },
      };
    },
    tracking: {
      connection: connection as never,
      finalActivityRetryBaseMs: 10,
      finalActivityMaxRetries: 3,
      async readFinalActivity(
        _connection: unknown,
        _message: unknown,
        turnId: string,
      ) {
        return {
          state: "available" as const,
          turnId,
          text: `final:${turnId}`,
          truncated: false,
          observedAtClientMs: Date.now(),
        };
      },
    },
  };
  const firstId = messageId();
  const secondId = messageId();
  for (const [index, id] of [firstId, secondId].entries()) {
    await submitAgentMessage(base.userId, {
      messageId: id,
      target: base.target,
      mode: "queue",
      text: `queued-${index + 1}`,
    }, runtime as never);
  }

  connection.turns = [
    correlatedTurn("turn-B", firstId, { text: "first final" }),
  ];
  connection.emit(
    observedEvent("turn/completed", "turn-B", "completed", base.target.sessionId),
  );
  await waitFor(() =>
    getAgentMessage(base.userId, firstId)?.settlementState === "completed",
  );
  assert.equal(getAgentMessage(base.userId, secondId)?.settlementState, null);
  assert.equal(
    getAgentMessage(base.userId, secondId)?.finalActivity,
    null,
  );

  connection.turns = [
    correlatedTurn("turn-C", secondId, { text: "second final" }),
  ];
  connection.emit(
    observedEvent("turn/completed", "turn-C", "completed", base.target.sessionId),
  );
  await waitFor(() =>
    getAgentMessage(base.userId, secondId)?.settlementState === "completed",
  );
  assert.equal(getAgentMessage(base.userId, firstId)?.turnId, "turn-B");
  assert.equal(getAgentMessage(base.userId, secondId)?.turnId, "turn-C");
});

test("final activity stays retryable until full turn evidence is available", async () => {
  const base = fixture();
  const connection = fakeConnection("epoch-final-activity");
  const messageIdOne = messageId();
  const emptyId = messageId();
  const runtime = {
    async resolveTarget() {
      return {
        host: base.host,
        connectionEpoch: connection.connectionEpoch,
        connection: connection as never,
        target: {
          identity: base.target,
          title: "Activity target",
          status: "idle",
          hostName: base.host.config.name,
          nativeId: base.target.sessionId,
          cwd: null,
        },
      };
    },
    async sendMessage(request: { clientMessageId?: string }) {
      return {
        ok: true as const,
        payload: {
          ok: true,
          mode: "start",
          turnId: request.clientMessageId === messageIdOne ? "turn-summary" : "turn-empty",
        },
      };
    },
    tracking: {
      connection: connection as never,
      finalActivityRetryBaseMs: 10,
      finalActivityMaxRetries: 4,
    },
  };
  connection.turns = [
    correlatedTurn("turn-summary", messageIdOne, {
      itemsView: "summary",
    }),
  ];
  await submitAgentMessage(base.userId, {
    messageId: messageIdOne,
    target: base.target,
    mode: "queue",
    text: "wait for full activity",
  }, runtime as never);
  connection.emit(
    observedEvent("turn/completed", "turn-summary", "completed", base.target.sessionId),
  );
  await waitFor(() =>
    getAgentMessage(base.userId, messageIdOne)?.settlementState === "completed",
  );
  assert.equal(
    getAgentMessage(base.userId, messageIdOne)?.finalActivity?.state,
    "pending",
  );
  const pendingSnapshot = await getAgentMessageEvents(base.userId, messageIdOne, {
    cursor: 0,
  });
  assert.equal(pendingSnapshot.terminal, false);

  connection.turns = [
    correlatedTurn("turn-summary", messageIdOne, {
      itemsView: "full",
      text: "activity after retry",
    }),
  ];
  await waitFor(() =>
    getAgentMessage(base.userId, messageIdOne)?.finalActivity?.state === "available",
  );
  assert.equal(
    getAgentMessage(base.userId, messageIdOne)?.finalActivity?.text,
    "activity after retry",
  );

  connection.turns = [
    correlatedTurn("turn-empty", emptyId, { itemsView: "full" }),
  ];
  await submitAgentMessage(base.userId, {
    messageId: emptyId,
    target: base.target,
    mode: "queue",
    text: "prove empty final activity",
  }, runtime as never);
  connection.emit(
    observedEvent("turn/completed", "turn-empty", "completed", base.target.sessionId),
  );
  await waitFor(() =>
    getAgentMessage(base.userId, emptyId)?.settlementState === "completed",
  );
  assert.equal(
    getAgentMessage(base.userId, emptyId)?.finalActivity?.state,
    "unavailable",
  );
});

test("steer and interrupt acknowledgements stay separate from future settlement", async () => {
  const base = fixture();
  const connection = fakeConnection("epoch-steer");
  const baseRuntime = {
    async resolveTarget() {
      return {
        host: base.host,
        connectionEpoch: connection.connectionEpoch,
        connection: connection as never,
        target: {
          identity: base.target,
          title: "Remote agent",
          status: "running",
          hostName: base.host.config.name,
          nativeId: base.target.sessionId,
          cwd: null,
        },
      };
    },
    tracking: {
      connection: connection as never,
      async readFinalActivity() {
        return {
          state: "unavailable" as const,
          turnId: "turn-active",
          text: null,
          truncated: false,
          observedAtClientMs: Date.now(),
        };
      },
    },
  };
  const steered = await submitAgentMessage(
    base.userId,
    {
      messageId: messageId(),
      target: base.target,
      mode: "steer",
      text: "steer now",
    },
    {
      ...baseRuntime,
      async sendMessage() {
        return {
          ok: true as const,
          payload: { ok: true, mode: "steer", turnId: "turn-active" },
        };
      },
    } as never,
  );
  assert.equal(steered.record.receipt.state, "steered");
  assert.equal(steered.record.settlement.state, null);

  const interrupts: string[] = [];
  const interrupted = await submitAgentMessage(
    base.userId,
    {
      messageId: messageId(),
      target: base.target,
      mode: "interrupt",
      text: "stop and use this instead",
    },
    {
      ...baseRuntime,
      async interrupt() {
        interrupts.push("called");
        return {
          ok: true as const,
          payload: { ok: true, turnId: "turn-old" },
        };
      },
      async sendMessage() {
        return {
          ok: true as const,
          payload: { ok: true, mode: "queue", queued: true, turnId: "turn-old" },
        };
      },
    } as never,
  );
  assert.deepEqual(interrupts, ["called"]);
  assert.equal(interrupted.record.receipt.state, "interrupted");
  assert.equal(interrupted.record.settlement.state, null);
  assert.equal(interrupted.record.settlement.turnId, null);
});

test("offline, retired-generation, and permission failures are stable and pre-write", async () => {
  const base = fixture();
  const offlineId = messageId();
  await assert.rejects(
    submitAgentMessage(base.userId, {
      messageId: offlineId,
      target: base.target,
      mode: "queue",
      text: "offline target",
    }, {
      async resolveTarget() {
        throw new AgentMessageError(409, "target_offline", "target Host is offline");
      },
    } as never),
    (error: unknown) =>
      error instanceof AgentMessageError && error.code === "target_offline",
  );
  assert.equal(getAgentMessage(base.userId, offlineId), null);

  const wrongGeneration = {
    ...base.target,
    agentGeneration: "agent-generation:v1:missing",
  };
  const retiredId = messageId();
  await assert.rejects(
    submitAgentMessage(base.userId, {
      messageId: retiredId,
      target: wrongGeneration,
      mode: "queue",
      text: "retired generation",
    }, {
      async resolveTarget() {
        throw new AgentMessageError(
          409,
          "agent_generation_retired",
          "target agent generation is retired",
        );
      },
    } as never),
    (error: unknown) =>
      error instanceof AgentMessageError && error.code === "agent_generation_retired",
  );
  assert.equal(getAgentMessage(base.userId, retiredId), null);

  const permissionId = messageId();
  await assert.rejects(
    submitAgentMessage(base.userId, {
      messageId: permissionId,
      target: base.target,
      mode: "queue",
      text: "permission blocked",
    }, {
      async resolveTarget() {
        return {
          host: base.host,
          connectionEpoch: "epoch-permission",
          connection: null,
          target: {
            identity: base.target,
            title: "Remote agent",
            status: "idle",
            hostName: base.host.config.name,
            nativeId: base.target.sessionId,
            cwd: null,
          },
        };
      },
      async sendMessage() {
        return {
          ok: false as const,
          status: 409,
          code: "codex_command_runner_unavailable",
          error: "runner unavailable",
        };
      },
    } as never),
    (error: unknown) =>
      error instanceof AgentMessageError && error.code === "permission_blocked",
  );
  assert.equal(getAgentMessage(base.userId, permissionId), null);
  const wideningId = messageId();
  await assert.rejects(
    submitAgentMessage(base.userId, {
      messageId: wideningId,
      target: base.target,
      mode: "queue",
      text: "try to widen",
      permission: "full",
    }),
    (error: unknown) =>
      error instanceof AgentMessageError && error.code === "permission_widening_forbidden",
  );
  assert.equal(getAgentMessage(base.userId, wideningId), null);
});

test("write-boundary lease rejects a Host revision change before Provider dispatch", async () => {
  const base = fixture();
  let providerWrites = 0;
  const id = messageId();
  await assert.rejects(
    submitAgentMessage(base.userId, {
      messageId: id,
      target: base.target,
      mode: "queue",
      text: "must not cross a retired Host revision",
    }, {
      async resolveTarget() {
        return {
          host: base.host,
          connectionEpoch: "epoch-before-replacement",
          connection: null,
          target: {
            identity: base.target,
            title: "Target",
            status: "idle",
            hostName: base.host.config.name,
            nativeId: base.target.sessionId,
            cwd: null,
          },
        };
      },
      async sendMessage(request: { beforeWrite?: () => void }) {
        updateHost(base.userId, base.host.id, {
          ...base.host.config,
          enabled: false,
        });
        request.beforeWrite?.();
        providerWrites += 1;
        return {
          ok: true as const,
          payload: { ok: true, mode: "start", turnId: "must-not-run" },
        };
      },
    } as never),
    (error: unknown) =>
      error instanceof AgentMessageError
      && error.code === "agent_target_changed",
  );
  assert.equal(providerWrites, 0);
  assert.equal(getAgentMessage(base.userId, id), null);
});

test("target generations survive reconnect but retire on Host replacement", async () => {
  const base = fixture();
  const stable = issueAgentMessageGeneration({
    userId: base.userId,
    hostId: base.host.id,
    providerId: "codex",
    providerInstanceId: base.target.providerInstanceId,
    sessionId: base.target.sessionId,
    hostUpdatedAt: base.host.updatedAt,
  });
  assert.equal(stable.row.id, base.target.agentGeneration);
  assert.equal(stable.rotated, false);

  const replaced = issueAgentMessageGeneration({
    userId: base.userId,
    hostId: base.host.id,
    providerId: "codex",
    providerInstanceId: base.target.providerInstanceId,
    sessionId: base.target.sessionId,
    hostUpdatedAt: base.host.updatedAt + 1,
  });
  assert.notEqual(replaced.row.id, base.target.agentGeneration);
  assert.equal(replaced.rotated, true);
  assert.notEqual(
    getAgentMessageGeneration(base.userId, base.target.agentGeneration)?.retiredAt,
    null,
  );
  await assert.rejects(
    resolveAgentMessageTarget(base.userId, base.target),
    (error: unknown) =>
      error instanceof AgentMessageError && error.code === "agent_generation_retired",
  );

  updateHost(base.userId, base.host.id, { ...base.host.config, enabled: false });
  await assert.rejects(
    resolveAgentMessageTarget(base.userId, {
      ...base.target,
      agentGeneration: replaced.row.id,
    }),
    (error: unknown) =>
      error instanceof AgentMessageError && error.code === "host_disabled",
  );
});

test("equal client message UUIDs produce user-scoped durable event identities", () => {
  const first = fixture();
  const second = fixture();
  const sharedMessageId = messageId();
  const firstResult = beginAgentMessage({
    userId: first.userId,
    messageId: sharedMessageId,
    requestDigest: "first-user-digest",
    hostId: first.host.id,
    providerId: "codex",
    providerInstanceId: "default",
    sessionId: first.target.sessionId,
    agentGeneration: first.target.agentGeneration,
    mode: "queue",
  });
  const secondResult = beginAgentMessage({
    userId: second.userId,
    messageId: sharedMessageId,
    requestDigest: "second-user-digest",
    hostId: second.host.id,
    providerId: "codex",
    providerInstanceId: "default",
    sessionId: second.target.sessionId,
    agentGeneration: second.target.agentGeneration,
    mode: "queue",
  });
  assert.equal(firstResult.state, "created");
  assert.equal(secondResult.state, "created");
  assert.equal(firstResult.event?.eventId, secondResult.event?.eventId);
  assert.equal(listAgentMessageEvents(first.userId, sharedMessageId, 0).length, 1);
  assert.equal(listAgentMessageEvents(second.userId, sharedMessageId, 0).length, 1);
});

test("HTTP delivery replays identically, fences epochs, and streams settlement", async () => {
  const base = fixture();
  const connection = fakeConnection("epoch-http");
  let sendCalls = 0;
  const targetResponse = {
    channel: "live-agent-message" as const,
    readOnlyContextMention: {
      channel: "read-only-context" as const,
      syntax: "@host:<name>" as const,
      readOnly: true as const,
    },
    targets: [{
      identity: base.target,
      title: "Remote agent",
      status: "idle",
      hostName: base.host.config.name,
      channel: "live-agent-message" as const,
    }],
    warnings: [],
    nextCursor: null,
  };
  const runtime = {
    async listTargets() {
      return targetResponse;
    },
    async resolveTarget() {
      return {
        host: base.host,
        connectionEpoch: connection.connectionEpoch,
        connection: connection as never,
        target: {
          identity: base.target,
          title: "Remote agent",
          status: "idle",
          hostName: base.host.config.name,
          nativeId: base.target.sessionId,
          cwd: null,
        },
      };
    },
    async sendMessage() {
      sendCalls += 1;
      return {
        ok: true as const,
        payload: { ok: true, mode: "start", turnId: "turn-http" },
      };
    },
    tracking: {
      connection: connection as never,
      async readFinalActivity() {
        return {
          state: "available" as const,
          turnId: "turn-http",
          text: "HTTP final activity",
          truncated: false,
          observedAtClientMs: Date.now(),
        };
      },
    },
  };
  const msgId = messageId();
  connection.turns = [
    correlatedTurn("turn-http", msgId, { text: "HTTP final activity" }),
  ];
  const body = {
    messageId: msgId,
    target: base.target,
    mode: "queue",
    text: "run over HTTP",
  };
  await withHttp(runtime, async (url) => {
    const headers = authHeaders(base.userId);
    const first = await fetch(`${url}/api/agent-messages`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    assert.equal(first.status, 202);
    const firstBody = await first.json() as {
      message: { receipt: { state: string }; settlement: { state: string | null } };
    };
    assert.equal(firstBody.message.receipt.state, "dispatched");
    assert.equal(firstBody.message.settlement.state, null);

    const replay = await fetch(`${url}/api/agent-messages`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    assert.equal(replay.status, 200);
    const replayBody = await replay.json() as { replayed?: boolean; message: { identity: { messageId: string } } };
    assert.equal(replayBody.replayed, true);
    assert.equal(replayBody.message.identity.messageId, msgId);
    assert.equal(sendCalls, 1);

    const mismatch = await fetch(
      `${url}/api/agent-messages/${encodeURIComponent(msgId)}/events?cursor=0&connectionEpoch=wrong`,
      { headers: { Cookie: headers.Cookie } },
    );
    assert.equal(mismatch.status, 409);
    assert.equal(
      (await mismatch.json() as { code?: string }).code,
      "connection_epoch_mismatch",
    );
    const ahead = await fetch(
      `${url}/api/agent-messages/${encodeURIComponent(msgId)}/events?cursor=999`,
      { headers: { Cookie: headers.Cookie } },
    );
    assert.equal(ahead.status, 409);
    assert.equal(
      (await ahead.json() as { code?: string }).code,
      "cursor_ahead",
    );

    const abort = new AbortController();
    const streamResponse = await fetch(
      `${url}/api/agent-messages/${encodeURIComponent(msgId)}/events?follow=1&cursor=0&connectionEpoch=${connection.connectionEpoch}`,
      { headers: { Cookie: headers.Cookie }, signal: abort.signal },
    );
    assert.equal(streamResponse.status, 200);
    const reader = streamResponse.body!.getReader();
    const decoder = new TextDecoder();
    let streamed = "";
    const readUntil = (needle: string) => (async () => {
      const deadline = Date.now() + 2_000;
      while (!streamed.includes(needle) && Date.now() < deadline) {
        const { done, value } = await reader.read();
        if (done) break;
        streamed += decoder.decode(value, { stream: true });
      }
      assert.equal(streamed.includes(needle), true, `SSE did not include ${needle}`);
    })();
    const reading = readUntil("settlement.completed");
    await new Promise((resolve) => setTimeout(resolve, 20));
    connection.connectionEpoch = "epoch-http-reconnected";
    connection.emit(
      observedEvent("turn/started", "turn-http", "started", base.target.sessionId),
    );
    connection.emit(
      observedEvent("turn/completed", "turn-http", "completed", base.target.sessionId),
    );
    await reading;
    await waitFor(() =>
      getAgentMessage(base.userId, msgId)?.settlementState === "completed",
    );

    const finalResponse = await fetch(
      `${url}/api/agent-messages/${encodeURIComponent(msgId)}`,
      { headers: { Cookie: headers.Cookie } },
    );
    const finalBody = await finalResponse.json() as {
      message: {
        receipt: { state: string };
        settlement: { state: string; finalActivity: { text: string } };
      };
    };
    assert.equal(finalBody.message.receipt.state, "delivered");
    assert.equal(finalBody.message.receipt.connectionEpoch, "epoch-http");
    assert.equal(finalBody.message.settlement.state, "completed");
    assert.equal(finalBody.message.settlement.finalActivity.text, "HTTP final activity");
    const events = listAgentMessageEvents(base.userId, msgId, 0).map((event) => event.type);
    assert.ok(events.includes("delivery.delivered"));
    assert.ok(events.includes("settlement.completed"));
    assert.ok(events.includes("activity.final"));
    assert.equal(
      listAgentMessageEvents(base.userId, msgId, 0)[0]?.eventId,
      agentMessageEventId(msgId, 1),
    );
    const resumed = await getAgentMessageEvents(base.userId, msgId, {
      cursor: 2,
      connectionEpoch: "epoch-http",
    });
    assert.equal(resumed.events.every((event) => event.sequence > 2), true);
    assert.equal(resumed.terminal, true);
  });
});
