import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "workspace-codex-ssh-terminal-"));
process.env.CODEX_HUB_DATA = temp;

const {
  db,
  createUser,
  insertHost,
  insertWorkspace,
  savePathMapping,
} = await import("../src/db.js");
const {
  closeCodexTerminals,
  codexTerminalErrorResponse,
  codexTerminalResponse,
  openCodexTerminal,
  prepareTerminalLaunch,
} = await import("../src/codexTerminal.js");
const {
  codexVersionFromOutput,
  codexVersionFromUserAgent,
  removeSshTerminalSpawnDir,
  resolveGatewayCodexBinary,
} = await import("../src/codexTerminalPrereq.js");
const { registerManagedCodexInput } = await import("../src/codexInput.js");
const {
  HostConnection,
  MANAGED_REMOTE_CLEANUP_BUDGET_MS,
} = await import("../src/rpc/host-connection.js");
import type { HostRow } from "../src/db.js";
import type { HostConnectionRuntime } from "../src/rpc/host-connection.js";

const platform = process.platform === "win32" ? "win32" : "posix";
const caseSensitivity =
  process.platform === "win32"
    ? "insensitive"
    : process.platform === "darwin"
      ? "unknown"
      : "sensitive";

createUser({
  id: "user-codex-ssh-terminal",
  username: "codex-ssh-terminal-fixture",
  passwordHash: "unused",
  role: "admin",
});

const managedSshHost = insertHost("user-codex-ssh-terminal", "host-ssh-managed", {
  name: "managed ssh terminal fixture",
  kind: "ssh",
  sshTarget: "fixture@127.0.0.1",
  sshPort: 2222,
  codexSshTransport: "managed-websocket",
  codexHome: "/tmp/remote-codex-home",
  codexBin: "/opt/codex/bin/codex",
});

const proxySshHost = insertHost("user-codex-ssh-terminal", "host-ssh-proxy", {
  name: "proxy ssh terminal fixture",
  kind: "ssh",
  sshTarget: "fixture@127.0.0.1",
});

const disabledSshHost = insertHost("user-codex-ssh-terminal", "host-ssh-disabled", {
  name: "disabled ssh terminal fixture",
  kind: "ssh",
  sshTarget: "fixture@127.0.0.1",
  codexSshTransport: "managed-websocket",
  enabled: false,
});

const root = fs.mkdtempSync(path.join(tempBase, "codex-ssh-terminal-root-"));

function registerWorkspace(host: HostRow, id: string): void {
  insertWorkspace({
    id,
    userId: host.userId,
    projectId: null,
    hostId: host.id,
    cwd: root,
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  savePathMapping({
    userId: host.userId,
    hostId: host.id,
    workspaceId: id,
    localRoot: null,
    hostRoot: fs.realpathSync(root),
    state: "verified",
    platform,
    caseSensitivity,
    homePath: null,
    verifiedAt: Date.now(),
    errorCode: null,
    error: null,
  });
}

registerWorkspace(managedSshHost, "workspace-ssh-managed");

/**
 * Put a platform-valid `codex` stub on PATH so Gateway binary resolution is
 * covered on runners (CI) without a real Codex CLI.
 */
function installGatewayCodexStub(): () => void {
  const dir = path.join(temp, "gateway-codex-bin");
  fs.mkdirSync(dir, { recursive: true });
  const stub = path.join(dir, process.platform === "win32" ? "codex.exe" : "codex");
  fs.writeFileSync(stub, "");
  if (process.platform !== "win32") fs.chmodSync(stub, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${previousPath ?? ""}`;
  return () => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  };
}

// No unit test in this file may reach a real PTY. The monkeypatched spawner
// exposes a controllable fake so lifecycle tests never create a process.
interface FakePty {
  onData(listener: (data: string) => void): void;
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): void;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  exit(code: number): void;
}

const ptyModule = (await import("node-pty")) as unknown as {
  spawn: (...args: unknown[]) => unknown;
};
const realSpawn = ptyModule.spawn;
let spawnCalls = 0;
let spawnShouldFail = false;

function fakePty(): FakePty {
  let exitListener: ((event: { exitCode: number; signal?: number }) => void) | null = null;
  const child: FakePty = {
    onData() {},
    onExit(listener) {
      exitListener = listener;
    },
    write() {},
    resize() {},
    kill() {
      child.exit(0);
    },
    exit(code) {
      exitListener?.({ exitCode: code });
    },
  };
  return child;
}

ptyModule.spawn = (() => {
  spawnCalls += 1;
  if (spawnShouldFail) throw new Error("PTY spawn failed in the SSH terminal fixture");
  return fakePty();
}) as typeof ptyModule.spawn;

test.after(async () => {
  ptyModule.spawn = realSpawn;
  db.close();
  const target = await realpath(temp);
  assert.equal(path.dirname(target), tempBase);
  assert.match(path.basename(target), /^workspace-codex-ssh-terminal-/);
  await rm(target, { recursive: true, force: true });
});

function assertConflict(error: unknown, message: RegExp): boolean {
  return (
    error instanceof Error &&
    (error as { code?: string }).code === "conflict" &&
    message.test(error.message)
  );
}

function stubConnection(
  target: Array<{
    kind: "local" | "ssh";
    url: string;
    token: string;
    binary: string;
    serverVersion: string | null;
    codexHome?: string;
  }> | {
    kind: "local" | "ssh";
    url: string;
    token: string;
    binary: string;
    serverVersion: string | null;
    codexHome?: string;
  },
  threadId = "fixture-thread",
) {
  const targets = Array.isArray(target) ? target : [target];
  let targetCalls = 0;
  let requests = 0;
  return {
    connection: {
      connected: true,
      async managedCodexTerminalTarget() {
        const next = targets[Math.min(targetCalls, targets.length - 1)];
        targetCalls += 1;
        return next;
      },
      async request<T>(method: string): Promise<T> {
        requests += 1;
        if (method === "thread/turns/list") return { data: [{ id: "fixture-turn" }] } as T;
        if (method === "thread/read") {
          return { thread: { id: threadId, cwd: root, status: { type: "idle" } } } as T;
        }
        if (method === "thread/queue/list") return { data: [], nextCursor: null } as T;
        throw new Error(`unexpected terminal fixture request: ${method}`);
      },
      listPendingRequests() {
        return [];
      },
    },
    requests: () => requests,
    targetCalls: () => targetCalls,
  };
}

test("SSH proxy transport is refused before any connection or PTY", async () => {
  await assert.rejects(
    openCodexTerminal(proxySshHost, proxySshHost.userId, "fixture-thread"),
    (error: unknown) =>
      assertConflict(error, /managed app-server transport/),
  );
  assert.equal(spawnCalls, 0);
});

test("a disabled SSH Host is refused before any connection or PTY", async () => {
  await assert.rejects(
    openCodexTerminal(disabledSshHost, disabledSshHost.userId, "fixture-thread"),
    (error: unknown) =>
      error instanceof Error &&
      error.name === "HostDisabledError" &&
      (error as { status?: number }).status === 409,
  );
  assert.equal(spawnCalls, 0);
});

test("an offline SSH host cannot produce a terminal target", async () => {
  const runtime = offlineRuntime();
  const connection = new HostConnection(managedSshHost, runtime);
  await assert.rejects(
    connection.managedCodexTerminalTarget(),
    /exited with code|managed Codex app-server|connection|forward|initialize/i,
  );
  await connection.closeAsync();
  assert.equal(spawnCalls, 0);
});

test("unknown or mismatched Codex versions fail closed before thread reads", async () => {
  const mismatched = stubConnection({
    kind: "ssh",
    url: "ws://127.0.0.1:1",
    token: "fixture-token",
    binary: "codex",
    serverVersion: "codex-cli 0.170.0",
  });
  await assert.rejects(
    prepareTerminalLaunch(
      managedSshHost,
      managedSshHost.userId,
      "fixture-thread",
      mismatched.connection,
      { probeVersion: () => ({ ok: true, version: "0.172.0", error: null }) },
    ),
    (error: unknown) => assertConflict(error, /matching Gateway and host Codex CLI versions/),
  );
  assert.equal(mismatched.requests(), 0);

  const unknown = stubConnection({
    kind: "ssh",
    url: "ws://127.0.0.1:1",
    token: "fixture-token",
    binary: "codex",
    serverVersion: null,
  });
  await assert.rejects(
    prepareTerminalLaunch(
      managedSshHost,
      managedSshHost.userId,
      "fixture-thread",
      unknown.connection,
      { probeVersion: () => ({ ok: true, version: "0.172.0", error: null }) },
    ),
    (error: unknown) => assertConflict(error, /matching Gateway and host Codex CLI versions/),
  );
  assert.equal(unknown.requests(), 0);

  const unprobeable = stubConnection({
    kind: "ssh",
    url: "ws://127.0.0.1:1",
    token: "fixture-token",
    binary: "codex",
    serverVersion: "codex-cli 0.172.0",
  });
  await assert.rejects(
    prepareTerminalLaunch(
      managedSshHost,
      managedSshHost.userId,
      "fixture-thread",
      unprobeable.connection,
      { probeVersion: () => ({ ok: false, version: null, error: "probe failed" }) },
    ),
    (error: unknown) => assertConflict(error, /matching Gateway and host Codex CLI versions/),
  );
  assert.equal(unprobeable.requests(), 0);
  assert.equal(spawnCalls, 0);
});

test("SSH PTY cwd is a dedicated Gateway directory; the remote cwd is only verified", async () => {
  const fixture = stubConnection({
    kind: "ssh",
    url: "ws://127.0.0.1:1",
    token: "fixture-token",
    binary: "codex",
    serverVersion: "codex-cli 0.172.0",
  });
  const prepared = await prepareTerminalLaunch(
    managedSshHost,
    managedSshHost.userId,
    "fixture-thread",
    fixture.connection,
    {
      probeVersion: () => ({ ok: true, version: "0.172.0", error: null }),
      realPathRuntime: {
        runRemoteAsync: async () => ({
          ok: true,
          stdout: `root=${fs.realpathSync(root)}\ntarget=${fs.realpathSync(root)}\n`,
          stderr: "",
          code: 0,
        }),
      },
    },
  );

  assert.equal(prepared.scopeCwd, fs.realpathSync(root));
  assert.notEqual(prepared.cwd, prepared.scopeCwd);
  assert.equal(path.dirname(prepared.cwd), path.join(temp, "codex-terminal-cwd"));
  assert.deepEqual(fs.readdirSync(prepared.cwd), []);
  assert.equal(prepared.target.codexHome, undefined);
  removeSshTerminalSpawnDir(prepared.cwd);
  assert.equal(spawnCalls, 0);
});

test("a managed SSH target keeps the token local and never returns the remote Codex home", async () => {
  const runtime = onlineRuntime();
  const connection = new HostConnection(managedSshHost, runtime);
  await connection.ensureConnected();
  const restorePath = installGatewayCodexStub();
  const target = await connection.managedCodexTerminalTarget();

  assert.equal(target.kind, "ssh");
  assert.match(target.url, /^ws:\/\/127\.0\.0\.1:\d+$/);
  assert.match(target.token, /^[a-f0-9]{64}$/);
  assert.equal(target.serverVersion, "codex-cli 0.172.0");
  assert.equal(target.codexHome, undefined);
  assert.notEqual(target.binary, "/opt/codex/bin/codex");
  assert.ok(resolveGatewayCodexBinary(target.binary), "Gateway Codex binary resolves");
  restorePath();
  assert.equal(runtime.remoteCommands().some((command) => command.includes(target.token)), false);
  assert.equal(
    runtime.remoteCommands().some((command) => command.includes("CODEX_HOME='/tmp/remote-codex-home'")),
    true,
  );

  await connection.closeAsync();
  assert.equal(spawnCalls, 0);
});

function sshTarget(port: number, token: string) {
  return {
    kind: "ssh",
    url: `ws://127.0.0.1:${port}`,
    token,
    binary: "codex",
    serverVersion: "codex-cli 0.172.0",
  };
}

const reopenOptions = {
  probeVersion: () => ({ ok: true, version: "0.172.0", error: null }),
  realPathRuntime: {
    runRemoteAsync: async () => ({
      ok: true,
      stdout: `root=${fs.realpathSync(root)}\ntarget=${fs.realpathSync(root)}\n`,
      stderr: "",
      code: 0,
    }),
  },
};

test("an exited SSH PTY reopens only after a fresh target and full prerequisites", async () => {
  const threadId = "fixture-reopen-thread";
  registerManagedCodexInput(managedSshHost, threadId);
  const first = sshTarget(41001, "a".repeat(64));
  const second = sshTarget(41002, "b".repeat(64));
  const fixture = stubConnection([first, second], threadId);
  const options = { ...reopenOptions, connection: fixture.connection };

  const opened = await openCodexTerminal(managedSshHost, managedSshHost.userId, threadId, options);
  assert.equal(opened.target.url, first.url);
  assert.equal(opened.target.token, first.token);
  const staleCwd = opened.cwd;
  assert.deepEqual(fs.readdirSync(staleCwd), []);
  (opened.process as unknown as FakePty).exit(0);
  assert.equal(opened.process, null);

  const requestsBeforeReopen = fixture.requests();
  const reopened = await openCodexTerminal(managedSshHost, managedSshHost.userId, threadId, options);
  assert.equal(reopened, opened);
  assert.equal(reopened.target.url, second.url);
  assert.equal(reopened.target.token, second.token);
  assert.equal(reopened.connection, fixture.connection);
  assert.equal(reopened.scopeCwd, fs.realpathSync(root));
  assert.notEqual(reopened.cwd, staleCwd);
  assert.equal(fs.existsSync(staleCwd), false);
  assert.deepEqual(fs.readdirSync(reopened.cwd), []);
  assert.equal(fixture.targetCalls(), 2);
  assert.ok(fixture.requests() > requestsBeforeReopen);

  (reopened.process as unknown as FakePty).exit(0);
  removeSshTerminalSpawnDir(reopened.cwd);
  assert.equal(spawnCalls, 2);
});

test("a rejected SSH reopen drops the stale session and every temporary directory", async () => {
  const threadId = "fixture-reopen-failure";
  registerManagedCodexInput(managedSshHost, threadId);
  const first = sshTarget(41003, "c".repeat(64));
  const second = sshTarget(41004, "d".repeat(64));
  const fixture = stubConnection([first, second], threadId);
  const options = { ...reopenOptions, connection: fixture.connection };

  const opened = await openCodexTerminal(managedSshHost, managedSshHost.userId, threadId, options);
  const staleCwd = opened.cwd;
  (opened.process as unknown as FakePty).exit(0);

  spawnShouldFail = true;
  await assert.rejects(
    openCodexTerminal(managedSshHost, managedSshHost.userId, threadId, options),
    /PTY spawn failed/,
  );
  spawnShouldFail = false;
  assert.equal(fs.existsSync(staleCwd), false);

  // The failed reopen evicted the session, so the next request is a fresh
  // launch with all prerequisites rather than a reuse of the old target.
  const fresh = await openCodexTerminal(managedSshHost, managedSshHost.userId, threadId, options);
  assert.notEqual(fresh.cwd, staleCwd);
  assert.equal(fresh.target.url, second.url);
  assert.equal(fixture.targetCalls(), 3);
  (fresh.process as unknown as FakePty).exit(0);
  removeSshTerminalSpawnDir(fresh.cwd);
});

test("Gateway shutdown releases every terminal even when one PTY kill throws", async () => {
  const firstThread = "fixture-shutdown-first";
  const secondThread = "fixture-shutdown-second";
  registerManagedCodexInput(managedSshHost, firstThread);
  registerManagedCodexInput(managedSshHost, secondThread);
  const firstFixture = stubConnection([sshTarget(41011, "e".repeat(64))], firstThread);
  const secondFixture = stubConnection([sshTarget(41012, "f".repeat(64))], secondThread);

  const first = await openCodexTerminal(
    managedSshHost,
    managedSshHost.userId,
    firstThread,
    { ...reopenOptions, connection: firstFixture.connection },
  );
  const second = await openCodexTerminal(
    managedSshHost,
    managedSshHost.userId,
    secondThread,
    { ...reopenOptions, connection: secondFixture.connection },
  );
  (first.process as unknown as FakePty).kill = () => {
    throw new Error("fixture kill failure");
  };

  closeCodexTerminals();
  assert.equal(fs.existsSync(first.cwd), false);
  assert.equal(fs.existsSync(second.cwd), false);

  const reopened = await openCodexTerminal(
    managedSshHost,
    managedSshHost.userId,
    firstThread,
    { ...reopenOptions, connection: firstFixture.connection },
  );
  assert.notEqual(reopened, first, "a shutdown session must not be reused");
  assert.equal(firstFixture.targetCalls(), 2);
  (reopened.process as unknown as FakePty).exit(0);
  removeSshTerminalSpawnDir(reopened.cwd);
});

test("SSH cleanup budget covers connect plus TERM/KILL and retains unconfirmed identity", async () => {
  assert.ok(MANAGED_REMOTE_CLEANUP_BUDGET_MS >= (15 + 5) * 1_000);
  const runtime = onlineRuntime();
  const connection = new HostConnection(managedSshHost, runtime);
  await connection.ensureConnected();
  await connection.closeAsync();
  const retained = (
    connection as unknown as { remoteCleanups: Array<{ attempts: number; tokenHash: string }> }
  ).remoteCleanups;
  assert.equal(retained.length, 1);
  assert.equal(retained[0].attempts, 1);
  assert.match(retained[0].tokenHash, /^[a-f0-9]{64}$/);
});

test("terminal responses omit the SSH Gateway cwd and sanitize unexpected errors", () => {
  assert.deepEqual(
    codexTerminalResponse({
      id: "terminal-ssh",
      process: null,
      cwd: "/gateway/data/codex-terminal-cwd/pty-fixture",
      target: { kind: "ssh" },
    }),
    { terminalId: "terminal-ssh", running: false },
  );
  assert.deepEqual(
    codexTerminalResponse({
      id: "terminal-local",
      process: null,
      cwd: "/gateway/workspace",
      target: { kind: "local" },
    }),
    { terminalId: "terminal-local", running: false, cwd: "/gateway/workspace" },
  );

  const failed = codexTerminalErrorResponse(
    new Error("read C:\\Users\\admin\\secret\\config.toml while launching"),
  );
  assert.equal(failed.status, 502);
  assert.equal(failed.body.code, "terminal_launch_failed");
  assert.doesNotMatch(String(failed.body.error), /Users|secret|config\\.toml/);
});

test("version parsing accepts one known Codex UA/CLI format only", () => {
  assert.equal(codexVersionFromOutput("codex-cli 0.172.0\n"), "0.172.0");
  assert.equal(codexVersionFromOutput("codex 0.172.0"), "0.172.0");
  assert.equal(codexVersionFromUserAgent("Codex Desktop/0.172.0 (Windows; x86_64) dumb"), "0.172.0");
  assert.equal(codexVersionFromUserAgent("codex-cli 0.172.0"), "0.172.0");
  assert.equal(
    codexVersionFromUserAgent(
      "codex_hub/0.172.0 (Ubuntu 24.4.0; x86_64) unknown (codex_hub; 0.1.0)",
    ),
    "0.172.0",
  );

  for (const invalid of [
    "codex-cli 0.170.0 codex-cli 0.172.0",
    "codex-cli 0.170.0\ncodex-cli 0.172.0",
    "codex-cli 0.172.0 trailing text",
    "codex_hub/0.170.0 0.172.0",
    "version 0.172.0",
    "codex-cli",
    "node 22.0.0",
    "codex-unknown 1.2.3",
  ]) {
    assert.equal(codexVersionFromOutput(invalid), null);
  }
  assert.equal(codexVersionFromUserAgent("codex-cli 0.170.0 0.172.0"), null);
});

function fakeChild(): ReturnType<typeof import("node:child_process").spawn> {
  const child = new EventEmitter() as EventEmitter & {
    exitCode: number | null;
    killed: boolean;
    stderr: PassThrough;
    kill: () => boolean;
  };
  child.exitCode = null;
  child.killed = false;
  child.stderr = new PassThrough();
  child.kill = () => {
    if (child.exitCode !== null) return true;
    child.killed = true;
    child.exitCode = 0;
    queueMicrotask(() => child.emit("close", 0, null));
    return true;
  };
  return child as unknown as ReturnType<typeof import("node:child_process").spawn>;
}

function offlineRuntime(): HostConnectionRuntime {
  let now = 0;
  return {
    spawn: (_command, _args) => {
      const child = fakeChild();
      queueMicrotask(() => {
        child.exitCode = 1;
        child.emit("close", 1, null);
      });
      return child;
    },
    fetch: async () => {
      throw new Error("offline");
    },
    sleep: async (ms) => {
      now += ms;
    },
    now: () => now,
    availablePort: async () => 45677,
    createWebSocketTransport: () =>
      ({
        ready: async () => {
          throw new Error("SSH forward is offline");
        },
        close: () => {},
      }) as never,
  };
}

function onlineRuntime(): HostConnectionRuntime & { remoteCommands: () => string[] } {
  const commands: string[] = [];
  let now = 0;
  return {
    spawn: (command, args) => {
      commands.push([command, ...args].join(" "));
      return fakeChild();
    },
    fetch: async () => ({ ok: true }) as Response,
    sleep: async (ms) => {
      now += ms;
    },
    now: () => now,
    availablePort: async () => 45678,
    createWebSocketTransport: () => {
      let closed = false;
      return {
        ready: async () => {},
        setHandlers() {},
        async request<T>(method: string): Promise<T> {
          assert.equal(method, "initialize");
          return { userAgent: "codex-cli 0.172.0", codexHome: "/tmp/remote-codex-home" } as T;
        },
        notify() {},
        respond() {},
        respondError() {},
        close() {
          closed = true;
        },
        get closed() {
          return closed;
        },
      } as never;
    },
    remoteCommands: () => commands,
  };
}
