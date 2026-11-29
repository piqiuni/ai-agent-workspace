import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { HostConfig, HostRow } from "../src/db.js";
import type { HostConnectionRuntime } from "../src/rpc/host-connection.js";

const dataDir = path.join(os.tmpdir(), `codex-hub-ssh-forward-${crypto.randomUUID()}`);
fs.mkdirSync(dataDir, { recursive: true });
process.env.CODEX_HUB_DATA = dataDir;

const { HostConnection } = await import("../src/rpc/host-connection.js");
const { SshForwardManager } = await import("../src/rpc/sshForwardManager.js");

const sshConfig: HostConfig = {
  name: "fixture ssh",
  kind: "ssh",
  sshTarget: "fixture@127.0.0.1",
  sshPort: 2222,
  sshKeyPath: "C:\\fixture\\id_ed25519",
  sshKnownHostsPath: "C:\\fixture\\known_hosts",
  enabled: true,
};

interface FakeChild extends EventEmitter {
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  killed: boolean;
  stderr: PassThrough;
  kill: () => boolean;
}

interface SpawnRecord {
  command: string;
  args: string[];
  child: FakeChild;
  killed: boolean;
}

function fakeRuntime(options: { stubbornClose?: boolean } = {}) {
  const children: SpawnRecord[] = [];
  let nextPort = 45_678;
  let failSpawn = false;
  const runtime: Pick<HostConnectionRuntime, "spawn" | "availablePort"> & {
    waitForPort: (port: number, timeoutMs: number) => Promise<void>;
  } = {
    spawn(command: string, args: string[]) {
      if (failSpawn) throw new Error("ssh fixture could not start");
      const child = new EventEmitter() as FakeChild;
      child.exitCode = null;
      child.signalCode = null;
      child.killed = false;
      child.stderr = new PassThrough();
      const record: SpawnRecord = { command, args, child, killed: false };
      children.push(record);
      child.kill = () => {
        if (child.exitCode !== null) return false;
        record.killed = true;
        child.killed = true;
        child.exitCode = 0;
        if (!options.stubbornClose) child.emit("close", 0, null);
        return true;
      };
      return child as unknown as ReturnType<typeof import("node:child_process").spawn>;
    },
    async availablePort() {
      return nextPort++;
    },
    async waitForPort() {},
  };
  return {
    runtime,
    children,
    failSpawn(value: boolean) {
      failSpawn = value;
    },
  };
}

function exitChild(child: FakeChild, code: number): void {
  child.exitCode = code;
  child.emit("close", code, null);
}

function fullRuntime(
  base: Pick<HostConnectionRuntime, "spawn" | "availablePort">,
): HostConnectionRuntime {
  return {
    ...base,
    fetch: async () => new Response("", { status: 200 }),
    sleep: async () => {},
    now: Date.now,
    createWebSocketTransport() {
      throw new Error("fixture transport is unused");
    },
  };
}

test("concurrent leases share one SSH forward for the same remote port", async () => {
  const fake = fakeRuntime();
  const manager = new SshForwardManager(fake.runtime);
  const [first, second] = await Promise.all([
    manager.acquire("host-a", sshConfig, 5173),
    manager.acquire("host-a", sshConfig, 5173),
  ]);

  assert.equal(fake.children.length, 1);
  assert.equal(first.localPort, 45678);
  assert.equal(second.localPort, 45678);
  assert.equal(first.url, "ws://127.0.0.1:45678");
  assert.equal(second.url, first.url);

  const spawned = fake.children[0]!;
  assert.equal(spawned.command, "ssh");
  assert.ok(spawned.args.includes("-T"));
  assert.ok(spawned.args.includes("BatchMode=yes"));
  assert.ok(spawned.args.includes("ConnectTimeout=15"));
  assert.ok(spawned.args.includes("ServerAliveInterval=15"));
  assert.ok(spawned.args.includes("ServerAliveCountMax=3"));
  assert.deepEqual(
    spawned.args.slice(spawned.args.indexOf("-i"), spawned.args.indexOf("-i") + 2),
    ["-i", "C:\\fixture\\id_ed25519"],
  );
  assert.ok(spawned.args.includes("IdentitiesOnly=yes"));
  assert.ok(spawned.args.includes("StrictHostKeyChecking=yes"));
  assert.ok(spawned.args.includes("UserKnownHostsFile=C:\\fixture\\known_hosts"));
  assert.deepEqual(
    spawned.args.slice(spawned.args.indexOf("-p"), spawned.args.indexOf("-p") + 2),
    ["-p", "2222"],
  );
  assert.ok(spawned.args.includes("-N"));
  assert.ok(spawned.args.includes("ExitOnForwardFailure=yes"));
  assert.ok(spawned.args.includes("127.0.0.1:45678:127.0.0.1:5173"));
  assert.equal(spawned.args.at(-2), "--");
  assert.equal(spawned.args.at(-1), "fixture@127.0.0.1");
  assert.equal(spawned.args.some((arg) => arg.includes("CODEX_HOME")), false);

  first.release();
  assert.equal(spawned.killed, false);
  second.release();
  assert.equal(spawned.killed, true);
});

test("different remote ports get independent forwards and local ports", async () => {
  const fake = fakeRuntime();
  const manager = new SshForwardManager(fake.runtime);
  const first = await manager.acquire("host-a", sshConfig, 5173);
  const second = await manager.acquire("host-a", sshConfig, 6000);

  assert.equal(fake.children.length, 2);
  assert.equal(first.localPort, 45678);
  assert.equal(second.localPort, 45679);
  assert.ok(fake.children[0]!.args.includes("127.0.0.1:45678:127.0.0.1:5173"));
  assert.ok(fake.children[1]!.args.includes("127.0.0.1:45679:127.0.0.1:6000"));

  first.release();
  assert.equal(fake.children[0]!.killed, true);
  assert.equal(fake.children[1]!.killed, false);
  second.release();
});

test("an unexpected forward exit closes only the bound tunnel", async () => {
  const fake = fakeRuntime();
  const manager = new SshForwardManager(fake.runtime);
  const closedTunnels: Array<{ localPort: number; remotePort: number; reason: string }> = [];
  manager.subscribe((event) =>
    closedTunnels.push({
      localPort: event.localPort,
      remotePort: event.remotePort,
      reason: event.reason,
    }),
  );
  const bound = await manager.acquire("host-a", sshConfig, 5173);
  const other = await manager.acquire("host-b", sshConfig, 6000);

  exitChild(fake.children[0]!.child, 255);
  assert.equal(bound.alive, false);
  assert.equal(other.alive, true);
  assert.deepEqual(closedTunnels, [
    { localPort: 45678, remotePort: 5173, reason: "exited" },
  ]);
  assert.equal(fake.children[1]!.killed, false);

  bound.release();
  other.release();
});

test("release after an exit does not kill a replacement forward", async () => {
  const fake = fakeRuntime();
  const manager = new SshForwardManager(fake.runtime);
  const stale = await manager.acquire("host-a", sshConfig, 5173);
  exitChild(fake.children[0]!.child, 1);

  const replacement = await manager.acquire("host-a", sshConfig, 5173);
  assert.equal(fake.children.length, 2);
  assert.equal(replacement.localPort, 45679);
  stale.release();
  assert.equal(fake.children[1]!.killed, false);
  replacement.release();
  assert.equal(fake.children[1]!.killed, true);
});

test("closeHost and closeAll stop only their own forwards", async () => {
  const fake = fakeRuntime();
  const manager = new SshForwardManager(fake.runtime);
  const hostA = await manager.acquire("host-a", sshConfig, 5173);
  const hostB1 = await manager.acquire("host-b", sshConfig, 5173);
  const hostB2 = await manager.acquire("host-b", sshConfig, 6000);

  await manager.closeHost("host-b");
  assert.equal(fake.children[0]!.killed, false);
  assert.equal(fake.children[1]!.killed, true);
  assert.equal(fake.children[2]!.killed, true);
  assert.equal(hostA.alive, true);
  assert.equal(hostB1.alive, false);
  assert.equal(hostB2.alive, false);

  await manager.closeAll();
  assert.equal(fake.children[0]!.killed, true);
  assert.equal(hostA.alive, false);
});

test("disabled Hosts and invalid targets fail before spawning", async () => {
  const fake = fakeRuntime();
  const manager = new SshForwardManager(fake.runtime);

  await assert.rejects(
    manager.acquire("host-a", { ...sshConfig, enabled: false }, 5173),
    /host is disabled/,
  );
  await assert.rejects(
    manager.acquire("host-a", { ...sshConfig, sshTarget: "" }, 5173),
    /sshTarget is required/,
  );
  await assert.rejects(manager.acquire("host-a", sshConfig, 0), /between 1 and 65535/);
  assert.equal(fake.children.length, 0);

  fake.failSpawn(true);
  await assert.rejects(manager.acquire("host-a", sshConfig, 5173), /could not start/);
  fake.failSpawn(false);
  const recovered = await manager.acquire("host-a", sshConfig, 5173);
  assert.equal(fake.children.length, 1);
  assert.equal(fake.children[0]!.args.includes("127.0.0.1:45679:127.0.0.1:5173"), true);
  recovered.release();
});

test("forward readiness failure cleans the spawned SSH child", async () => {
  const fake = fakeRuntime();
  fake.runtime.waitForPort = async () => {
    throw new Error("listener did not become ready");
  };
  const manager = new SshForwardManager(fake.runtime);

  await assert.rejects(
    manager.acquire("host-a", sshConfig, 5173),
    /listener did not become ready/,
  );
  assert.equal(fake.children.length, 1);
  assert.equal(fake.children[0]!.killed, true);
});

test("HostConnection closeAsync owns and clears service forwards", async () => {
  const fake = fakeRuntime();
  const row: HostRow = {
    id: "host-ssh-forward",
    userId: "fixture-user",
    config: sshConfig,
    createdAt: 1,
    updatedAt: 1,
  };
  const connection = new HostConnection(row, fullRuntime(fake.runtime));
  const lease = await connection.forwards.acquire(row.id, sshConfig, 5173);
  connection.state.status = "online";
  assert.equal(connection.connected, false);

  exitChild(fake.children[0]!.child, 7);
  assert.equal(lease.alive, false);
  assert.equal(connection.state.status, "online");
  assert.equal(connection.connected, false);

  const duringShutdown = await connection.forwards.acquire(row.id, sshConfig, 6000);
  await connection.closeAsync();
  assert.equal(fake.children[1]!.killed, true);
  assert.equal(duringShutdown.alive, false);
  await assert.rejects(
    connection.forwards.acquire(row.id, sshConfig, 7000),
    /forward manager is closed/,
  );
});

test("close does not wait forever for a stubborn SSH child", async () => {
  const fake = fakeRuntime({ stubbornClose: true });
  const manager = new SshForwardManager(fake.runtime, { closeTimeoutMs: 25 });
  const lease = await manager.acquire("host-a", sshConfig, 5173);
  await manager.closeAll();
  assert.equal(fake.children[0]!.killed, true);
  assert.equal(lease.alive, false);
});
