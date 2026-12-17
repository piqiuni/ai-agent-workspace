import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { prepareServerDist } from "./dist-fixture.ts";

const dataDir = path.join(os.tmpdir(), `codex-hub-issue180-test-${crypto.randomUUID()}`);
fs.mkdirSync(dataDir, { recursive: true });
process.env.CODEX_HUB_DATA = dataDir;

const distDir = prepareServerDist();
const distModule = (name: string) => pathToFileURL(path.join(distDir, name)).href;

test.after(async () => {
  try {
    const { db } = await import(distModule("db.js"));
    db.close();
  } catch {
    /* db may not have been opened */
  }
  try {
    fs.rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup */
  }
});

test("remotePathBootstrap prepends user-space PATH dirs, sources nvm silently, and is idempotent", async () => {
  const bootstrap = await import(distModule("rpc/remotePathBootstrap.js"));

  const wrapped = bootstrap.wrapRemoteShellCommand("'codex' '--version'");
  for (const entry of [
    "$HOME/.local/bin",
    "$HOME/.codex/bin",
    "$HOME/.npm-global/bin",
    "$HOME/.cargo/bin",
    "$HOME/bin",
    "$HOME/.volta/bin",
    "$HOME/.yarn/bin",
    "$HOME/.local/share/pnpm",
    "/usr/local/bin",
  ]) {
    assert.ok(wrapped.includes(entry), `wrapped command must include ${entry}`);
  }
  assert.match(wrapped, /\$HOME\/\.nvm\/nvm\.sh/);
  assert.match(wrapped, />\/dev\/null 2>&1 \|\| true/);
  assert.ok(wrapped.endsWith("'codex' '--version'"));

  // Idempotent: second wrap returns identical command.
  assert.equal(bootstrap.wrapRemoteShellCommand(wrapped), wrapped);
  assert.equal(bootstrap.hasRemotePathBootstrap(wrapped), true);

  // Rejects empty or null-byte commands.
  assert.throws(() => bootstrap.wrapRemoteShellCommand("   "));
  assert.throws(() => bootstrap.wrapRemoteShellCommand("echo\u0000bad"));

  // wrapSshRemoteCommandArgs wraps command after -- <target> and leaves tunnel/local untouched.
  const sshArgs = ["-T", "-o", "BatchMode=yes", "--", "ubuntu@49.233.81.107", "'codex' 'app-server' 'proxy'"];
  const wrappedArgs = bootstrap.wrapSshRemoteCommandArgs("ssh", sshArgs);
  assert.equal(wrappedArgs.slice(0, 5).join(" "), sshArgs.slice(0, 5).join(" "));
  assert.equal(wrappedArgs[5], bootstrap.wrapRemoteShellCommand("'codex' 'app-server' 'proxy'"));

  const tunnelArgs = ["-N", "-L", "127.0.0.1:4000:127.0.0.1:5000", "--", "ubuntu@49.233.81.107"];
  assert.deepEqual(bootstrap.wrapSshRemoteCommandArgs("ssh", tunnelArgs), tunnelArgs);
  assert.deepEqual(bootstrap.wrapSshRemoteCommandArgs("node", sshArgs), sshArgs);
});

test("HostManagedProcessManager and provider-probe apply remotePathBootstrap on SSH commands", async () => {
  const { HostManagedProcessManager } = await import(distModule("rpc/host-managed-process.js"));
  const { buildRemoteProbeShellCommand, probeProvider, clearProviderProbes } = await import(
    distModule("provider-probe.js")
  );
  const { EventEmitter } = await import("node:events");

  const sshHost = {
    id: "tencent-180",
    userId: "user-180",
    config: {
      name: "tencent",
      kind: "ssh" as const,
      sshTarget: "ubuntu@49.233.81.107",
      codexHome: "/home/ubuntu/.codex",
      codexBin: "codex",
      codexSshTransport: "managed-websocket" as const,
    },
    createdAt: 0,
    updatedAt: 0,
  };

  const spawnedCommands: string[] = [];
  let now = 0;
  const manager = new HostManagedProcessManager(
    sshHost,
    {
      spawn: (command: string, args: readonly string[]) => {
        spawnedCommands.push([command, ...args].join(" "));
        const child = new EventEmitter() as EventEmitter & {
          exitCode: number | null;
          signalCode: string | null;
          killed: boolean;
          stderr: EventEmitter;
          kill: () => void;
        };
        child.exitCode = null;
        child.signalCode = null;
        child.killed = false;
        child.stderr = new EventEmitter();
        child.kill = () => {
          child.killed = true;
          child.exitCode = 0;
          child.emit("close", 0);
        };
        return child as never;
      },
      fetch: async () => ({ ok: true }) as Response,
      sleep: async (ms: number) => {
        now += ms;
      },
      now: () => now,
      availablePort: async () => 46123,
      createWebSocketTransport: () =>
        ({
          ready: async () => {},
          close() {},
          closed: false,
        }) as never,
    },
    { isDisposed: () => false, onManagedChildExited: () => {} },
  );

  const transport = await manager.openSshManaged(sshHost.config);
  transport.close();
  assert.ok(
    spawnedCommands.some(
      (cmd) =>
        cmd.includes("$HOME/.local/bin") &&
        cmd.includes("CODEX_HOME='/home/ubuntu/.codex'") &&
        cmd.includes("'codex' 'app-server'"),
    ),
    "openSshManaged must prepend PATH bootstrap while keeping CODEX_HOME and codex app-server",
  );
  await manager.stopManagedChildren();

  const resolvedBinary = "/opt/fixture cli/codex";
  await probeProvider(sshHost.userId, sshHost, "codex", {
    force: true,
    runner: async (_config: unknown, [bin]: string[]) => ({
      ok: bin !== "codex",
      code: bin === "codex" ? 127 : 0,
      stdout: bin === "bash" ? `__SOVREL_PROVIDER_BINARY__=${resolvedBinary}\n` : "codex 1.2.3",
      stderr: bin === "codex" ? "codex: command not found" : "",
      timedOut: false,
    }),
  });
  spawnedCommands.length = 0;
  (await manager.openSshManaged(sshHost.config)).close();
  assert.ok(spawnedCommands[0].includes(`'${resolvedBinary}' 'app-server'`));
  assert.ok(!spawnedCommands[0].includes("sovrel-provider-probe"));
  await manager.stopManagedChildren();
  clearProviderProbes(sshHost.userId, sshHost.id);

  const probeCmd = buildRemoteProbeShellCommand(sshHost.config, ["codex", "--version"]);
  assert.ok(probeCmd.includes("$HOME/.local/bin"));
  assert.ok(probeCmd.includes("CODEX_HOME='/home/ubuntu/.codex' 'codex' '--version'"));

  const apiAuthProbe = await probeProvider("user-180", sshHost, "codex", {
    force: true,
    runner: async (_cfg: unknown, command: string[]) => {
      if (command[1] === "login" && command[2] === "status") {
        return {
          ok: true,
          stdout: "",
          stderr: "API key configured - sk-Rcd8v***52oqR\nAuthentication is checked when you send a request.\n",
          code: 0,
          timedOut: false,
        };
      }
      return {
        ok: true,
        stdout: "codex-cli 0.172.0\n",
        stderr: "",
        code: 0,
        timedOut: false,
      };
    },
  });
  assert.equal(apiAuthProbe.availability, "available");
  assert.equal(apiAuthProbe.version, "0.172.0");
  assert.equal(apiAuthProbe.loginStatus, "authenticated");
  clearProviderProbes("user-180", sshHost.id);
});

test("telemetry populates local/remote cpuModel and returns honest gpu.status='none' when Linux lacks discrete GPU", async () => {
  const telemetry = await import(distModule("telemetry.js"));
  const osModule = await import("node:os");
  const localHost = {
    id: "local-180",
    userId: "user-180",
    config: { name: "win", kind: "local" as const },
    createdAt: 0,
    updatedAt: 0,
  };
  telemetry.clearHostTelemetry(localHost.userId, localHost.id);
  const localSample = await telemetry.sampleHostTelemetry(localHost.userId, localHost, 10_000);
  const expectedLocalCpu = (osModule.cpus()[0]?.model ?? "").replace(/\s+/g, " ").trim() || null;
  assert.equal(localSample.cpuModel, expectedLocalCpu);
  telemetry.clearHostTelemetry(localHost.userId, localHost.id);

  const baseLines = [
    "platform=Linux",
    "load1=0.34",
    "cpu_count=4",
    "cpu_model=   Intel(R) Xeon(R)   Gold 6148 CPU @ 2.40GHz  ",
    "memory_total_kb=3481040",
    "memory_available_kb=1796280",
    "disk_mount=/",
    "disk_total_kb=61806672",
    "disk_available_kb=19099140",
  ];

  const noGpuSample = telemetry.parseRemoteTelemetry(
    [...baseLines, "gpu_status=none"].join("\n"),
    20_000,
  );
  assert.equal(noGpuSample.cpuCount, 4);
  assert.equal(noGpuSample.cpuModel, "Intel(R) Xeon(R) Gold 6148 CPU @ 2.40GHz");
  assert.deepEqual(noGpuSample.gpu, {
    status: "none",
    name: null,
    percent: null,
    memoryUsedBytes: null,
    memoryTotalBytes: null,
    source: "unavailable",
  });

  // Virtual VGA adapters (e.g., Cirrus Logic GD 5446 on cloud VMs) never masquerade as a real GPU.
  const virtualGpuFiltered = telemetry.parseRemoteTelemetry(
    [...baseLines, "gpu_pci=VGA compatible controller: Cirrus Logic GD 5446", "gpu_status=none"].join("\n"),
    20_000,
  );
  assert.equal(virtualGpuFiltered.gpu?.status, "none");
  assert.equal(virtualGpuFiltered.gpu?.name, null);

  // Real non-NVIDIA GPU detected via lspci/drm surfaces full model name.
  const pciGpuSample = telemetry.parseRemoteTelemetry(
    [...baseLines, "gpu_pci=Display controller: Advanced Micro Devices, Inc. [AMD/ATI] Instinct MI210"].join("\n"),
    20_000,
  );
  assert.equal(pciGpuSample.gpu?.status, "available");
  assert.equal(
    pciGpuSample.gpu?.name,
    "Display controller: Advanced Micro Devices, Inc. [AMD/ATI] Instinct MI210",
  );
  assert.equal(pciGpuSample.gpu?.source, "linux-pci");
});
