import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
  probeMobileNoiseBinary,
  resolveMobileNoiseBinary,
  validateMobileNoiseExecutable,
} from "../src/mobile/gateway/noiseBinary.js";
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

    const invalidExplicit = path.join(cwd, "directory.exe");
    mkdirSync(invalidExplicit);
    assert.equal(validateMobileNoiseExecutable(invalidExplicit, "win32"), false);
    assert.deepEqual(
      resolveMobileNoiseBinary({
        cwd,
        env: { CODEX_HUB_MANAGED: "1", SOVREL_MOBILE_E2EE_BIN: invalidExplicit },
        platform: "win32",
        arch: "x64",
      }),
      { path: null, source: null },
    );
    const wrongExtension = path.join(cwd, "noise_gateway.txt");
    writeFileSync(wrongExtension, "not executable", "utf8");
    assert.equal(validateMobileNoiseExecutable(wrongExtension, "win32"), false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("startup sidecar probe is bounded and validates the reported build target", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "sovrel-noise-probe-"));
  try {
    const executable = path.join(cwd, "noise_gateway.exe");
    writeFileSync(executable, "sidecar", "utf8");
    const response = JSON.stringify({
      id: 1,
      ok: true,
      result: { pong: true, buildTarget: "x86_64-pc-windows-msvc" },
    });
    const ok = await probeMobileNoiseBinary(executable, {
      platform: "win32",
      arch: "x64",
      spawnImpl: fakeSpawn(response, 0) as unknown as typeof spawn,
    });
    assert.equal(ok.buildTarget, "x86_64-pc-windows-msvc");
    assert.equal(ok.p2pBinding, false);
    await assert.rejects(
      probeMobileNoiseBinary(executable, {
        platform: "win32",
        arch: "x64",
        requireP2pBinding: true,
        spawnImpl: fakeSpawn(response, 0) as unknown as typeof spawn,
      }),
      /mobile_noise_sidecar_p2p_unsupported/u,
    );
    const p2pResponse = [
      JSON.stringify({
        id: 1,
        ok: true,
        result: { pong: true, buildTarget: "x86_64-pc-windows-msvc" },
      }),
      JSON.stringify({
        id: 2,
        ok: true,
        result: { handleId: "noise-1" },
      }),
    ].join("\n");
    const p2p = await probeMobileNoiseBinary(executable, {
      platform: "win32",
      arch: "x64",
      requireP2pBinding: true,
      spawnImpl: fakeSpawn(p2pResponse, 0) as unknown as typeof spawn,
    });
    assert.equal(p2p.p2pBinding, true);

    await assert.rejects(
      probeMobileNoiseBinary(executable, {
        platform: "win32",
        arch: "x64",
        spawnImpl: fakeSpawn(
          JSON.stringify({
            id: 1,
            ok: true,
            result: { pong: true, buildTarget: "aarch64-unknown-linux-gnu" },
          }),
          0,
        ) as unknown as typeof spawn,
      }),
      /mobile_noise_sidecar_probe_invalid/u,
    );
    await assert.rejects(
      probeMobileNoiseBinary(executable, {
        platform: "win32",
        arch: "x64",
        maxOutputBytes: 128,
        spawnImpl: fakeSpawn("x".repeat(200), 0) as unknown as typeof spawn,
      }),
      /mobile_noise_sidecar_output_too_large/u,
    );
    await assert.rejects(
      probeMobileNoiseBinary(executable, {
        platform: "win32",
        arch: "x64",
        timeoutMs: 20,
        spawnImpl: fakeSpawn(null, null) as unknown as typeof spawn,
      }),
      /mobile_noise_sidecar_timeout/u,
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

function fakeSpawn(output: string | null, exitCode: number | null) {
  return () => {
    const child = new EventEmitter() as EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      kill(): boolean;
    };
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    if (output !== null) {
      setImmediate(() => {
        child.stdout.write(output);
        child.stdout.end();
        setImmediate(() => child.emit("close", exitCode));
      });
    }
    return child;
  };
}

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
