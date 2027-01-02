import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import path from "node:path";
import test from "node:test";
import type { TransportHandlers } from "../src/rpc/transport.js";

const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "workspace-codex-input-"));
process.env.CODEX_HUB_DATA = temp;
const { db, createUser, insertHost } = await import("../src/db.js");
const { RpcError } = await import("../src/rpc/transport.js");
const { HostConnection } = await import("../src/rpc/host-connection.js");
const { connectionFor, respondToRequest } = await import("../src/hub.js");
const {
  assertStructuredApprovalOwner,
  codexInputPermission,
  codexInputStatus,
  handoffCodexInput,
  inspectCodexHandoffState,
  revalidateCodexInputOwner,
  reconcileUnknownCodexInput,
  registerManagedCodexInput,
  recoverAbandonedCodexInputOperations,
  setCodexInputPermission,
  withCodexInput,
} = await import("../src/codexInput.js");
import type { CodexHandoffConnection } from "../src/codexInput.js";

function handoffConnection(options: {
  threadId?: string;
  status?: unknown;
  pages?: Array<{ data: unknown[]; nextCursor: string | null }>;
  pending?: Array<{ params: Record<string, unknown> }>;
  beforeRead?: () => Promise<void>;
} = {}): CodexHandoffConnection {
  const pages = [...(options.pages ?? [{ data: [], nextCursor: null }])];
  return {
    async request<T>(method: string): Promise<T> {
      if (method === "thread/read") {
        await options.beforeRead?.();
        return {
          thread: {
            id: options.threadId ?? "thread-a",
            status: options.status ?? { type: "idle" },
          },
        } as T;
      }
      assert.equal(method, "thread/queue/list");
      return (pages.shift() ?? { data: [], nextCursor: null }) as T;
    },
    listPendingRequests: () => options.pending ?? [],
  };
}

test.after(async () => {
  db.close();
  const target = await realpath(temp);
  assert.equal(path.dirname(target), tempBase);
  assert.match(path.basename(target), /^workspace-codex-input-/);
  await rm(target, { recursive: true, force: true });
});

test("managed Codex input handoff fences all competing work and refuses ambiguous state", async () => {
  createUser({ id: "a", username: "owner-a", passwordHash: "fixture", role: "member" });
  createUser({ id: "b", username: "owner-b", passwordHash: "fixture", role: "member" });
  const host = insertHost("a", "host-a", { name: "A", kind: "local" });
  const otherHost = insertHost("b", "host-b", { name: "B", kind: "local" });
  const permissionHost = insertHost("a", "host-permission", { name: "P", kind: "local" });
  registerManagedCodexInput(permissionHost, "thread-permission");
  assert.equal(codexInputPermission(permissionHost, "thread-permission"), "unknown");
  registerManagedCodexInput(permissionHost, "thread-permission", "workspace");
  assert.equal(codexInputPermission(permissionHost, "thread-permission"), "workspace");
  assert.equal(setCodexInputPermission(permissionHost, "thread-permission", "readonly"), true);
  assert.equal(codexInputPermission(permissionHost, "thread-permission"), "readonly");
  const thread = "thread-a";
  registerManagedCodexInput(host, thread, "workspace");
  assert.equal(codexInputPermission(host, thread), "workspace");
  assert.equal(codexInputStatus(otherHost, thread).managed, false);
  assert.equal(codexInputStatus({ ...host, userId: "b" }, thread).managed, false);
  await assert.rejects(
    handoffCodexInput(host, thread, "structured", "pty", handoffConnection({
      status: { type: "active", activeFlags: [] },
    })),
    /work or approval is pending/,
  );
  await assert.rejects(
    handoffCodexInput(host, thread, "structured", "pty", handoffConnection({
      pending: [{ params: { threadId: thread } }],
    })),
    /work or approval is pending/,
  );
  await assert.rejects(
    handoffCodexInput(host, thread, "structured", "pty", handoffConnection({
      pages: [{ data: [{ id: "queued" }], nextCursor: null }],
    })),
    /work or approval is pending/,
  );
  await assert.rejects(
    handoffCodexInput(host, thread, "structured", "pty", {
      async request() { throw new Error("offline"); },
      listPendingRequests: () => [],
    }),
    /offline/,
  );
  await assert.rejects(
    inspectCodexHandoffState(handoffConnection({ status: { type: "notLoaded" } }), thread),
    /not loaded or has an unknown status/,
  );
  assert.deepEqual(await inspectCodexHandoffState(handoffConnection({
    status: { type: "active", activeFlags: ["waitingOnApproval"] },
  }), thread), {
    activeTurn: true,
    pendingApprovals: true,
    queuedInput: false,
  });
  assert.deepEqual(await inspectCodexHandoffState(handoffConnection({
      pages: [
        { data: [], nextCursor: "page-2" },
        { data: [{ id: "queued" }], nextCursor: null },
      ],
    }), thread), {
    activeTurn: false,
    pendingApprovals: false,
    queuedInput: true,
  });

  const check = Promise.withResolvers<void>();
  const switching = handoffCodexInput(host, thread, "structured", "pty", handoffConnection({
    beforeRead: () => check.promise,
  }));
  assert.equal(codexInputStatus(host, thread).state, "busy");
  await assert.rejects(withCodexInput(host, thread, "structured", async () => assert.fail()), /busy/);
  assert.throws(() => assertStructuredApprovalOwner(host, thread), /control is changing/);
  check.resolve();
  await switching;
  assert.deepEqual(codexInputStatus(host, thread), { managed: true, channel: "pty", state: "ready" });
  assert.throws(() => assertStructuredApprovalOwner(host, thread), /Another channel/);
  assert.equal(
    await withCodexInput(host, thread, "pty", (dispatch) => dispatch(async () => "pty write")),
    "pty write",
  );
  assert.equal(codexInputStatus(host, thread).state, "ready");
  await handoffCodexInput(host, thread, "pty", "structured", handoffConnection());
  assert.doesNotThrow(() => assertStructuredApprovalOwner(host, thread));

  const dispatchStarted = Promise.withResolvers<void>();
  const finishDispatch = Promise.withResolvers<void>();
  const writing = withCodexInput(host, thread, "structured", async (dispatch) => dispatch(async () => {
    dispatchStarted.resolve();
    await finishDispatch.promise;
    return "write complete";
  }));
  await dispatchStarted.promise;
  assert.equal(codexInputStatus(host, thread).state, "busy");
  await assert.rejects(
    withCodexInput(host, thread, "structured", (dispatch) => dispatch(async () => "duplicate")),
    /busy/,
  );
  finishDispatch.resolve();
  assert.equal(await writing, "write complete");

  await assert.rejects(withCodexInput(host, thread, "structured", (dispatch) => dispatch(async () => {
    throw new RpcError("turn/start", "definitely rejected", -32602);
  })), /definitely rejected/);
  assert.equal(codexInputStatus(host, thread).state, "ready");

  await assert.rejects(withCodexInput(host, thread, "structured", (dispatch) => dispatch(async () => {
    throw new RpcError("turn/start", "connection lost");
  })), { code: "operation_outcome_unknown" });
  await assert.rejects(
    handoffCodexInput(host, thread, "structured", "pty", {
      async request() { assert.fail("must not inspect while a write outcome is unknown"); },
      listPendingRequests: () => [],
    }),
    { code: "operation_outcome_unknown" },
  );
  const row = db.prepare("SELECT state, operation_id FROM codex_input_ownership WHERE host_id = ?")
    .get(host.id) as { state: string; operation_id: string };
  assert.equal(row.state, "outcome_unknown");
  assert.match(row.operation_id, /^[0-9a-f-]{36}$/);
});

test("resuming an exited PTY revalidates live state under an owner fence", async () => {
  const host = db.prepare("SELECT * FROM hosts WHERE id = 'host-a'").get() as {
    id: string;
    user_id: string;
    config: string;
    created_at: number;
    updated_at: number;
  };
  const owner = {
    id: host.id,
    userId: host.user_id,
    config: JSON.parse(host.config),
    createdAt: host.created_at,
    updatedAt: host.updated_at,
  };
  registerManagedCodexInput(owner, "thread-resume-pty");
  const threadId = "thread-resume-pty";
  await handoffCodexInput(owner, threadId, "structured", "pty", handoffConnection({ threadId }));

  for (const connection of [
    handoffConnection({ threadId, status: { type: "active", activeFlags: [] } }),
    handoffConnection({ threadId, status: { type: "active", activeFlags: ["waitingOnApproval"] } }),
    handoffConnection({ threadId, pages: [{ data: [{ id: "queued" }], nextCursor: null }] }),
    handoffConnection({ threadId, pending: [{ params: { threadId } }] }),
    {
      async request() { throw new Error("observer disconnected"); },
      listPendingRequests: () => [],
    },
  ]) {
    await assert.rejects(
      revalidateCodexInputOwner(owner, threadId, "pty", connection),
    );
    assert.deepEqual(codexInputStatus(owner, "thread-resume-pty"), {
      managed: true,
      channel: "pty",
      state: "ready",
    });
  }

  const locked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const pendingRevalidation = revalidateCodexInputOwner(
    owner,
    threadId,
    "pty",
    handoffConnection({ threadId, beforeRead: async () => {
      locked.resolve();
      await release.promise;
    } }),
  );
  await locked.promise;
  assert.equal(codexInputStatus(owner, "thread-resume-pty").state, "busy");
  await assert.rejects(
    withCodexInput(owner, threadId, "pty", async () => assert.fail()),
    /busy/,
  );
  release.resolve();
  await pendingRevalidation;
  assert.deepEqual(codexInputStatus(owner, threadId), {
    managed: true,
    channel: "pty",
    state: "ready",
  });
});

test("SSH HostConnection owns one forwarded app-server transport and cleans both SSH processes", async () => {
  const host = insertHost("a", "host-ssh", {
    name: "isolated ssh",
    kind: "ssh",
    sshTarget: "fixture@127.0.0.1",
    codexSshTransport: "managed-websocket",
    sshPort: 2222,
    sshKeyPath: "C:\\fixture\\id_ed25519",
    codexHome: "/tmp/codex-home",
    codexBin: "/opt/codex/bin/codex",
  });
  const children: Array<{
    command: string;
    args: string[];
    killed: boolean;
  }> = [];
  const websocketOptions: Array<{ url: string; headers: Record<string, string> }> = [];
  const initializeParams: unknown[] = [];
  const websocketTransports: Array<{
    handlers: TransportHandlers;
    closed: boolean;
    responses: Array<{ id: number | string; result: unknown }>;
  }> = [];
  const managedTokenHashes: string[] = [];
  let observedEvents: Array<{ method?: string; params?: Record<string, unknown> }> = [];
  let respondThrows = false;
  let now = 100;
  const runtime = {
    spawn(command: string, args: string[]) {
      const child = new EventEmitter() as EventEmitter & {
        exitCode: number | null;
        stderr: PassThrough;
        kill: () => boolean;
      };
      child.exitCode = null;
      child.stderr = new PassThrough();
      const record = { command, args, killed: false };
      children.push(record);
      child.kill = () => {
        record.killed = true;
        child.exitCode = 0;
        child.emit("close", 0, null);
        return true;
      };
      if (args.some((arg) => arg.includes("pid_file="))) {
        child.exitCode = 0;
        queueMicrotask(() => child.emit("close", 0, null));
      }
      return child as unknown as ReturnType<typeof import("node:child_process").spawn>;
    },
    async fetch() {
      return { ok: true } as Response;
    },
    async sleep(ms: number) {
      now += ms;
    },
    now: () => now,
    async availablePort() {
      return 45678;
    },
    createWebSocketTransport(url: string, headers: Record<string, string>) {
      websocketOptions.push({ url, headers });
      const instance = {
        handlers: {} as TransportHandlers,
        closed: false,
        responses: [] as Array<{ id: number | string; result: unknown }>,
      };
      websocketTransports.push(instance);
      return {
        async ready() {},
        setHandlers(next: TransportHandlers) {
          instance.handlers = next;
        },
        async request<T>(method: string, params?: unknown): Promise<T> {
          assert.equal(method, "initialize");
          initializeParams.push(params);
          return { userAgent: "codex-cli 0.172.0", codexHome: "/tmp/codex-home" } as T;
        },
        notify() {},
        respond(id: number | string, result: unknown) {
          if (respondThrows) throw new Error("transport failed after dispatch");
          instance.responses.push({ id, result });
        },
        respondError() {},
        close() {
          if (instance.closed) return;
          instance.closed = true;
          instance.handlers.onClose?.();
        },
        get closed() {
          return instance.closed;
        },
      } as unknown as import("../src/rpc/transport.js").WebSocketTransport;
    },
  };
  const connection = new HostConnection(host, runtime);
  await connection.ensureConnected();

  assert.equal(connection.state.status, "online");
  assert.equal(children.length, 2);
  assert.equal(children.every(({ command }) => command === "ssh"), true);
  const serverCommand = children[0]!.args.at(-1)!;
  assert.match(serverCommand, /app-server/);
  assert.match(serverCommand, /'--listen' 'ws:\/\/127\.0\.0\.1:\d+'/);
  assert.match(serverCommand, /'--ws-auth' 'capability-token'/);
  const tokenHash = serverCommand.match(/'--ws-token-sha256' '([a-f0-9]{64})'/)?.[1];
  assert.ok(tokenHash);
  managedTokenHashes.push(tokenHash);
  assert.match(serverCommand, /CODEX_HOME='\/tmp\/codex-home'/);
  assert.ok(children[1]!.args.includes("-N"));
  assert.ok(children[1]!.args.includes("ExitOnForwardFailure=yes"));
  assert.ok(children[1]!.args.includes("ServerAliveInterval=15"));
  assert.ok(children[1]!.args.includes("ServerAliveCountMax=3"));
  assert.ok(children[1]!.args.some((arg) =>
    arg.startsWith("127.0.0.1:45678:127.0.0.1:"),
  ));
  assert.equal(children.flatMap(({ args }) => args).some((arg) => arg.includes(websocketOptions[0]!.headers.Authorization.slice(7))), false);
  assert.deepEqual(websocketOptions.map(({ url }) => url), ["ws://127.0.0.1:45678"]);
  assert.match(websocketOptions[0]!.headers.Authorization, /^Bearer [a-f0-9]{64}$/);
  assert.equal((initializeParams[0] as { capabilities: { requiredHumanApproval?: boolean } })
    .capabilities.requiredHumanApproval, true);

  const unsubscribe = connection.subscribe((event) => observedEvents.push(event));
  const firstTransport = websocketTransports[0]!;
  firstTransport.handlers.onServerRequest?.({
    id: 901,
    method: "item/commandExecution/requestApproval",
    params: { threadId: "thread-ssh", availableDecisions: ["cancel"] },
  });
  firstTransport.handlers.onServerRequest?.({
    id: "native-file-approval",
    method: "item/fileChange/requestApproval",
    params: { threadId: "thread-ssh", availableDecisions: ["cancel"] },
  });
  const initialRequests = connection.listPendingRequests();
  assert.deepEqual(initialRequests.map(({ method }) => method), [
    "item/commandExecution/requestApproval",
    "item/fileChange/requestApproval",
  ]);
  const commandRequest = initialRequests[0]!;
  const fileRequest = initialRequests[1]!;
  assert.equal(connection.respond(commandRequest.id, { decision: "cancel" }, "other-thread"), "stale");
  assert.equal(connection.listPendingRequests().length, 2);
  assert.equal(connection.respond(commandRequest.id, { decision: "cancel" }, "thread-ssh"), "accepted");
  assert.deepEqual(firstTransport.responses, [
    { id: 901, result: { decision: "cancel" } },
  ]);
  assert.equal(connection.respond(fileRequest.id, { decision: "cancel" }, "other-thread"), "stale");
  assert.equal(connection.respond(fileRequest.id, { decision: "cancel" }, "thread-ssh"), "accepted");
  assert.deepEqual(firstTransport.responses, [
    { id: 901, result: { decision: "cancel" } },
    { id: "native-file-approval", result: { decision: "cancel" } },
  ]);
  firstTransport.handlers.onServerRequest?.({
    id: "native-provider-resolved",
    method: "item/fileChange/requestApproval",
    params: { threadId: "thread-ssh", availableDecisions: ["cancel"] },
  });
  const providerResolvedRequest = connection.listPendingRequests()[0]!;
  firstTransport.handlers.onNotification?.({
    method: "serverRequest/resolved",
    params: { threadId: "thread-ssh", requestId: "native-provider-resolved" },
  });
  assert.equal(connection.listPendingRequests().length, 0);
  assert.equal(connection.respond(providerResolvedRequest.id, { decision: "cancel" }, "thread-ssh"), "stale");
  firstTransport.handlers.onServerRequest?.({
    id: 902,
    method: "item/commandExecution/requestApproval",
    params: { threadId: "thread-ssh", availableDecisions: ["cancel"] },
  });
  const uncertainRequest = connection.listPendingRequests()[0]!;
  respondThrows = true;
  assert.equal(
    connection.respond(uncertainRequest.id, { decision: "cancel" }, "thread-ssh"),
    "outcome_unknown",
  );
  assert.equal(connection.listPendingRequests().length, 0);
  respondThrows = false;
  assert.equal(connection.respond(uncertainRequest.id, { decision: "cancel" }, "thread-ssh"), "stale");
  const staleRequest = {
    id: "native-reused-after-reconnect",
    method: "item/commandExecution/requestApproval",
    params: { threadId: "thread-ssh", availableDecisions: ["cancel"] },
  };
  firstTransport.handlers.onServerRequest?.(staleRequest);
  const staleHubId = connection.listPendingRequests()[0]!.id;
  firstTransport.closed = true;
  firstTransport.handlers.onClose?.(new Error("websocket error at ws://127.0.0.1:45678"));
  assert.equal(connection.state.status, "offline");
  assert.equal(connection.state.errorKind, "unreachable");
  assert.equal(typeof connection.state.lastErrorAt, "number");
  assert.equal(connection.listPendingRequests().length, 0);
  assert.ok(observedEvents.some((event) => event.method === "hub/requestInvalidated"));
  assert.equal(connection.respond(staleHubId, { decision: "cancel" }, "thread-ssh"), "stale");
  await connection.ensureConnected();
  assert.equal(websocketTransports.length, 2);
  assert.equal(connection.listPendingRequests().length, 0);
  assert.equal(connection.respond(staleHubId, { decision: "cancel" }, "thread-ssh"), "stale");
  assert.notEqual(
    websocketOptions[1]!.headers.Authorization,
    websocketOptions[0]!.headers.Authorization,
  );
  const replacementServerCommand = children
    .map(({ args }) => args.at(-1)!)
    .find((command) => command.includes("--ws-token-sha256") && command !== serverCommand)!;
  const replacementTokenHash = replacementServerCommand.match(/'--ws-token-sha256' '([a-f0-9]{64})'/)?.[1];
  assert.ok(replacementTokenHash);
  managedTokenHashes.push(replacementTokenHash);
  assert.equal(children.flatMap(({ args }) => args).some((arg) =>
    arg.includes(websocketOptions[1]!.headers.Authorization.slice(7))), false);
  const replacementTransport = websocketTransports[1]!;
  replacementTransport.handlers.onServerRequest?.(staleRequest);
  const freshRequest = connection.listPendingRequests()[0]!;
  assert.notEqual(freshRequest.id, staleHubId);
  assert.equal(connection.connected, true);
  await connection.closeAsync();
  unsubscribe();
  assert.equal(connection.listPendingRequests().length, 0);
  assert.ok(observedEvents.filter((event) => event.method === "hub/requestInvalidated").length >= 5);
  assert.equal(connection.connected, false);
  assert.equal(children.filter(({ killed }) => killed).length >= 4, true);
  const cleanupCommand = children.at(-1)!.args.at(-1)!;
  assert.match(cleanupCommand, /ai-agent-workspace-codex-[a-f0-9]{32}\.pid/);
  assert.match(cleanupCommand, new RegExp(managedTokenHashes.at(-1)!));
  assert.match(cleanupCommand, /ps -p/);
  assert.match(cleanupCommand, /kill -KILL/);
});

test("SSH HostConnection tears down partial runtime when the tunnel never becomes ready", async () => {
  const host = insertHost("a", "host-ssh-failure", {
    name: "isolated ssh failure",
    kind: "ssh",
    sshTarget: "fixture@127.0.0.1",
    codexSshTransport: "managed-websocket",
  });
  const children: Array<{ killed: boolean; args: string[] }> = [];
  let now = 0;
  const runtime = {
    spawn(_command: string, args: string[]) {
      const child = new EventEmitter() as EventEmitter & {
        exitCode: number | null;
        stderr: PassThrough;
        kill: () => boolean;
      };
      child.exitCode = null;
      child.stderr = new PassThrough();
      const record = { killed: false, args };
      children.push(record);
      child.kill = () => {
        record.killed = true;
        child.exitCode = 0;
        child.emit("close", 0, null);
        return true;
      };
      if (args.some((arg) => arg.includes("pid_file="))) {
        child.exitCode = 0;
        queueMicrotask(() => child.emit("close", 0, null));
      }
      return child as unknown as ReturnType<typeof import("node:child_process").spawn>;
    },
    async fetch() {
      throw new Error("not ready");
    },
    async sleep(ms: number) {
      now += ms;
    },
    now: () => now,
    async availablePort() {
      return 45679;
    },
    createWebSocketTransport() {
      assert.fail("the WebSocket must not open before readiness");
    },
  };
  const connection = new HostConnection(host, runtime);
  await assert.rejects(connection.ensureConnected(), /not reachable through the SSH forward/);
  assert.equal(connection.state.status, "offline");
  assert.equal(connection.state.errorKind, "unreachable");
  assert.equal(typeof connection.state.lastErrorAt, "number");
  assert.equal(children.length, 3);
  assert.equal(children.slice(0, 2).every(({ killed }) => killed), true);
  assert.ok(children[2]!.args.at(-1)!.includes("ai-agent-workspace-codex-"));
  await connection.closeAsync();
});

test("managed SSH auth and host-key failures settle auth-required with sanitized diagnostics", async () => {
  const fixtures = [
    {
      stderr:
        "\u001b[31mfixture-user@fixture-host: Permission denied (publickey). \u001b[0m" +
        " token=fixture-secret path=/home/fixture/.ssh/id_ed25519",
      kind: "auth-required",
      message: "ssh authentication failed",
    },
    {
      stderr:
        "\u001b[31mfixture-user@fixture-host: Host key verification failed. \u001b[0m" +
        " token=fixture-secret path=/home/fixture/.ssh/known_hosts",
      kind: "host-key",
      message: "ssh host key verification failed",
    },
  ] as const;

  for (const [index, fixture] of fixtures.entries()) {
    const host = insertHost("a", `host-ssh-failure-${index}`, {
      name: `isolated ssh failure ${index}`,
      kind: "ssh",
      sshTarget: "fixture@127.0.0.1",
      codexSshTransport: "managed-websocket",
    });
    const children: Array<{ args: string[]; killed: boolean }> = [];
    let now = 0;
    const runtime = {
      spawn(_command: string, args: string[]) {
        const child = new EventEmitter() as EventEmitter & {
          exitCode: number | null;
          stderr: PassThrough;
          kill: () => boolean;
        };
        child.exitCode = null;
        child.stderr = new PassThrough();
        const record = { args, killed: false };
        children.push(record);
        child.kill = () => {
          record.killed = true;
          child.exitCode = 0;
          child.emit("close", 0, null);
          return true;
        };
        if (args.some((arg) => arg.includes("pid_file="))) {
          child.exitCode = 0;
          queueMicrotask(() => child.emit("close", 0, null));
        } else {
          child.exitCode = 255;
          queueMicrotask(() => {
            child.stderr.emit("data", fixture.stderr);
            child.emit("close", 255, null);
          });
        }
        return child as unknown as ReturnType<typeof import("node:child_process").spawn>;
      },
      async fetch() {
        throw new Error("not ready");
      },
      async sleep(ms: number) {
        now += ms;
      },
      now: () => now,
      async availablePort() {
        return 45680 + index;
      },
      createWebSocketTransport() {
        assert.fail("the WebSocket must not open before readiness");
      },
    };

    const connection = new HostConnection(host, runtime);
    await assert.rejects(connection.ensureConnected(), new RegExp(fixture.message));
    assert.equal(connection.state.status, "auth-required");
    assert.equal(connection.state.errorKind, fixture.kind);
    assert.equal(connection.state.error, fixture.message);
    assert.equal(typeof connection.state.lastErrorAt, "number");
    assert.equal(connection.state.error?.includes("fixture-user"), false);
    assert.equal(connection.state.error?.includes("fixture-secret"), false);
    assert.equal(connection.state.error?.includes(".ssh"), false);
    assert.equal(children.length, 3, "one failed attempt must not auto-retry");
    await connection.closeAsync();
  }
});

test("startup recovery preserves dispatched unknown outcomes and releases pre-dispatch states", async () => {
  const host = db.prepare("SELECT * FROM hosts WHERE id = 'host-a'").get() as {
    id: string;
    user_id: string;
    config: string;
    created_at: number;
    updated_at: number;
  };
  const rowHost = {
    id: host.id,
    userId: host.user_id,
    config: JSON.parse(host.config),
    createdAt: host.created_at,
    updatedAt: host.updated_at,
  };

  registerManagedCodexInput(rowHost, "thread-dispatching");
  registerManagedCodexInput(rowHost, "thread-reserved");
  registerManagedCodexInput(rowHost, "thread-switching");
  registerManagedCodexInput(rowHost, "thread-reconciling");
  registerManagedCodexInput(rowHost, "thread-pty-owned");
  db.prepare(`
    UPDATE codex_input_ownership SET state = 'dispatching', operation_id = 'operation-lost'
    WHERE host_id = ? AND thread_id = 'thread-dispatching'
  `).run(rowHost.id);
  db.prepare(`
    UPDATE codex_input_ownership SET state = 'reserved', operation_id = 'operation-not-sent'
    WHERE host_id = ? AND thread_id = 'thread-reserved'
  `).run(rowHost.id);
  db.prepare(`
    UPDATE codex_input_ownership SET state = 'switching'
    WHERE host_id = ? AND thread_id = 'thread-switching'
  `).run(rowHost.id);
  db.prepare(`
    UPDATE codex_input_ownership SET state = 'switching', operation_id = 'operation-reconcile'
    WHERE host_id = ? AND thread_id = 'thread-reconciling'
  `).run(rowHost.id);
  db.prepare(`
    UPDATE codex_input_ownership SET channel = 'pty'
    WHERE host_id = ? AND thread_id = 'thread-pty-owned'
  `).run(rowHost.id);

  recoverAbandonedCodexInputOperations();

  assert.deepEqual(codexInputStatus(rowHost, "thread-dispatching"), {
    managed: true,
    channel: "structured",
    state: "outcome_unknown",
    operationId: "operation-lost",
  });
  assert.deepEqual(codexInputStatus(rowHost, "thread-reserved"), {
    managed: true,
    channel: "structured",
    state: "ready",
  });
  assert.deepEqual(codexInputStatus(rowHost, "thread-switching"), {
    managed: true,
    channel: "structured",
    state: "ready",
  });
  assert.deepEqual(codexInputStatus(rowHost, "thread-reconciling"), {
    managed: true,
    channel: "structured",
    state: "outcome_unknown",
    operationId: "operation-reconcile",
  });
  assert.deepEqual(codexInputStatus(rowHost, "thread-pty-owned"), {
    managed: true,
    channel: "pty",
    state: "ready",
  });
  assert.deepEqual(await withCodexInput(
    rowHost,
    "thread-reserved",
    "structured",
    (dispatch) => dispatch(async () => "next write"),
  ), "next write");
  await assert.rejects(
    withCodexInput(rowHost, "thread-dispatching", "structured", async () => "must not replay"),
    { code: "operation_outcome_unknown", operationId: "operation-lost" },
  );
});

test("unknown input reconciliation requires exact confirmation and live idle state", async () => {
  const host = db.prepare("SELECT * FROM hosts WHERE id = 'host-a'").get() as {
    id: string;
    user_id: string;
    config: string;
    created_at: number;
    updated_at: number;
  };
  const owner = {
    id: host.id,
    userId: host.user_id,
    config: JSON.parse(host.config),
    createdAt: host.created_at,
    updatedAt: host.updated_at,
  };
  registerManagedCodexInput(owner, "thread-reconcile");
  db.prepare(`
    UPDATE codex_input_ownership SET state = 'outcome_unknown', operation_id = 'operation-exact'
    WHERE host_id = ? AND thread_id = 'thread-reconcile'
  `).run(owner.id);

  await assert.rejects(
    reconcileUnknownCodexInput(owner, "thread-reconcile", "operation-wrong", true, handoffConnection()),
    /changed; refresh/,
  );
  await assert.rejects(
    reconcileUnknownCodexInput(owner, "thread-reconcile", "operation-exact", false, handoffConnection()),
    /Explicit confirmation/,
  );
  for (const connection of [
    handoffConnection({ status: { type: "active", activeFlags: [] } }),
    handoffConnection({ status: { type: "active", activeFlags: ["waitingOnApproval"] } }),
    handoffConnection({ pages: [{ data: [{ id: "queued" }], nextCursor: null }] }),
    {
      async request() { throw new Error("offline"); },
      listPendingRequests: () => [],
    },
  ]) {
    await assert.rejects(
      reconcileUnknownCodexInput(owner, "thread-reconcile", "operation-exact", true, connection),
    );
    assert.deepEqual(codexInputStatus(owner, "thread-reconcile"), {
      managed: true,
      channel: "structured",
      state: "outcome_unknown",
      operationId: "operation-exact",
    });
  }

  const inFlight = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const connection = handoffConnection({ threadId: "thread-reconcile", beforeRead: async () => {
    inFlight.resolve();
    await release.promise;
  } });
  const reconciliation = reconcileUnknownCodexInput(
    owner, "thread-reconcile", "operation-exact", true, connection,
  );
  await inFlight.promise;
  assert.equal(codexInputStatus(owner, "thread-reconcile").state, "busy");
  await assert.rejects(
    reconcileUnknownCodexInput(owner, "thread-reconcile", "operation-exact", true, handoffConnection()),
    /changed; refresh/,
  );
  await assert.rejects(
    withCodexInput(owner, "thread-reconcile", "structured", async () => assert.fail()),
    /busy/,
  );
  release.resolve();
  await reconciliation;
  assert.deepEqual(codexInputStatus(owner, "thread-reconcile"), {
    managed: true,
    channel: "structured",
    state: "ready",
  });
  assert.equal(Number(db.prepare(`
    SELECT owner_epoch FROM codex_input_ownership
    WHERE host_id = ? AND thread_id = 'thread-reconcile'
  `).get(owner.id)?.owner_epoch), 1);
});

test("generic approval responses bind the pending request's thread and reject replay", async () => {
  createUser({
    id: "hub-approval-owner",
    username: "hub-approval-owner",
    passwordHash: "fixture",
    role: "member",
  });
  const host = insertHost("hub-approval-owner", "host-hub-approval", {
    name: "Hub approval host",
    kind: "local",
  });
  const connection = connectionFor("hub-approval-owner", host);
  const pending = [{
    id: "request-hub-approval",
    hostId: host.id,
    userId: "hub-approval-owner",
    method: "item/commandExecution/requestApproval",
    params: { threadId: "thread-bound-to-request" },
    at: 1,
  }];
  const dispatched: Array<{
    requestId: string;
    expectedThreadId?: string;
  }> = [];
  connection.listPendingRequests = () => pending.map((request) => request as never);
  connection.respond = (requestId, _result, expectedThreadId) => {
    dispatched.push({ requestId, expectedThreadId });
    return expectedThreadId === "thread-bound-to-request" ? "accepted" : "stale";
  };

  assert.equal(
    respondToRequest(
      "hub-approval-owner",
      host.id,
      "request-hub-approval",
      { decision: "accept" },
    ),
    "accepted",
  );
  assert.deepEqual(dispatched, [{
    requestId: "request-hub-approval",
    expectedThreadId: "thread-bound-to-request",
  }]);

  assert.equal(
    respondToRequest(
      "hub-approval-owner",
      host.id,
      "request-hub-approval",
      { decision: "accept" },
      "wrong-thread",
    ),
    "stale",
  );
  assert.equal(dispatched.length, 1);

  pending.length = 0;
  assert.equal(
    respondToRequest(
      "hub-approval-owner",
      host.id,
      "request-hub-approval",
      { decision: "accept" },
    ),
    "stale",
  );
  assert.equal(dispatched.length, 1);
  await connection.closeAsync();
});
