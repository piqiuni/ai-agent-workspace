import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { WebSocketServer, type WebSocket } from "ws";

const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "workspace-capability-publisher-"));
process.env.CODEX_HUB_DATA = temp;

const {
  createUser,
  db,
  getHostRuntimeCapabilityEvidence,
  insertHost,
  updateHost,
} = await import("../src/db.js");
const { HostConnection } = await import("../src/rpc/host-connection.js");
const { closeHostConnections, connectionFor } = await import("../src/hub.js");
const { describeHost } = await import("../src/routes/hosts.js");
const { createCodexNativeStructuredAdapter } = await import("../src/codexNativeAdapter.js");
const {
  checkHostCapabilityEvidence,
  getValidHostCapabilityEvidence,
  publishHostCapabilityInventory,
  registerHostCapabilityEpoch,
  revokeHostCapabilityEpoch,
} = await import("../src/delegation/capabilityPublisher.js");
const {
  PROVIDER_RUNTIME_CAPABILITY_EVIDENCE_MAX_AGE_MS,
} = await import("../src/delegationRuntime.js");
import { fixtureCapabilityMethods } from "./provider-runtime-capability-fixture.js";

test.after(async () => {
  await closeHostConnections();
  db.close();
  const target = await realpath(temp);
  assert.equal(path.dirname(target), tempBase);
  assert.match(path.basename(target), /^workspace-capability-publisher-/);
  await rm(target, { recursive: true, force: true });
});

async function startCodexAppServerStub(options: {
  userAgent?: string;
  onRequest?: (method: string, params: unknown) => { result?: unknown; error?: { code: number; message: string } } | null;
} = {}): Promise<{
  url: string;
  methods: string[];
  dropConnections: () => void;
  close: () => Promise<void>;
}> {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const sockets = new Set<WebSocket>();
  const methods: string[] = [];
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("message", (raw) => {
      const frame = JSON.parse(String(raw)) as { id?: number; method?: string; params?: unknown };
      if (typeof frame.method === "string") methods.push(frame.method);
      if (frame.method === "initialize" && frame.id !== undefined) {
        socket.send(JSON.stringify({
          id: frame.id,
          result: {
            userAgent: options.userAgent ?? "codex-cli 0.172.0",
            codexHome: "/tmp/codex-0.172.0",
          },
        }));
        return;
      }
      if (frame.id !== undefined && typeof frame.method === "string") {
        const custom = options.onRequest?.(frame.method, frame.params);
        if (custom?.error) {
          socket.send(JSON.stringify({ id: frame.id, error: custom.error }));
          return;
        }
        if (custom && "result" in custom) {
          socket.send(JSON.stringify({ id: frame.id, result: custom.result }));
          return;
        }
        socket.send(JSON.stringify({
          id: frame.id,
          error: { code: -32601, message: `Method not found: ${frame.method}` },
        }));
      }
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("stub server has no address");
  return {
    url: `ws://127.0.0.1:${address.port}`,
    methods,
    dropConnections() {
      for (const socket of sockets) socket.close();
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        for (const socket of sockets) socket.close();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(predicate(), true, "condition did not settle before deadline");
}

function fullObservation(
  observedAt: number,
  overrides: Partial<{
    protocolVersion: string;
    inventoryRevision: string;
    adapterVersion: string;
    methods: ReturnType<typeof fixtureCapabilityMethods>;
  }> = {},
) {
  return {
    revision: "provider-runtime-observation-v1" as const,
    protocolVersion: overrides.protocolVersion ?? "codex-app-server.v2",
    adapterId: "codex-native-structured" as const,
    adapterVersion: overrides.adapterVersion ?? "1",
    inventoryRevision: overrides.inventoryRevision ?? "codex-native-structured.v1",
    methods: overrides.methods ?? fixtureCapabilityMethods(),
    observedAt,
  };
}

test("HostConnection.open() publishes real all-unknown initialize evidence without fabricating capability RPCs", async () => {
  const userId = "pub-init-user";
  createUser({ id: userId, username: userId, passwordHash: "fixture", role: "member" });
  const stub = await startCodexAppServerStub({ userAgent: "codex-cli 0.172.0" });
  const host = insertHost(userId, "pub-init-host", {
    name: "codex-0172",
    kind: "ws",
    wsUrl: stub.url,
  });
  const connection = connectionFor(userId, host);
  try {
    await connection.ensureConnected();
    await waitFor(() => stub.methods.includes("initialized"));
    assert.deepEqual(stub.methods, ["initialize", "initialized"]);
    assert.equal(stub.methods.includes("codex/native/capabilities"), false);
    assert.equal(stub.methods.includes("methods/list"), false);
    assert.ok(connection.connectionEpoch);
    const described = describeHost(userId, host.id, host.config, host.updatedAt);
    assert.equal(
      (described.codexCompatibility as { status?: string }).status,
      "compatible",
    );
    assert.equal(
      (described.codexCompatibility as { version?: string }).version,
      "0.172.0",
    );

    const evidence = getValidHostCapabilityEvidence(userId, host.id, "codex", {
      expectedConfigVersion: host.updatedAt,
      expectedConnectionEpoch: connection.connectionEpoch!,
    });
    assert.ok(evidence);
    assert.equal(evidence.source, "host-report");
    assert.equal(evidence.transport, "app-server-websocket");
    assert.equal(evidence.hostUpdatedAt, host.updatedAt);
    assert.deepEqual(evidence.capabilities, {
      start: "unknown",
      events: "unknown",
      cancel: "unknown",
      collect: "unknown",
    });

    const check = checkHostCapabilityEvidence(userId, host.id, "codex", {
      expectedConfigVersion: host.updatedAt,
      expectedConnectionEpoch: connection.connectionEpoch!,
    });
    assert.equal(check.ok, false);
    assert.equal(check.code, "provider_adapter_unverified");
  } finally {
    await connection.closeAsync();
    await stub.close();
  }
});

test("CodexNativeStructuredAdapter publishes real method-not-found, schema-invalid, and verified observations", async () => {
  const userId = "pub-adapter-user";
  createUser({ id: userId, username: userId, passwordHash: "fixture", role: "member" });
  let mode: "missing" | "supported" | "schema-invalid" = "missing";
  const stub = await startCodexAppServerStub({
    onRequest(method) {
      if (mode === "missing") {
        return { error: { code: -32601, message: `Method not found: ${method}` } };
      }
      if (mode === "schema-invalid" && method === "codex/native/events") {
        return { result: { cursor: "c1", events: [{ kind: "unexpected", nativeRunId: "run-1" }] } };
      }
      if (method === "codex/native/start") return { result: { accepted: true, nativeRunId: "run-1" } };
      if (method === "codex/native/events") return { result: { cursor: "c1", events: [] } };
      if (method === "codex/native/cancel") return { result: { outcome: "acknowledged" } };
      if (method === "codex/native/collect") return { result: { summary: "ok" } };
      return null;
    },
  });
  const host = insertHost(userId, "pub-adapter-host", {
    name: "adapter-host",
    kind: "ws",
    wsUrl: stub.url,
  });
  const connection = new HostConnection(host);
  try {
    await connection.ensureConnected();
    const adapter = createCodexNativeStructuredAdapter(connection);

    await assert.rejects(
      adapter.start({
        executionId: "exec-missing",
        delegationId: "del-missing",
        providerId: "codex",
        permission: "workspace",
        taskPrompt: "probe missing start",
      }),
      /Method not found/,
    );
    const missingCheck = checkHostCapabilityEvidence(userId, host.id, "codex");
    assert.equal(missingCheck.ok, false);
    assert.equal(missingCheck.code, "provider_adapter_unsupported");

    mode = "supported";
    const started = await adapter.start({
      executionId: "exec-ok",
      delegationId: "del-ok",
      providerId: "codex",
      permission: "workspace",
      taskPrompt: "verify native methods",
    });
    assert.equal(started.accepted, true);
    await adapter.events("run-1");
    await adapter.collect("run-1");
    // Cancel is still unknown -> must remain unverified.
    const partialCheck = checkHostCapabilityEvidence(userId, host.id, "codex");
    assert.equal(partialCheck.ok, false);
    assert.equal(partialCheck.code, "provider_adapter_unverified");

    await adapter.cancel("run-1");
    const verifiedCheck = checkHostCapabilityEvidence(userId, host.id, "codex", {
      expectedConnectionEpoch: connection.connectionEpoch!,
      expectedConfigVersion: host.updatedAt,
    });
    assert.equal(verifiedCheck.ok, true);
    assert.deepEqual(verifiedCheck.evidence.capabilities, {
      start: "supported",
      events: "supported",
      cancel: "supported",
      collect: "supported",
    });

    // Schema drift on a previously supported method immediately downgrades fail-closed.
    mode = "schema-invalid";
    await assert.rejects(adapter.events("run-1"), /invalid event kind/);
    const driftedCheck = checkHostCapabilityEvidence(userId, host.id, "codex");
    assert.equal(driftedCheck.ok, false);
    assert.equal(driftedCheck.code, "provider_adapter_unverified");
  } finally {
    await connection.closeAsync();
    await stub.close();
  }
});

test("disconnect and closeAsync fence revokes epoch and rejects in-flight/late capability reports", async () => {
  const userId = "pub-disconnect-user";
  createUser({ id: userId, username: userId, passwordHash: "fixture", role: "member" });
  const stub = await startCodexAppServerStub();
  const host = insertHost(userId, "pub-disconnect-host", {
    name: "disconnect-host",
    kind: "ws",
    wsUrl: stub.url,
  });
  const connection = new HostConnection(host);
  try {
    await connection.ensureConnected();
    const epoch1 = connection.connectionEpoch!;
    assert.ok(epoch1);

    const ts1 = connection.nextCapabilityObservationTimestamp();
    const published1 = await connection.publishObservedCapabilities(fullObservation(ts1), ts1);
    assert.ok(published1);
    assert.equal(checkHostCapabilityEvidence(userId, host.id, "codex", { now: ts1 }).ok, true);

    // Drop transport -> onClose revokes epoch1 + SQLite row.
    stub.dropConnections();
    await waitFor(() => !connection.connected);
    assert.equal(connection.connectionEpoch, null);
    assert.equal(getValidHostCapabilityEvidence(userId, host.id, "codex"), null);
    assert.equal(getHostRuntimeCapabilityEvidence(userId, host.id, "codex"), null);
    const afterDrop = checkHostCapabilityEvidence(userId, host.id, "codex");
    assert.equal(afterDrop.ok, false);
    assert.equal(afterDrop.code, "provider_adapter_unverified");

    // Late report from revoked epoch1 is dropped and cannot overwrite DB.
    const lateResult = await publishHostCapabilityInventory({
      userId,
      host,
      connectionEpoch: epoch1,
      observation: fullObservation(Date.now() + 5_000),
      now: Date.now() + 5_000,
    });
    assert.equal(lateResult, null);
    assert.equal(getValidHostCapabilityEvidence(userId, host.id, "codex"), null);
    assert.equal(await connection.publishObservedCapabilities(fullObservation(Date.now() + 5_000)), null);

    // Reconnect creates a new epoch2; old epoch1 still cannot publish or validate.
    await connection.ensureConnected();
    const epoch2 = connection.connectionEpoch!;
    assert.ok(epoch2);
    assert.notEqual(epoch2, epoch1);
    assert.equal(
      getValidHostCapabilityEvidence(userId, host.id, "codex", { expectedConnectionEpoch: epoch1 }),
      null,
    );
    const lateAfterReconnect = await publishHostCapabilityInventory({
      userId,
      host,
      connectionEpoch: epoch1,
      observation: fullObservation(connection.nextCapabilityObservationTimestamp()),
    });
    assert.equal(lateAfterReconnect, null);
    assert.equal(checkHostCapabilityEvidence(userId, host.id, "codex").ok, false);

    // Superseded epoch1 revocation does not clobber live epoch2 evidence.
    const ts2 = connection.nextCapabilityObservationTimestamp();
    assert.ok(await connection.publishObservedCapabilities(fullObservation(ts2), ts2));
    revokeHostCapabilityEpoch(userId, host.id, epoch1, ts2 + 1);
    assert.equal(
      checkHostCapabilityEvidence(userId, host.id, "codex", {
        now: ts2 + 1,
        expectedConnectionEpoch: epoch2,
      }).ok,
      true,
    );

    // closeAsync revokes active epoch2.
    await connection.closeAsync();
    assert.equal(getValidHostCapabilityEvidence(userId, host.id, "codex"), null);
    assert.equal(await connection.publishObservedCapabilities(fullObservation(Date.now())), null);
  } finally {
    await connection.closeAsync();
    await stub.close();
  }
});

test("hub.connectionFor replaces HostConnection when host.updatedAt advances and blocks stale configVersion publishes", async () => {
  const userId = "pub-hub-version-user";
  createUser({ id: userId, username: userId, passwordHash: "fixture", role: "member" });
  const stub = await startCodexAppServerStub();
  const host = insertHost(userId, "pub-hub-version-host", {
    name: "versioned-host",
    kind: "ws",
    wsUrl: stub.url,
  });
  try {
    // A synthetic updatedAt: 0 connection created first must be replaced once
    // a real persisted HostRow (updatedAt > 0) arrives.
    const syntheticFirst = connectionFor(userId, { ...host, createdAt: 0, updatedAt: 0 });
    const conn1 = connectionFor(userId, host);
    assert.notEqual(conn1, syntheticFirst);
    await conn1.ensureConnected();
    const epoch1 = conn1.connectionEpoch!;
    const ts1 = conn1.nextCapabilityObservationTimestamp();
    assert.ok(await conn1.publishObservedCapabilities(fullObservation(ts1), ts1));
    assert.equal(
      checkHostCapabilityEvidence(userId, host.id, "codex", {
        now: ts1,
        expectedConfigVersion: host.updatedAt,
      }).ok,
      true,
    );

    // Synthetic read-only projection lookup (updatedAt: 0) with matching config
    // must reuse the live connection instead of disposing it.
    const projected = connectionFor(userId, {
      ...host,
      createdAt: 0,
      updatedAt: 0,
    });
    assert.equal(projected, conn1);
    assert.equal(conn1.connected, true);
    assert.equal(
      checkHostCapabilityEvidence(userId, host.id, "codex", {
        now: ts1,
        expectedConfigVersion: host.updatedAt,
        expectedConnectionEpoch: epoch1,
      }).ok,
      true,
    );

    // Same config fields, monotonic updatedAt increment.
    const updated = updateHost(userId, host.id, { ...host.config });
    assert.ok(updated);
    assert.ok(updated.updatedAt > host.updatedAt);

    // Old evidence is immediately invalidated.
    assert.equal(getValidHostCapabilityEvidence(userId, host.id, "codex", { now: ts1 }), null);
    assert.equal(
      await publishHostCapabilityInventory({
        userId,
        host,
        connectionEpoch: epoch1,
        observation: fullObservation(ts1 + 10),
        now: ts1 + 10,
      }),
      null,
    );

    // connectionFor must not reuse conn1 with stale host.updatedAt.
    const conn2 = connectionFor(userId, updated);
    assert.notEqual(conn2, conn1);
    await conn2.ensureConnected();
    const ts2 = conn2.nextCapabilityObservationTimestamp();
    assert.ok(await conn2.publishObservedCapabilities(fullObservation(ts2), ts2));

    assert.equal(
      getValidHostCapabilityEvidence(userId, host.id, "codex", {
        now: ts2,
        expectedConfigVersion: host.updatedAt,
      }),
      null,
    );
    assert.equal(
      checkHostCapabilityEvidence(userId, host.id, "codex", {
        now: ts2,
        expectedConfigVersion: updated.updatedAt,
        expectedConnectionEpoch: conn2.connectionEpoch!,
      }).ok,
      true,
    );
  } finally {
    await stub.close();
  }
});

test("fail-closed matrix: test-fixture, agent host, protocol/inventory drift, malformed payload, TTL and clock skew", async () => {
  const userId = "pub-matrix-user";
  createUser({ id: userId, username: userId, passwordHash: "fixture", role: "member" });
  const host = insertHost(userId, "pub-matrix-host", { name: "matrix-host", kind: "local" });
  const agentHost = insertHost(userId, "pub-matrix-agent", { name: "agent-host", kind: "agent" });

  const baseNow = Math.max(Date.now(), host.updatedAt + 100);
  const epoch = "epoch-matrix-1";
  registerHostCapabilityEpoch(userId, host.id, epoch);

  // Establish valid supported evidence first.
  const valid = await publishHostCapabilityInventory({
    userId,
    host,
    connectionEpoch: epoch,
    observation: fullObservation(baseNow),
    now: baseNow,
  });
  assert.ok(valid);
  assert.equal(checkHostCapabilityEvidence(userId, host.id, "codex", { now: baseNow }).ok, true);

  // TTL boundary: 300_000ms valid, 300_001ms expired; caller ttlMs cannot exceed 300_000ms.
  assert.equal(
    checkHostCapabilityEvidence(userId, host.id, "codex", {
      now: baseNow + PROVIDER_RUNTIME_CAPABILITY_EVIDENCE_MAX_AGE_MS,
    }).ok,
    true,
  );
  assert.equal(
    getValidHostCapabilityEvidence(userId, host.id, "codex", {
      now: baseNow + PROVIDER_RUNTIME_CAPABILITY_EVIDENCE_MAX_AGE_MS + 1,
    }),
    null,
  );
  assert.equal(
    getValidHostCapabilityEvidence(userId, host.id, "codex", {
      now: baseNow + PROVIDER_RUNTIME_CAPABILITY_EVIDENCE_MAX_AGE_MS + 1,
      ttlMs: 900_000,
    }),
    null,
  );
  // Tightened ttlMs is respected.
  assert.equal(
    getValidHostCapabilityEvidence(userId, host.id, "codex", {
      now: baseNow + 10_001,
      ttlMs: 10_000,
    }),
    null,
  );

  // Future clock skew > 60s fails closed.
  assert.equal(
    getValidHostCapabilityEvidence(userId, host.id, "codex", {
      now: baseNow - 60_001,
    }),
    null,
  );

  // Protocol drift actively overwrites prior supported row with all-unknown fail-closed evidence.
  const protocolDrift = await publishHostCapabilityInventory({
    userId,
    host,
    connectionEpoch: epoch,
    observation: fullObservation(baseNow + 1, { protocolVersion: "codex-cli 0.172.0" }),
    now: baseNow + 1,
  });
  assert.ok(protocolDrift);
  assert.deepEqual(protocolDrift.capabilities, {
    start: "unknown",
    events: "unknown",
    cancel: "unknown",
    collect: "unknown",
  });
  assert.equal(checkHostCapabilityEvidence(userId, host.id, "codex", { now: baseNow + 1 }).ok, false);

  // Re-establish supported, then verify inventoryRevision drift overwrites it.
  assert.ok(await publishHostCapabilityInventory({
    userId,
    host,
    connectionEpoch: epoch,
    observation: fullObservation(baseNow + 2),
    now: baseNow + 2,
  }));
  const inventoryDrift = await publishHostCapabilityInventory({
    userId,
    host,
    connectionEpoch: epoch,
    observation: fullObservation(baseNow + 3, { inventoryRevision: "codex-native-structured.v2" }),
    now: baseNow + 3,
  });
  assert.ok(inventoryDrift);
  assert.equal(checkHostCapabilityEvidence(userId, host.id, "codex", { now: baseNow + 3 }).ok, false);

  // Re-establish supported, then verify smuggled test-fixture / malformed payload overwrites it.
  assert.ok(await publishHostCapabilityInventory({
    userId,
    host,
    connectionEpoch: epoch,
    observation: fullObservation(baseNow + 4),
    now: baseNow + 4,
  }));
  const smuggledFixture = await publishHostCapabilityInventory({
    userId,
    host,
    connectionEpoch: epoch,
    observation: { ...fullObservation(baseNow + 5), source: "test-fixture" },
    now: baseNow + 5,
  });
  assert.ok(smuggledFixture);
  assert.equal(smuggledFixture.source, "host-report");
  assert.deepEqual(smuggledFixture.capabilities, {
    start: "unknown",
    events: "unknown",
    cancel: "unknown",
    collect: "unknown",
  });
  assert.equal(checkHostCapabilityEvidence(userId, host.id, "codex", { now: baseNow + 5 }).ok, false);

  // Agent host always fails closed even if all 4 methods claim supported.
  const agentEpoch = "epoch-agent-1";
  registerHostCapabilityEpoch(userId, agentHost.id, agentEpoch);
  const agentPublished = await publishHostCapabilityInventory({
    userId,
    host: agentHost,
    connectionEpoch: agentEpoch,
    observation: fullObservation(baseNow + 6),
    now: baseNow + 6,
  });
  assert.ok(agentPublished);
  assert.equal(agentPublished.transport, "unknown");
  assert.deepEqual(agentPublished.capabilities, {
    start: "unknown",
    events: "unknown",
    cancel: "unknown",
    collect: "unknown",
  });
  assert.equal(getValidHostCapabilityEvidence(userId, agentHost.id, "codex", { now: baseNow + 6 }), null);
  const agentCheck = checkHostCapabilityEvidence(userId, agentHost.id, "codex", { now: baseNow + 6 });
  assert.equal(agentCheck.ok, false);
  assert.equal(agentCheck.code, "provider_adapter_unverified");
});
