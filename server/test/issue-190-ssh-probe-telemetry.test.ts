import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { HostConfig, HostRow } from "../src/db.js";

const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "issue-190-probe-"));
process.env.CODEX_HUB_DATA_DIR = tmpDataDir;

const { clearHostTelemetry, normalizeTelemetryTtlMs, sampleHostTelemetry } = await import(
  "../src/telemetry.js"
);
const { REMOTE_BOOTSTRAP_PATH_ENTRIES } = await import("../src/rpc/remotePathBootstrap.js");
const { env } = await import("../src/env.js");
const { resolveProviderBinary } = await import("../src/providerBinaries.js");

const serverTestDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(serverTestDir, "..", "..");

test.after(() => {
  try {
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  } catch {
    /* ignore cleanup race on Windows SQLite handle */
  }
});

function makeSshHost(id: string, overrides: Partial<HostConfig> = {}): HostRow {
  return {
    id,
    userId: "user-190",
    config: {
      name: "tencent",
      kind: "ssh",
      sshTarget: "ubuntu@49.233.81.107",
      ...overrides,
    },
    createdAt: 0,
    updatedAt: 0,
  };
}

test("#190 SSH remote PATH bootstrap includes npm-global and .local/bin before system paths", () => {
  assert.ok(REMOTE_BOOTSTRAP_PATH_ENTRIES.includes("$HOME/.local/bin"));
  assert.ok(REMOTE_BOOTSTRAP_PATH_ENTRIES.includes("$HOME/.npm-global/bin"));
  assert.ok(REMOTE_BOOTSTRAP_PATH_ENTRIES.includes("$HOME/.bun/bin"));
});

test("#190 SSH resolveProviderBinary defaults to remote commands and blocks Gateway Windows binary leaks", () => {
  const prevCodex = env.codexBin;
  const prevClaude = env.claudeBin;
  const prevAgy = env.agyBin;
  try {
    env.codexBin = "C:\\Users\\admin\\AppData\\Local\\codex.exe";
    env.claudeBin = "C:\\Users\\admin\\.local\\bin\\claude.exe";
    env.agyBin = "C:\\Users\\admin\\AppData\\Local\\agy\\agy.exe";

    const linuxSsh = makeSshHost("h-ssh-linux").config;
    assert.equal(resolveProviderBinary(linuxSsh, "codex"), "codex");
    assert.equal(resolveProviderBinary(linuxSsh, "claude-code"), "claude");
    assert.equal(resolveProviderBinary(linuxSsh, "agy"), "agy");

    const pollutedExplicit = makeSshHost("h-ssh-winpath", {
      codexBin: "C:\\Program Files\\Codex\\codex.exe",
      claudeBin: "claude.cmd",
    }).config;
    assert.equal(resolveProviderBinary(pollutedExplicit, "codex"), "codex");
    assert.equal(resolveProviderBinary(pollutedExplicit, "claude-code"), "claude");

    const customLinux = makeSshHost("h-ssh-custom", {
      codexBin: "/home/ubuntu/.local/bin/codex",
      claudeBin: "/home/ubuntu/.npm-global/bin/claude",
    }).config;
    assert.equal(resolveProviderBinary(customLinux, "codex"), "/home/ubuntu/.local/bin/codex");
    assert.equal(resolveProviderBinary(customLinux, "claude-code"), "/home/ubuntu/.npm-global/bin/claude");

    const optOut = makeSshHost("h-ssh-optout", { agyBin: "  " }).config;
    assert.equal(resolveProviderBinary(optOut, "agy"), null);
  } finally {
    env.codexBin = prevCodex;
    env.claudeBin = prevClaude;
    env.agyBin = prevAgy;
  }
});

test("#190 HostConnection SSH stdio transport uses `app-server` without hanging `proxy` subcommand", () => {
  const src = fs.readFileSync(path.join(repoRoot, "server/src/rpc/host-connection.ts"), "utf8");
  assert.doesNotMatch(src, /"app-server",\s*"proxy"/);
  assert.match(src, /remoteCommand\(config,\s*\[remoteCodexBin,\s*"app-server"\]\)/);
});

test("#190 telemetry sampling respects fresh=1 and clamped ttlMs options", async () => {
  assert.equal(normalizeTelemetryTtlMs(undefined), 15_000);
  assert.equal(normalizeTelemetryTtlMs(1_000), 5_000);
  assert.equal(normalizeTelemetryTtlMs(999_999), 120_000);
  assert.equal(normalizeTelemetryTtlMs(30_000), 30_000);

  const host = makeSshHost("h-telemetry-190");
  let samples = 0;
  const sampler = async (_cfg: HostConfig, now: number) => {
    samples += 1;
    return {
      status: "fresh" as const,
      sampledAt: now,
      expiresAt: now + 15_000,
      cpuPercent: samples * 10,
      load1: 0.25,
      cpuCount: 4,
      cpuModel: "Xeon",
      memory: { usedBytes: 1024, totalBytes: 4096, percent: 25 },
      disk: { mount: "/", usedBytes: 1024, totalBytes: 4096, percent: 25 },
      gpu: null,
      error: null,
    };
  };

  const t0 = 1_700_000_000_000;
  const first = await sampleHostTelemetry("user-190", host, t0, sampler, { ttlMs: 30_000 });
  assert.equal(samples, 1);
  assert.equal(first.expiresAt, t0 + 30_000);

  // Inside custom 30s TTL: cache hit unless fresh=true
  const cached = await sampleHostTelemetry("user-190", host, t0 + 20_000, sampler, { ttlMs: 30_000 });
  assert.equal(samples, 1);
  assert.equal(cached.cpuPercent, 10);

  // Forced fresh sample bypasses cache and resets expiresAt with clamped ttlMs
  const forced = await sampleHostTelemetry("user-190", host, t0 + 20_000, sampler, {
    fresh: true,
    ttlMs: 60_000,
  });
  assert.equal(samples, 2);
  assert.equal(forced.cpuPercent, 20);
  assert.equal(forced.expiresAt, t0 + 20_000 + 60_000);
});

test("#431 stale-while-revalidate telemetry serves cached data and coalesces one slow refresh", async () => {
  const host = makeSshHost("h-telemetry-swr-431");
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const sampler = async (_cfg: HostConfig, now: number) => {
    calls += 1;
    if (calls > 1) await gate;
    return {
      status: "fresh" as const,
      sampledAt: now,
      expiresAt: now + 15_000,
      cpuPercent: calls === 1 ? 10 : 50,
      load1: 0.25,
      cpuCount: 4,
      cpuModel: "Xeon",
      memory: { usedBytes: 1024, totalBytes: 4096, percent: 25 },
      disk: { mount: "/", usedBytes: 1024, totalBytes: 4096, percent: 25 },
      gpu: null,
      error: null,
    };
  };
  const t0 = 1_700_100_000_000;
  try {
    const first = await sampleHostTelemetry("user-431", host, t0, sampler, { ttlMs: 10_000 });
    assert.equal(first.cpuPercent, 10);

    const started = Date.now();
    const stale = await sampleHostTelemetry("user-431", host, t0 + 11_000, sampler, {
      ttlMs: 10_000,
      staleWhileRevalidate: true,
    });
    assert.ok(Date.now() - started < 250, "stale telemetry should return without waiting for SSH");
    assert.equal(stale.cpuPercent, 10);
    assert.equal(calls, 2);

    const joined = await sampleHostTelemetry("user-431", host, t0 + 11_001, sampler, {
      ttlMs: 10_000,
      staleWhileRevalidate: true,
    });
    assert.equal(joined.cpuPercent, 10);
    assert.equal(calls, 2, "concurrent readers share one background refresh");

    release();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const refreshed = await sampleHostTelemetry("user-431", host, t0 + 11_020, sampler, {
      ttlMs: 10_000,
    });
    assert.equal(refreshed.cpuPercent, 50);
  } finally {
    release();
    clearHostTelemetry("user-431", host.id);
  }
});
