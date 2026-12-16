import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { prepareServerDist } from "./dist-fixture.ts";

const dataDir = path.join(
  os.tmpdir(),
  `codex-hub-host-reachability-test-${crypto.randomUUID()}`,
);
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

test("persisted SQLite provider probes hydrate into descriptors and inventory even after restart and TTL expiry", async () => {
  const probe = await import(distModule("provider-probe.js"));
  const providers = await import(distModule("providers.js"));
  const inventory = await import(distModule("hostConfigInventory.js"));

  assert.equal(probe.PROVIDER_PROBE_TTL_MS, 10 * 60_000);

  const host = {
    id: "hydrate-local-host",
    userId: "hydrate-user",
    config: {
      name: "win",
      kind: "local" as const,
      codexBin: "codex",
      claudeBin: "claude",
      agyBin: "agy",
    },
    createdAt: 0,
    updatedAt: 0,
  };

  // Probe with an old timestamp already past PROVIDER_PROBE_TTL_MS.
  const oldTime = Date.now() - probe.PROVIDER_PROBE_TTL_MS - 60_000;
  await probe.probeProvider("hydrate-user", host, "codex", {
    now: oldTime,
    force: true,
    runner: async (_config, command) =>
      command[1] === "login"
        ? { ok: true, stdout: "Logged in as test\n", stderr: "", code: 0, timedOut: false }
        : { ok: true, stdout: "codex-cli 0.172.0\n", stderr: "", code: 0, timedOut: false },
  });

  // Simulate process restart by wiping all in-memory probe caches.
  probe.resetInMemoryProviderProbeCacheForTests();

  const descriptor = providers.providerCapabilityDescriptor(host, "codex");
  assert.equal(descriptor.probe?.availability, "available");
  assert.equal(descriptor.probe?.version, "0.172.0");
  assert.equal(descriptor.probe?.loginStatus, "authenticated");
  assert.equal(descriptor.probe?.probedAt, oldTime);

  const configInv = await inventory.inventoryHostConfig("hydrate-user", host);
  const codexInv = configInv.providerProbes.find((entry) => entry.provider === "codex");
  assert.equal(codexInv?.cached, true);
  assert.equal(codexInv?.availability, "available");
  assert.equal(codexInv?.version, "0.172.0");

  probe.clearProviderProbes("hydrate-user", host.id);
});

test("projectHostConnectivity separates OS/SSH reachability from Codex CLI availability", async () => {
  const { projectHostConnectivity } = await import(distModule("hostReachability.js"));

  // Enabled local host is always reachable even before Codex RPC starts.
  assert.deepEqual(
    projectHostConnectivity({
      kind: "local",
      enabled: true,
      connectionStatus: "unknown",
      errorKind: null,
      telemetry: null,
      providerProbes: [],
    }),
    { hostReachable: true, cliStatus: "unknown" },
  );

  // SSH host with fresh telemetry and missing Codex CLI is reachable + CLI missing.
  assert.deepEqual(
    projectHostConnectivity({
      kind: "ssh",
      enabled: true,
      connectionStatus: "offline",
      errorKind: "cli-missing",
      telemetry: {
        status: "fresh",
        sampledAt: Date.now(),
        expiresAt: Date.now() + 15_000,
        cpuPercent: 7,
        load1: 0.2,
        cpuCount: 4,
        memory: { usedBytes: 52, totalBytes: 100, percent: 52 },
        disk: { mount: "/", usedBytes: 69, totalBytes: 100, percent: 69 },
        gpu: null,
        error: null,
      },
      providerProbes: [
        {
          provider: "codex",
          availability: "missing",
          version: null,
          loginStatus: null,
          probedAt: Date.now(),
          expiresAt: Date.now() + 600_000,
          error: "provider CLI was not found on the host",
          errorKind: "cli-missing",
        },
      ],
    }),
    { hostReachable: true, cliStatus: "missing" },
  );

  // A fresh successful probe wins over stale app-server error metadata.
  assert.deepEqual(
    projectHostConnectivity({
      kind: "ssh",
      enabled: true,
      connectionStatus: "offline",
      errorKind: "cli-missing",
      telemetry: null,
      providerProbes: [
        {
          provider: "codex",
          availability: "available",
          version: "0.172.0",
          loginStatus: "authenticated",
          probedAt: Date.now(),
          expiresAt: Date.now() + 600_000,
          error: null,
          errorKind: null,
        },
      ],
    }),
    { hostReachable: true, cliStatus: "ready" },
  );

  // Truly unreachable SSH host without telemetry stays unreachable.
  assert.deepEqual(
    projectHostConnectivity({
      kind: "ssh",
      enabled: true,
      connectionStatus: "offline",
      errorKind: "unreachable",
      telemetry: null,
      providerProbes: [],
    }),
    { hostReachable: false, cliStatus: "error" },
  );

  // Disabled host is never reachable.
  assert.deepEqual(
    projectHostConnectivity({
      kind: "local",
      enabled: false,
      connectionStatus: "disabled",
      errorKind: null,
      telemetry: null,
      providerProbes: [],
    }),
    { hostReachable: false, cliStatus: "unknown" },
  );
});

test("StdioTransport preserves exit code 127 on pending initialize so classifyProbeFailure reports cli-missing", async () => {
  const { StdioTransport } = await import(distModule("rpc/transport.js"));
  const { classifyProbeFailure } = await import(distModule("probe.js"));

  const transport = new StdioTransport({
    command: process.execPath,
    args: ["-e", "process.exit(127)"],
  });

  let caught: Error | null = null;
  try {
    await transport.request("initialize", {}, 5_000);
  } catch (error) {
    caught = error as Error;
  } finally {
    transport.close();
  }

  assert.ok(caught, "expected initialize to reject when child exits 127");
  assert.match(caught.message, /code=127/);
  const classified = classifyProbeFailure(caught, "offline");
  assert.equal(classified.kind, "cli-missing");
  assert.equal(classified.detail, "codex CLI was not found on the host");
});
