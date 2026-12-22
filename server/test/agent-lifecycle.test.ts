import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { prepareServerDist } from "./dist-fixture.ts";

const repo = path.resolve(import.meta.dirname, "..", "..");
const distDir = prepareServerDist();
const distModule = (name: string) => pathToFileURL(path.join(distDir, name)).href;
const dataDir = path.join(os.tmpdir(), `codex-hub-agent-lifecycle-${crypto.randomUUID()}`);
fs.mkdirSync(dataDir, { recursive: true });
process.env.CODEX_HUB_DATA = dataDir;

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("Agent connector lifecycle stops timers and settles pending runtime RPCs", async (t) => {
  const { HostRuntime, LifecycleController } = await import(
    pathToFileURL(path.join(repo, "agent", "codex-hub-agent.mjs")).href
  );

  const cleanups: Array<() => void> = [];
  t.mock.timers.enable({ apis: ["setInterval"] });
  try {
    const lifecycle = new LifecycleController();
    cleanups.push(() => { lifecycle.stop("test cleanup"); });
    let ticks = 0;
    lifecycle.interval(() => {
      ticks += 1;
    }, 10);
    t.mock.timers.tick(20);
    assert.equal(ticks, 2, "the interval should run before stop");
    lifecycle.stop("fixture shutdown");
    const ticksAtStop = ticks;
    t.mock.timers.tick(35);
    assert.equal(ticks, ticksAtStop, "stop must clear the interval");
    assert.equal(lifecycle.activeTimerCount, 0);

    lifecycle.start();
    const sleeping = lifecycle.sleep(30);
    assert.equal(await sleeping, true, "a sleep created while running still resolves normally");
    const sleeper = new LifecycleController();
    cleanups.push(() => { sleeper.stop("test cleanup"); });
    const interrupted = sleeper.sleep(5_000);
    sleeper.stop("fixture shutdown");
    assert.equal(await interrupted, false, "stop must resolve a pending sleep instead of waiting");

    const runtime = new HostRuntime("fixture", 9100, 10100, {
      onHostState: () => {},
      onNotification: () => {},
      onServerRequest: () => {},
      onServiceSocket: () => {},
      onAgyEvent: () => {},
    }, true);
    cleanups.push(() => { runtime.stop("test cleanup"); });
    runtime.socket = {
      send: () => {},
      close: () => {},
      readyState: 1,
    };
    const pending = runtime.request("thread/list", {}, 60_000);
    pending.catch(() => undefined);
    runtime.stop("fixture shutdown");
    await assert.rejects(pending, /fixture shutdown/);
    assert.equal(runtime.pending.size, 0);
    assert.equal(runtime.lifecycle.activeTimerCount, 0);
  } finally {
    for (const cleanup of cleanups.reverse()) cleanup();
    t.mock.timers.reset();
  }
});

test("Agent approvals keep bounded dedupe across reconnect and pending RPCs settle on disconnect", async () => {
  const {
    agentHostState,
    agentTokenHash,
    agentTransportFor,
    clearAgentRequestHistory,
    dropAgentSocket,
    handleAgentFrame,
    hostIdForAlias,
    pollAgentFrames,
  } = await import(distModule("agents.js"));
  const { createUser, insertAgent } = await import(distModule("db.js"));

  const userId = "agent-lifecycle-user";
  const agentId = crypto.randomUUID();
  const token = crypto.randomBytes(16).toString("base64url");
  const instanceId = `lifecycle-${crypto.randomUUID()}`;
  createUser({ id: userId, username: userId, passwordHash: "fixture", role: "member" });
  insertAgent(userId, agentId, "lifecycle fixture", agentTokenHash(token));

  const first = pollAgentFrames(token, instanceId);
  assert.ok(first);
  const hostId = hostIdForAlias(agentId, "fixture");
  handleAgentFrame(first.session, {
    t: "hello",
    instanceId,
    hosts: [{ alias: "fixture", label: "Lifecycle fixture", state: "online" }],
  });
  const transport = agentTransportFor(userId, hostId);
  assert.ok(transport);
  const requests: Array<Record<string, unknown>> = [];
  transport.setHandlers({
    onServerRequest: (event) => requests.push(event as Record<string, unknown>),
    onNotification: () => {},
  });

  handleAgentFrame(first.session, {
    t: "srvReq",
    hostId,
    id: "approval-one",
    method: "item/commandExecution/requestApproval",
    params: {},
    requestScope: "connection",
  });
  handleAgentFrame(first.session, {
    t: "srvReq",
    hostId,
    id: "approval-one",
    method: "item/commandExecution/requestApproval",
    params: {},
    requestScope: "connection",
  });
  assert.equal(requests.length, 1, "a repeated approval identity must be ignored");

  const pending = transport.request("thread/list", {}, 60_000);
  const sent = pollAgentFrames(token, instanceId)?.frames.filter((frame) => frame.t === "rpc") ?? [];
  assert.equal(sent.length, 1, "the read-only request is sent once");
  dropAgentSocket(agentId, first.session);
  await assert.rejects(pending, /agent disconnected/);
  assert.deepEqual(agentHostState(userId, hostId), {
    state: "offline",
    error: "agent is not connected",
  });

  const reconnected = pollAgentFrames(token, instanceId);
  assert.ok(reconnected);
  handleAgentFrame(reconnected.session, {
    t: "hello",
    instanceId,
    hosts: [{ alias: "fixture", label: "Lifecycle fixture", state: "online" }],
  });
  const nextTransport = agentTransportFor(userId, hostId);
  assert.ok(nextTransport);
  const replayed: Array<Record<string, unknown>> = [];
  nextTransport.setHandlers({
    onServerRequest: (event) => replayed.push(event as Record<string, unknown>),
    onNotification: () => {},
  });
  handleAgentFrame(reconnected.session, {
    t: "srvReq",
    hostId,
    id: "approval-one",
    method: "item/commandExecution/requestApproval",
    params: {},
    requestScope: "connection",
  });
  assert.equal(replayed.length, 0, "reconnect must retain invalidated approval identities");
  handleAgentFrame(reconnected.session, {
    t: "srvReq",
    hostId,
    id: "approval-two",
    method: "item/commandExecution/requestApproval",
    params: {},
    requestScope: "connection",
  });
  assert.equal(replayed.length, 1);

  for (let index = 0; index < 2_050; index += 1) {
    handleAgentFrame(reconnected.session, {
      t: "srvReq",
      hostId,
      id: `bounded-${index}`,
      method: "item/commandExecution/requestApproval",
      params: {},
      requestScope: "connection",
    });
  }
  assert.equal(reconnected.session.seenServerRequests.size, 2_000);

  const capped = [];
  for (let index = 0; index < 300; index += 1) {
    capped.push(nextTransport.request("thread/list", {}, 60_000).catch((error) => error as Error));
  }
  dropAgentSocket(agentId, reconnected.session);
  const settled = await Promise.all(capped);
  assert.ok(settled.every((entry) => entry instanceof Error));
  assert.ok(
    settled.some((entry) => /agent disconnected/.test(entry.message)),
    "disconnect must settle accepted pending RPCs",
  );
  assert.ok(
    settled.some((entry) => /too many pending|budget exhausted/.test(entry.message)),
    "pending RPCs must stay bounded",
  );
  clearAgentRequestHistory(agentId);
});

test("non-local Agent telemetry is unsupported, not offline", async () => {
  const {
    AGENT_TELEMETRY_LOCAL_ONLY,
    clearHostTelemetry,
    sampleHostTelemetry,
  } = await import(distModule("telemetry.js"));
  const { rankHostRecommendations } = await import(distModule("hostRecommendation.js"));

  const host = {
    id: `agent-telemetry-${crypto.randomUUID()}`,
    userId: "agent-lifecycle-user",
    config: {
      name: "Remote Agent",
      kind: "agent",
      agentId: "missing",
      agentAlias: "devbox",
    },
    createdAt: 0,
    updatedAt: 0,
  };
  clearHostTelemetry(host.userId, host.id);
  const telemetry = await sampleHostTelemetry(host.userId, host as never, 1_000_000);
  assert.equal(telemetry.status, "unsupported");
  assert.equal(telemetry.error, AGENT_TELEMETRY_LOCAL_ONLY);
  assert.equal(telemetry.sampledAt, null);
  assert.equal(telemetry.expiresAt, null);

  const ranked = rankHostRecommendations(
    [{ id: host.id, name: host.config.name, kind: "agent", enabled: true, status: "online" }],
    new Map([[host.id, telemetry]]),
    1_000_000,
  );
  assert.equal(ranked.recommendations.length, 0);
  assert.equal(ranked.excluded[0]?.code, "unsupported");
  assert.equal(ranked.excluded[0]?.detail, AGENT_TELEMETRY_LOCAL_ONLY);
  assert.deepEqual(ranked.excluded[0]?.telemetry, {
    status: "unsupported",
    fresh: false,
    sampledAt: null,
    expiresAt: null,
    ageMs: null,
  });
  clearHostTelemetry(host.userId, host.id);
});

test("Windows Agent runtime telemetry is unsupported, not offline", async () => {
  const {
    AGENT_TELEMETRY_WINDOWS_UNSUPPORTED,
    clearHostTelemetry,
    sampleHostTelemetry,
  } = await import(distModule("telemetry.js"));
  const { rankHostRecommendations } = await import(distModule("hostRecommendation.js"));

  const host = {
    id: `agent-windows-telemetry-${crypto.randomUUID()}`,
    userId: "agent-lifecycle-user",
    config: {
      name: "Windows Agent",
      kind: "agent",
      agentId: "missing",
      agentAlias: "local",
      platform: "win32",
    },
    createdAt: 0,
    updatedAt: 0,
  };
  clearHostTelemetry(host.userId, host.id);
  const telemetry = await sampleHostTelemetry(host.userId, host as never, 1_000_000);
  assert.equal(telemetry.status, "unsupported");
  assert.equal(telemetry.error, AGENT_TELEMETRY_WINDOWS_UNSUPPORTED);
  assert.equal(telemetry.sampledAt, null);
  assert.equal(telemetry.expiresAt, null);
  assert.equal(telemetry.cpuPercent, null);
  assert.equal(telemetry.memory, null);
  assert.equal(telemetry.disk, null);

  const ranked = rankHostRecommendations(
    [{ id: host.id, name: host.config.name, kind: "agent", enabled: true, status: "online" }],
    new Map([[host.id, telemetry]]),
    1_000_000,
  );
  assert.equal(ranked.recommendations.length, 0);
  assert.equal(ranked.excluded[0]?.code, "unsupported");
  assert.equal(ranked.excluded[0]?.detail, AGENT_TELEMETRY_WINDOWS_UNSUPPORTED);

  clearHostTelemetry(host.userId, host.id);
});

test("Agent RPCs are never auto-replayed on the same identity", async () => {
  const {
    agentTokenHash,
    agentTransportFor,
    dropAgentSocket,
    handleAgentFrame,
    hostIdForAlias,
    pollAgentFrames,
  } = await import(distModule("agents.js"));
  const { insertAgent } = await import(distModule("db.js"));

  const userId = "agent-lifecycle-user";
  const agentId = crypto.randomUUID();
  const token = crypto.randomBytes(16).toString("base64url");
  const instanceId = `replay-${crypto.randomUUID()}`;
  insertAgent(userId, agentId, "replay fixture", agentTokenHash(token));
  const registered = pollAgentFrames(token, instanceId);
  assert.ok(registered);
  const hostId = hostIdForAlias(agentId, "fixture");
  handleAgentFrame(registered.session, {
    t: "hello",
    instanceId,
    hosts: [{ alias: "fixture", label: "Replay fixture", state: "online" }],
  });
  const transport = agentTransportFor(userId, hostId);
  assert.ok(transport);

  const pending = transport.request("turn/start", {}, 60_000).catch((error) => error as Error);
  const first = pollAgentFrames(token, instanceId)?.frames.filter((frame) => frame.t === "rpc") ?? [];
  assert.equal(first.length, 1);
  await delay(8_500);
  const later = pollAgentFrames(token, instanceId)?.frames.filter((frame) => frame.t === "rpc") ?? [];
  assert.equal(later.length, 0, "a write must not be replayed without an idempotency contract");
  dropAgentSocket(agentId, registered.session);
  assert.match((await pending).message, /agent disconnected/);
});
