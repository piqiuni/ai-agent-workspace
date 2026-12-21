import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { resolveMobileNoiseBinary } from "../src/mobile/gateway/noiseBinary.js";
import { createMobileGatewayRuntime } from "../src/mobile/gateway/runtime.js";

test("managed Gateway resolution requires a bundled or explicit Noise sidecar", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "sovrel-noise-resolution-"));
  try {
    const development = path.join(cwd, "packages", "mobile-e2ee", "target", "release");
    mkdirSync(development, { recursive: true });
    const devBinary = path.join(development, "noise_gateway.exe");
    writeFileSync(devBinary, "dev", "utf8");

    assert.equal(
      resolveMobileNoiseBinary({
        cwd,
        env: { CODEX_HUB_MANAGED: "1" },
        platform: "win32",
        arch: "x64",
      }).path,
      null,
    );
    assert.deepEqual(
      resolveMobileNoiseBinary({
        cwd,
        env: {},
        platform: "win32",
        arch: "x64",
      }),
      { path: devBinary, source: "development" },
    );

    const bundledDir = path.join(cwd, "bin", "win32-x64");
    mkdirSync(bundledDir, { recursive: true });
    const bundled = path.join(bundledDir, "noise_gateway.exe");
    writeFileSync(bundled, "bundled", "utf8");
    assert.deepEqual(
      resolveMobileNoiseBinary({
        cwd,
        env: { CODEX_HUB_MANAGED: "1" },
        platform: "win32",
        arch: "x64",
      }),
      { path: bundled, source: "bundle" },
    );

    assert.deepEqual(
      resolveMobileNoiseBinary({
        cwd,
        env: { CODEX_HUB_MANAGED: "1", SOVREL_MOBILE_E2EE_BIN: devBinary },
        platform: "win32",
        arch: "x64",
      }),
      { path: devBinary, source: "environment" },
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("enabled managed Gateway fails startup when no bundled sidecar is available", () => {
  const database = new DatabaseSync(":memory:");
  try {
    assert.throws(
      () =>
        createMobileGatewayRuntime({
          database,
          masterSecret: Buffer.alloc(32, 4),
          gatewayVersion: "0.1.73-test",
          enabled: true,
          env: { CODEX_HUB_MANAGED: "1" },
          relaySocketFactory: {
            async open() {
              throw new Error("not_used");
            },
          },
        }),
      /gateway_noise_engine_unavailable/u,
    );
  } finally {
    database.close();
  }
});
