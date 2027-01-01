import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import type { HostConnectionRuntime } from "../src/rpc/host-connection.js";

const tempBase = await fs.promises.realpath(os.tmpdir());
const temp = await fs.promises.mkdtemp(path.join(tempBase, "workspace-codex-cli-"));
process.env.CODEX_HUB_DATA = temp;

const { resolveGatewayCodexBinary } = await import("../src/codexTerminalPrereq.js");
const { HostConnection } = await import("../src/rpc/host-connection.js");

const win32 = process.platform === "win32";
const stubName = win32 ? "codex.exe" : "codex";

function writeStub(directory: string, name = stubName): string {
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, name);
  fs.writeFileSync(file, "");
  if (!win32) fs.chmodSync(file, 0o755);
  return file;
}

function fixtureDirectories(label: string) {
  const root = path.join(temp, `fixture-${label}`);
  return {
    root,
    emptyPath: path.join(root, "empty-path"),
    npm: path.join(root, "npm"),
    localAppData: path.join(root, "local"),
    appData: path.join(root, "roaming"),
    userProfile: path.join(root, "profile"),
    programFiles: path.join(root, "program-files"),
  };
}

function enterIsolatedEnvironment(directories: ReturnType<typeof fixtureDirectories>): () => void {
  fs.mkdirSync(directories.emptyPath, { recursive: true });
  fs.mkdirSync(directories.npm, { recursive: true });
  fs.mkdirSync(directories.localAppData, { recursive: true });
  fs.mkdirSync(directories.appData, { recursive: true });
  fs.mkdirSync(directories.userProfile, { recursive: true });
  fs.mkdirSync(directories.programFiles, { recursive: true });
  const previous = {
    PATH: process.env.PATH,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    APPDATA: process.env.APPDATA,
    USERPROFILE: process.env.USERPROFILE,
    ProgramFiles: process.env.ProgramFiles,
  };
  process.env.PATH = directories.npm;
  process.env.LOCALAPPDATA = directories.localAppData;
  process.env.APPDATA = directories.appData;
  process.env.USERPROFILE = directories.userProfile;
  process.env.ProgramFiles = directories.programFiles;
  return () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

/** npm's Windows install is only a shell shim; Node cannot spawn it. */
function installNpmShims(directories: ReturnType<typeof fixtureDirectories>): void {
  writeStub(directories.npm, "codex.cmd");
  writeStub(directories.npm, "codex.ps1");
  writeStub(directories.npm, "codex");
}

function installWindowsAppsPackage(
  directories: ReturnType<typeof fixtureDirectories>,
  version: string,
  withBinary = true,
): string | null {
  const packageDir = path.join(
    directories.programFiles,
    "WindowsApps",
    `OpenAI.Codex_${version}_x64__fixture`,
  );
  fs.mkdirSync(packageDir, { recursive: true });
  if (!withBinary) return null;
  return writeStub(path.join(packageDir, "app", "resources"));
}

test("Windows fallback finds the packaged CLI when PATH only has npm shims", { skip: !win32 }, () => {
  const directories = fixtureDirectories("windows");
  const restore = enterIsolatedEnvironment(directories);
  try {
    installNpmShims(directories);
    assert.equal(resolveGatewayCodexBinary("codex"), null);

    const userBin = writeStub(path.join(directories.userProfile, ".codex", "bin"));
    assert.equal(resolveGatewayCodexBinary("codex"), userBin);

    const older = installWindowsAppsPackage(directories, "26.1.0.0");
    const newer = installWindowsAppsPackage(directories, "26.2.0.0");
    installWindowsAppsPackage(directories, "26.3.0.0", false);
    // Explicit user installs still win over the packaged app.
    assert.equal(resolveGatewayCodexBinary("codex"), userBin);

    fs.rmSync(path.join(directories.userProfile, ".codex"), { recursive: true, force: true });
    // The newest package without a CLI is skipped in favour of the newest usable one.
    assert.equal(resolveGatewayCodexBinary("codex"), newer);
    assert.notEqual(newer, older);

    const alias = writeStub(path.join(directories.localAppData, "Microsoft", "WindowsApps"));
    assert.equal(resolveGatewayCodexBinary("codex"), alias);

    // Shell wrappers are never launch candidates, even by absolute path.
    assert.equal(resolveGatewayCodexBinary(path.join(directories.npm, "codex.cmd")), null);
    assert.equal(resolveGatewayCodexBinary(path.join(directories.npm, "codex.ps1")), null);
  } finally {
    restore();
  }
});

test("PATH resolution still wins and missing candidates resolve to null", () => {
  const directories = fixtureDirectories("path");
  const restore = enterIsolatedEnvironment(directories);
  try {
    const onPath = writeStub(path.join(directories.root, "on-path"));
    process.env.PATH = `${path.join(directories.root, "on-path")}${path.delimiter}${directories.npm}`;
    assert.equal(resolveGatewayCodexBinary("codex"), onPath);

    process.env.PATH = directories.emptyPath;
    fs.rmSync(path.join(directories.root, "on-path"), { recursive: true, force: true });
    assert.equal(resolveGatewayCodexBinary("codex"), null);
    assert.equal(resolveGatewayCodexBinary("   "), null);
  } finally {
    restore();
  }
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

function fakeWebSocketTransport(): never {
  return {
    ready: async () => {},
    setHandlers() {},
    async request<T>(method: string): Promise<T> {
      assert.equal(method, "initialize");
      return { userAgent: "codex-cli 0.172.0", codexHome: "/tmp/codex-home" } as T;
    },
    notify() {},
    respond() {},
    respondError() {},
    close() {},
    get closed() {
      return false;
    },
  } as never;
}

function recordingRuntime(spawned: string[]): HostConnectionRuntime {
  let now = 0;
  return {
    spawn: (command) => {
      spawned.push(command);
      return fakeChild();
    },
    fetch: async () => ({ ok: true }) as Response,
    sleep: async (ms) => {
      now += ms;
    },
    now: () => now,
    availablePort: async () => 45679,
    createWebSocketTransport: () => fakeWebSocketTransport(),
  };
}

const localHost = {
  id: "local-codex-resolution-fixture",
  userId: "user-codex-resolution",
  config: { name: "local codex resolution fixture", kind: "local", codexBin: "codex" },
  createdAt: 1,
  updatedAt: 1,
};

test("local managed app-server spawns the resolved absolute Codex path", async () => {
  const directories = fixtureDirectories("local");
  const restore = enterIsolatedEnvironment(directories);
  try {
    let expected: string;
    if (win32) {
      installNpmShims(directories);
      expected = writeStub(path.join(directories.localAppData, "Microsoft", "WindowsApps"));
    } else {
      expected = writeStub(path.join(directories.root, "resolved-bin"));
      process.env.PATH = path.join(directories.root, "resolved-bin");
    }
    const spawned: string[] = [];
    const connection = new HostConnection(localHost, recordingRuntime(spawned));
    try {
      await connection.ensureConnected();
      assert.equal(spawned.length, 1);
      assert.equal(spawned[0], expected);
      assert.equal(path.isAbsolute(spawned[0]!), true);
      const target = await connection.managedCodexTerminalTarget();
      assert.equal(target.binary, expected);
    } finally {
      await connection.closeAsync();
    }
  } finally {
    restore();
  }
});

test("local managed app-server refuses to spawn a bare name without a CLI", async () => {
  const directories = fixtureDirectories("missing");
  const restore = enterIsolatedEnvironment(directories);
  try {
    const spawned: string[] = [];
    const connection = new HostConnection(localHost, recordingRuntime(spawned));
    await assert.rejects(
      connection.ensureConnected(),
      /Codex CLI not found\. Set CODEX_HUB_CODEX_BIN or install Codex CLI\./,
    );
    assert.equal(spawned.length, 0);
  } finally {
    restore();
  }
});

const sshHost = {
  id: "ssh-codex-resolution-fixture",
  userId: "user-codex-resolution",
  config: {
    name: "ssh codex resolution fixture",
    kind: "ssh",
    sshTarget: "fixture@example.test",
    codexBin: "/opt/codex/bin/codex",
    codexSshTransport: "managed-websocket",
  },
  createdAt: 1,
  updatedAt: 1,
};

test("an SSH host keeps spawning the remote codexBin, not the Gateway path", async () => {
  const directories = fixtureDirectories("ssh");
  const restore = enterIsolatedEnvironment(directories);
  try {
    const gateway = writeStub(path.join(directories.root, "gateway-bin"));
    process.env.PATH = path.join(directories.root, "gateway-bin");
    const spawned: string[] = [];
    const runtime: HostConnectionRuntime = {
      ...recordingRuntime([]),
      spawn: (command, args) => {
        spawned.push([command, ...(args ?? [])].join(" "));
        return fakeChild();
      },
      availablePort: async () => 45680,
    };
    const connection = new HostConnection(sshHost, runtime);
    try {
      await connection.ensureConnected();
      assert.match(spawned[0] ?? "", /^ssh /);
      assert.equal(spawned[0]?.includes("/opt/codex/bin/codex"), true);
      assert.equal(spawned[0]?.includes("app-server"), true);
      assert.equal(spawned.some((command) => command.includes(gateway)), false);
      const target = await connection.managedCodexTerminalTarget();
      assert.equal(target.binary, gateway);
      assert.notEqual(target.binary, sshHost.config.codexBin);
    } finally {
      await connection.closeAsync();
    }
  } finally {
    restore();
  }
});
