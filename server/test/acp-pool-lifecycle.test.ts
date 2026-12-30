import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-acp-pool-676-"));
process.env.CODEX_HUB_DATA = path.join(tmpRoot, "data");
process.env.CODEX_HUB_SECRET = "acp-pool-676-secret";

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const acp = await import("../src/providers/acp.js");
const { sessions } = await import("../src/providers/acp/sessionStore.js");
const { HostConnection } = await import("../src/rpc/host-connection.js");
const { connectionFor, dropConnection, reapIdleLocalConnections } = await import("../src/hub.js");
const { forceKillProcessTree } = await import("../src/providers/codex/ephemeralStdio.js");

const user = dbMod.createUser({
  id: "u-acp-676",
  username: "acp676",
  passwordHash: authMod.hashPassword("pw-123456"),
  role: "admin",
});

function fakeAcpScriptPath(name: string): string {
  const file = path.join(tmpRoot, `${name}.mjs`);
  fs.writeFileSync(
    file,
    `
import readline from "node:readline";
let nextId = 1;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, sessionCapabilities: { fork: {} } },
    }) + "\\n");
    return;
  }
  if (msg.method === "session/new") {
    const id = "s-" + (nextId++) + "-" + process.pid;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: id } }) + "\\n");
    return;
  }
  if (msg.method === "session/fork") {
    const id = "fork-" + (nextId++) + "-" + process.pid;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: id } }) + "\\n");
    return;
  }
  if (msg.method === "session/prompt") {
    // stay active until canceled or killed
    return;
  }
  if (msg.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  }
});
`,
    "utf8",
  );
  return file;
}

const fakeScript = fakeAcpScriptPath("fake-acp");

test.after(() => {
  acp.closeAllAcpSessions();
  acp.resetAcpPoolLimits();
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* SQLite WAL handle may stay open briefly on Windows */
  }
});

test("#676 empty ACP session (turns.length === 0) auto-releases after TTL", async () => {
  acp.closeAllAcpSessions();
  acp.resetAcpPoolLimits();
  const host = dbMod.insertHost(user.id, "h-acp-empty", {
    name: "Local Empty",
    kind: "local",
    enabled: true,
  });
  const state = await acp.createAcpSession(
    user.id,
    host,
    tmpRoot,
    { command: process.execPath, args: [fakeScript] },
    { idleReleaseMs: 80 },
  );
  assert.equal(state.turns.length, 0);
  assert.equal(acp.acpPoolStats().empty, 1);

  await delay(220);
  assert.equal(acp.acpSessionFor(user.id, host.id, state.canonicalId), null);
  assert.equal(state.adapter.alive, false);
  assert.equal(acp.acpPoolStats().entries, 0);
});

test("#676 ACP pool enforces per-host and global caps via LRU idle eviction and fails 429 when all busy", async () => {
  acp.closeAllAcpSessions();
  acp.setAcpPoolLimits({ maxPerHost: 2, maxGlobal: 3 });
  const h1 = dbMod.insertHost(user.id, "h-acp-cap-1", { name: "Cap1", kind: "local", enabled: true });
  const h2 = dbMod.insertHost(user.id, "h-acp-cap-2", { name: "Cap2", kind: "local", enabled: true });
  const launch = { command: process.execPath, args: [fakeScript] };

  const s1 = await acp.createAcpSession(user.id, h1, tmpRoot, launch, { idleReleaseMs: 60_000 });
  s1.lastAccessedAt = 100;
  const s2 = await acp.createAcpSession(user.id, h1, tmpRoot, launch, { idleReleaseMs: 60_000 });
  s2.lastAccessedAt = 200;

  // 3rd session on h1 evicts oldest idle s1.
  const s3 = await acp.createAcpSession(user.id, h1, tmpRoot, launch, { idleReleaseMs: 60_000 });
  s3.lastAccessedAt = 300;
  assert.equal(sessions.has(`${user.id}:${h1.id}:${s1.canonicalId}`), false);
  assert.equal(s1.adapter.alive, false);
  assert.equal(sessions.has(`${user.id}:${h1.id}:${s2.canonicalId}`), true);
  assert.equal(sessions.has(`${user.id}:${h1.id}:${s3.canonicalId}`), true);

  // Mark s2 and s3 busy -> 3rd on h1 must fail 429 without killing active turns.
  s2.status = "running";
  s3.status = "running";
  await assert.rejects(
    () => acp.createAcpSession(user.id, h1, tmpRoot, launch, { idleReleaseMs: 60_000 }),
    (err: unknown) => {
      const e = err as { status?: number; code?: string };
      return e.status === 429 && e.code === "resource_exhausted";
    },
  );
  assert.equal(s2.adapter.alive, true);
  assert.equal(s3.adapter.alive, true);

  // Global cap (3): create 1 on h2 -> succeeds; mark busy -> 2nd on h2 must fail 429.
  const s4 = await acp.createAcpSession(user.id, h2, tmpRoot, launch, { idleReleaseMs: 60_000 });
  s4.status = "waiting";
  await assert.rejects(
    () => acp.createAcpSession(user.id, h2, tmpRoot, launch, { idleReleaseMs: 60_000 }),
    (err: unknown) => (err as { status?: number }).status === 429,
  );
  acp.closeAllAcpSessions();
  acp.resetAcpPoolLimits();
});

test("#676 shared adapter stays alive until last referencing fork/parent session closes", async () => {
  acp.closeAllAcpSessions();
  acp.resetAcpPoolLimits();
  const host = dbMod.insertHost(user.id, "h-acp-fork", { name: "Fork", kind: "local", enabled: true });
  const parent = await acp.createAcpSession(
    user.id,
    host,
    tmpRoot,
    { command: process.execPath, args: [fakeScript] },
    { idleReleaseMs: 60_000 },
  );
  const child = await acp.forkAcpSession(user.id, host, parent.acpSessionId, tmpRoot, {
    idleReleaseMs: 60_000,
  });
  assert.equal(child.sharedAdapter, true);
  assert.equal(child.adapter, parent.adapter);

  // Releasing parent while child is alive must NOT kill the shared adapter.
  assert.equal(acp.releaseIdleAcpSession(parent), true);
  assert.equal(child.adapter.alive, true);

  // Closing the last referencing child closes the shared adapter.
  assert.equal(acp.closeAcpSession(user.id, host.id, child.canonicalId), true);
  assert.equal(child.adapter.alive, false);
});

test("#676 HostConnection.canSleepForIdle covers multi-profile local and SSH managed hosts", () => {
  const localA = dbMod.insertHost(user.id, "h-sleep-local-a", { name: "LocalA", kind: "local", codexHome: path.join(tmpRoot, "a"), enabled: true });
  const sshHost = dbMod.insertHost(user.id, "h-sleep-ssh", { name: "RemoteSSH", kind: "ssh", sshTarget: "u@example", enabled: true });
  const connLocal = new HostConnection(localA);
  const connSsh = new HostConnection(sshHost);
  const fakeTransport = { closed: false, close() { this.closed = true; }, request: async () => ({}), respond() {}, onNotification: () => () => {}, onRequest: () => () => {} };
  Object.assign(connLocal as unknown as Record<string, unknown>, { transport: fakeTransport, lastUsedAt: 100 });
  Object.assign(connSsh as unknown as Record<string, unknown>, { transport: fakeTransport, lastUsedAt: 100 });
  assert.equal(connLocal.canSleepForIdle(10_200, 10_000), true);
  assert.equal(connSsh.canSleepForIdle(10_200, 10_000), true);
  assert.equal(connSsh.canSleepForIdle(5_000, 10_000), false);
  // hub-level reaper honors SSH idle threshold and active terminals callback.
  const registered = connectionFor(user.id, sshHost);
  Object.assign(registered as unknown as Record<string, unknown>, { transport: { ...fakeTransport, closed: false }, lastUsedAt: 100 });
  assert.equal(reapIdleLocalConnections(20_000, 10_000, (id) => id === sshHost.id, 10_000), 0);
  assert.equal(reapIdleLocalConnections(20_000, 10_000, () => false, 10_000), 1);
  dropConnection(user.id, sshHost.id);
  // forceKillProcessTree delegates cleanly to terminateProcessTree without throwing on exited child.
  forceKillProcessTree({ pid: undefined, exitCode: 0, kill: () => false } as never);
});
