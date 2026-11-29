import assert from "node:assert/strict";
import test from "node:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { prepareServerDist } from "./dist-fixture.ts";

const distDir = prepareServerDist();
const distModule = (name: string) => pathToFileURL(path.join(distDir, name)).href;

const dataDir = path.join(os.tmpdir(), `codex-hub-disabled-${crypto.randomUUID()}`);
fs.mkdirSync(dataDir, { recursive: true });
process.env.CODEX_HUB_DATA = dataDir;

test("compiled disabled guards load", () => {
  assert.ok(fs.existsSync(path.join(distDir, "hostDisabled.js")));
});

test("disabled Host primitives refuse without spawning", async () => {
  const {
    HostConnection,
    runRemote,
    runRemoteAsync,
    runRemoteInput,
  } = await import(distModule("rpc/host-connection.js"));
  const { HostDisabledError } = await import(distModule("hostDisabled.js"));
  const { connectionFor, observedConnectionFor } = await import(distModule("hub.js"));

  const config = {
    name: "disabled fixture",
    kind: "ssh",
    sshTarget: "fixture.invalid",
    enabled: false,
  };

  assert.throws(() => runRemote(config, ["true"]), HostDisabledError);
  await assert.rejects(runRemoteAsync(config, ["true"]), HostDisabledError);
  assert.throws(() => runRemoteInput(config, ["cat"], Buffer.from("")), HostDisabledError);

  let spawnCalls = 0;
  let fetchCalls = 0;
  const runtime = {
    spawn: (() => {
      spawnCalls += 1;
      throw new Error("spawn must not run for a disabled Host");
    }) as unknown as typeof import("node:child_process").spawn,
    fetch: (async () => {
      fetchCalls += 1;
      throw new Error("fetch must not run for a disabled Host");
    }) as typeof fetch,
    sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    now: Date.now,
    availablePort: async () => 1,
    createWebSocketTransport: (() => {
      throw new Error("transport must not open for a disabled Host");
    }) as never,
  };

  const host = {
    id: "disabled-host",
    userId: "disabled-user",
    config,
    createdAt: 0,
    updatedAt: 0,
  };
  const connection = new HostConnection(host as never, runtime as never);
  await assert.rejects(connection.ensureConnected(), HostDisabledError);
  assert.equal(connection.connected, false);
  assert.equal(spawnCalls, 0);
  assert.equal(fetchCalls, 0);

  assert.throws(() => connectionFor("disabled-user", host as never), HostDisabledError);
  assert.equal(observedConnectionFor("disabled-user", "disabled-host"), undefined);
});

test("disabled Host blocks agent adapters before sending frames", async () => {
  const { agentExecForConfig, agentQueueForConfig, agentServiceForConfig, agentTailForConfig } =
    await import(distModule("agents.js"));
  const { HostDisabledError } = await import(distModule("hostDisabled.js"));
  const config = {
    name: "disabled agent",
    kind: "agent",
    agentId: "missing-agent",
    agentAlias: "missing",
    enabled: false,
  };

  await assert.rejects(agentExecForConfig(config, "echo hi", "/"), HostDisabledError);
  await assert.rejects(agentQueueForConfig(config, "thread-1", "hello"), HostDisabledError);
  await assert.rejects(agentServiceForConfig(config, {}), HostDisabledError);
  await assert.rejects(agentTailForConfig(config, "/tmp/log", 100), HostDisabledError);
});

test("disabled Host blocks AGY before touching agent state", async () => {
  const { interruptAgyConversation, listAgyConversations, openAgyConversation, sendAgyMessage } =
    await import(distModule("agy.js"));
  const { HostDisabledError } = await import(distModule("hostDisabled.js"));
  const host = {
    id: "disabled-agy",
    userId: "disabled-user",
    config: {
      name: "disabled agy",
      kind: "agent",
      providers: ["agy"],
      agentId: "missing-agent",
      agentAlias: "missing",
      enabled: false,
    },
    createdAt: 0,
    updatedAt: 0,
  };

  await assert.rejects(listAgyConversations("disabled-user", host as never), HostDisabledError);
  await assert.rejects(
    openAgyConversation("disabled-user", host as never, "agy:00000000-0000-0000-0000-000000000000"),
    HostDisabledError,
  );
  await assert.rejects(
    sendAgyMessage(
      "disabled-user",
      host as never,
      "agy:00000000-0000-0000-0000-000000000000",
      "hello",
    ),
    HostDisabledError,
  );
  await assert.rejects(
    interruptAgyConversation(
      "disabled-user",
      host as never,
      "agy:00000000-0000-0000-0000-000000000000",
    ),
    HostDisabledError,
  );
});

test("disabled Host blocks Claude discovery before reading metadata", async () => {
  const { discoverClaudeSessions } = await import(distModule("claude.js"));
  const { HostDisabledError } = await import(distModule("hostDisabled.js"));

  await assert.rejects(
    discoverClaudeSessions({
      name: "disabled claude",
      kind: "local",
      claudeHome: path.join(dataDir, "does-not-exist"),
      enabled: false,
    }),
    HostDisabledError,
  );
});
