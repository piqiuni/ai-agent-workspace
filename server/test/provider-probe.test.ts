import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import path from "node:path";

const repo = path.resolve(import.meta.dirname, "..", "..");

function compileOnce() {
  execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "server/tsconfig.json"], {
    cwd: repo,
    stdio: "ignore",
  });
}

type FakeCliOutcome = "found" | "missing" | "timeout";

/** Fake CLI fixture: returns bounded `--version` results without a real CLI. */
function fakeCli(outcome: FakeCliOutcome) {
  return async (
    _config: unknown,
    command: string[],
    _timeoutMs: number,
  ) => ({
    ok: outcome === "found",
    stdout: outcome === "found" ? "codex-cli 0.172.0\n" : "",
    stderr: outcome === "missing" ? `spawn ${command[0]} ENOENT` : "",
    code: outcome === "found" ? 0 : null,
    timedOut: outcome === "timeout",
  });
}

function localHost(id: string, userId: string) {
  return {
    id,
    userId,
    config: {
      name: "probe fixture",
      kind: "local",
      codexBin: "codex",
      claudeBin: "claude",
      agyBin: "agy",
    },
    createdAt: 0,
    updatedAt: 0,
  };
}

test("provider probe fixture distinguishes found, missing and timeout", async () => {
  compileOnce();
  const probe = await import("../dist/provider-probe.js");
  const host = localHost("probe-outcomes", "probe-user");

  const found = await probe.probeProvider("probe-user", host, "codex", {
    now: 1_000,
    runner: fakeCli("found"),
  });
  assert.equal(found.availability, "available");
  assert.equal(found.version, "0.172.0");
  assert.equal(found.error, null);
  assert.equal(found.expiresAt, 1_000 + probe.PROVIDER_PROBE_TTL_MS);

  const missing = await probe.probeProvider("probe-user", host, "claude-code", {
    now: 1_000,
    runner: fakeCli("missing"),
  });
  assert.equal(missing.availability, "missing");
  assert.equal(missing.version, null);
  assert.equal(missing.error, "provider CLI was not found on the host");

  const timedOut = await probe.probeProvider("probe-user", host, "agy", {
    now: 1_000,
    runner: fakeCli("timeout"),
  });
  assert.equal(timedOut.availability, "unknown");
  assert.equal(timedOut.version, null);
  assert.equal(timedOut.error, "provider probe timed out");

  probe.clearProviderProbes("probe-user", host.id);
});

test("provider probe cache is reused until it expires and descriptors surface it", async () => {
  compileOnce();
  const probe = await import("../dist/provider-probe.js");
  const providers = await import("../dist/providers.js");
  const host = localHost("probe-cache", "probe-user");
  const now = Date.now();
  let calls = 0;
  const runner = async () => {
    calls += 1;
    return fakeCli("found")(undefined, ["codex"], 0);
  };

  const first = await probe.probeHostProviders("probe-user", host, { now, runner });
  assert.equal(first.length, 3);
  assert.equal(calls, 3);

  const cached = probe.cachedProviderProbe("probe-user", host.id, "codex", now + 1_000);
  assert.equal(cached?.availability, "available");
  assert.equal(cached?.probedAt, now);

  const reused = await probe.probeHostProviders("probe-user", host, { now: now + 1_000, runner });
  assert.equal(reused[0]?.probedAt, now);
  assert.equal(calls, 3, "a read inside the cache window must not launch another probe");

  const descriptor = providers.providerCapabilityDescriptor(host, "codex");
  assert.equal(descriptor.probe?.availability, "available");
  assert.equal(descriptor.probe?.version, "0.172.0");

  await probe.probeHostProviders("probe-user", host, {
    now: now + probe.PROVIDER_PROBE_TTL_MS + 1,
    runner,
    force: true,
  });
  assert.equal(calls, 6, "an explicit probe refreshes all three entries");

  probe.clearProviderProbes("probe-user", host.id);
  assert.equal(probe.cachedProviderProbe("probe-user", host.id, "codex", now + 1_000), null);
});

test("provider probe reports unsupported without launching on other Host kinds", async () => {
  compileOnce();
  const probe = await import("../dist/provider-probe.js");
  const host = {
    id: "probe-ws",
    userId: "probe-user",
    config: { name: "probe ws", kind: "ws", wsUrl: "ws://127.0.0.1:1" },
    createdAt: 0,
    updatedAt: 0,
  };
  let calls = 0;
  const runner = async () => {
    calls += 1;
    return fakeCli("found")(undefined, ["codex"], 0);
  };

  const probes = await probe.probeHostProviders("probe-user", host, { now: 1_000, runner });
  assert.equal(calls, 0);
  assert.ok(probes.every((entry) => entry.availability === "unsupported"));
  assert.ok(probes.every((entry) => entry.version === null));

  probe.clearProviderProbes("probe-user", host.id);
});
