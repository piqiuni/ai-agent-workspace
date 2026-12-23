import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { RustNoiseResponderEngine } from "../src/mobile/gateway/noiseTransport.js";
import { createProductionMobileGatewayRuntime } from "../src/mobile/gateway/startup.js";
import {
  GATEWAY_P2P_ENABLED_ENV,
  GATEWAY_P2P_POLICY_FILE_ENV,
  loadGatewayP2pRuntimeConfiguration,
  loadGatewayP2pRuntimeConfigurationFromText,
} from "../src/mobile/p2p/config.js";
import { createGatewayP2pProductionRoutePolicyProvider } from "../src/mobile/p2p/productionPolicy.js";
import { SqliteGatewayP2pRouteGenerations } from "../src/mobile/p2p/routeState.js";

test("production startup registers P2P with a concrete policy and shared Noise sidecar", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "sovrel-p2p-startup-"));
  const database = new DatabaseSync(":memory:");
  const policyPath = path.join(root, "p2p-policy.json");
  const sidecarPath = path.join(
    root,
    process.platform === "win32" ? "noise_gateway.exe" : "noise_gateway",
  );
  try {
    writeFileSync(
      policyPath,
      JSON.stringify({
        v: 1,
        p2pPolicyRevision: 3,
        killGeneration: 2,
        leaseDurationMs: 30_000,
        maxSessionDurationMs: 60_000,
      }),
      "utf8",
    );
    writeFileSync(sidecarPath, "fixed-test-sidecar", "utf8");
    if (process.platform !== "win32") chmodSync(sidecarPath, 0o755);
    const env = {
      [GATEWAY_P2P_ENABLED_ENV]: "1",
      [GATEWAY_P2P_POLICY_FILE_ENV]: policyPath,
    };
    const configuration = loadGatewayP2pRuntimeConfiguration(env);
    assert.equal(configuration?.enabled, true);
    assert.deepEqual(configuration?.productionPolicy, {
      p2pPolicyRevision: 3,
      killGeneration: 2,
      leaseDurationMs: 30_000,
      maxSessionDurationMs: 60_000,
    });

    const runtime = createProductionMobileGatewayRuntime({
      database,
      masterSecret: Buffer.alloc(32, 0x41),
      gatewayVersion: "0.1.73-test",
      enabled: true,
      noiseEngine: new RustNoiseResponderEngine({ executablePath: sidecarPath }),
      env,
    });
    try {
      assert.ok(runtime.p2p);
      assert.equal(runtime.p2p.enabled, true);
      assert.equal(runtime.noiseExecutablePath, path.resolve(sidecarPath));
    } finally {
      await runtime.close();
    }
  } finally {
    database.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("production startup keeps P2P disabled without deployment policy and rejects invalid opt-in", async () => {
  const database = new DatabaseSync(":memory:");
  try {
    const disabled = createProductionMobileGatewayRuntime({
      database,
      masterSecret: Buffer.alloc(32, 0x42),
      gatewayVersion: "0.1.73-test",
      enabled: false,
      noiseEngine: new RustNoiseResponderEngine(),
      env: {},
    });
    assert.equal(disabled.p2p, null);
    await disabled.close();

    assert.throws(
      () => loadGatewayP2pRuntimeConfiguration({ [GATEWAY_P2P_ENABLED_ENV]: "true" }),
      /gateway_p2p_flag_invalid/u,
    );
    assert.throws(
      () => loadGatewayP2pRuntimeConfiguration({ [GATEWAY_P2P_ENABLED_ENV]: "1" }),
      /gateway_p2p_policy_required/u,
    );
    assert.throws(
      () =>
        createProductionMobileGatewayRuntime({
          database,
          masterSecret: Buffer.alloc(32, 0x43),
          gatewayVersion: "0.1.73-test",
          enabled: false,
          noiseEngine: new RustNoiseResponderEngine(),
          env: { [GATEWAY_P2P_ENABLED_ENV]: "true" },
        }),
      /gateway_p2p_flag_invalid/u,
    );
    assert.throws(
      () =>
        createProductionMobileGatewayRuntime({
          database,
          masterSecret: Buffer.alloc(32, 0x43),
          gatewayVersion: "0.1.73-test",
          enabled: false,
          noiseEngine: new RustNoiseResponderEngine(),
          p2p: {
            enabled: true,
            productionPolicy: {
              p2pPolicyRevision: 1,
              killGeneration: 0,
              leaseDurationMs: 30_000,
              maxSessionDurationMs: 60_000,
            },
          },
        }),
      /gateway_p2p_requires_mobile_protocol/u,
    );
    assert.throws(
      () =>
        loadGatewayP2pRuntimeConfigurationFromText(
          JSON.stringify({ v: 1, p2pPolicyRevision: 1, killGeneration: 0, extra: true }),
        ),
      /gateway_p2p_policy_invalid/u,
    );
    assert.throws(
      () =>
        loadGatewayP2pRuntimeConfigurationFromText(
          JSON.stringify({
            v: 1,
            p2pPolicyRevision: 1,
            killGeneration: 0,
            leaseDurationMs: 60_001,
          }),
        ),
      /gateway_p2p_policy_invalid/u,
    );
    assert.throws(
      () =>
        loadGatewayP2pRuntimeConfigurationFromText(
          JSON.stringify({
            v: 1,
            p2pPolicyRevision: 1,
            killGeneration: 0,
            maxSessionDurationMs: 8 * 60 * 60 * 1_000 + 1,
          }),
        ),
      /gateway_p2p_policy_invalid/u,
    );
  } finally {
    database.close();
  }
});

test("production route policy binds the live Relay lease and fails closed at its boundaries", () => {
  let route = {
    relayRouteId: "route_live_p2p_0123456789",
    relaySessionId: "55555555-5555-4555-8555-555555555555",
    routeGeneration: 7,
    sessionStartedAt: 900,
    userId: "owner",
    deviceId: "device",
    relayHealthy: true as const,
  };
  let now = 1_000;
  const provider = createGatewayP2pProductionRoutePolicyProvider(
    {
      inspectP2pRoute(routeId, deviceId, connectionId) {
        return routeId === route.relayRouteId &&
          deviceId === route.deviceId &&
          connectionId === route.relaySessionId
          ? route
          : null;
      },
    },
    {
      p2pPolicyRevision: 4,
      killGeneration: 2,
      leaseDurationMs: 60_000,
      maxSessionDurationMs: 280_000,
    },
    () => now,
  );
  const input = {
    connectionId: route.relaySessionId,
    routeId: route.relayRouteId,
    gatewayId: "gateway",
    userId: "owner",
    deviceId: "device",
  };
  assert.deepEqual(provider.inspect(input), {
    relayRouteId: route.relayRouteId,
    relaySessionId: route.relaySessionId,
    routeGeneration: 7,
    p2pPolicyRevision: 4,
    killGeneration: 2,
    relayHealthy: true,
    lease: {
      sessionStartedAt: 900,
      issuedAt: 1_000,
      expiresAt: 61_000,
      absoluteExpiresAt: 280_900,
    },
  });
  assert.deepEqual(
    provider.inspect({ ...input, ticketIssuedAt: 1_000 })?.lease,
    {
      sessionStartedAt: 1_000,
      issuedAt: 1_000,
      expiresAt: 61_000,
      absoluteExpiresAt: 281_000,
    },
  );
  now = 280_850;
  assert.equal(provider.inspect(input)?.lease.expiresAt, 280_900);
  assert.equal(
    provider.inspect({ ...input, connectionId: "other-connection" }),
    null,
  );
  now = 280_900;
  assert.equal(provider.inspect(input), null);
  now = 1_000;
  route = { ...route, relayHealthy: false as unknown as true };
  assert.equal(provider.inspect(input), null);
});

test("durable P2P route generations increment across sessions and stay isolated by route", () => {
  const database = new DatabaseSync(":memory:");
  try {
    const generations = new SqliteGatewayP2pRouteGenerations(database, () => 1234);
    assert.equal(generations.next("route-a"), 1);
    assert.equal(generations.next("route-a"), 2);
    assert.equal(generations.next("route-b"), 1);
    const restarted = new SqliteGatewayP2pRouteGenerations(database, () => 1235);
    assert.equal(restarted.next("route-a"), 3);
  } finally {
    database.close();
  }
});
