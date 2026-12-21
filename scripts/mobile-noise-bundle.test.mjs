import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  assertTargetTripleMatchesPlatform,
  mobileNoisePlatform,
} from "./build-mobile-noise.mjs";
import { validateMobileNoiseBundle } from "./validate-mobile-noise-bundle.mjs";

test("mobile Noise platform names fail closed for unsupported hosts", () => {
  assert.equal(mobileNoisePlatform("win32", "x64"), "win32-x64");
  assert.equal(mobileNoisePlatform("linux", "arm64"), "linux-arm64");
  assert.throws(() => mobileNoisePlatform("freebsd", "x64"), /Unsupported/u);
  assertTargetTripleMatchesPlatform("x86_64-pc-windows-msvc", "win32-x64");
  assertTargetTripleMatchesPlatform("aarch64-apple-darwin", "darwin-arm64");
  assert.throws(
    () => assertTargetTripleMatchesPlatform("aarch64-unknown-linux-gnu", "win32-x64"),
    /does not match/u,
  );
});

test("mobile Noise bundle manifest rejects missing files, traversal and tamper", () => {
  const root = mkdtempSync(path.join(tmpdir(), "sovrel-noise-bundle-"));
  try {
    const platform = "linux-x64";
    mkdirSync(path.join(root, platform), { recursive: true });
    const binary = path.join(root, platform, "noise_gateway");
    writeFileSync(binary, "fake-sidecar-binary", "utf8");
    if (process.platform !== "win32") chmodSync(binary, 0o755);
    const sha256 = createHash("sha256").update("fake-sidecar-binary").digest("hex");
    const manifestPath = path.join(root, "manifest.json");
    writeFileSync(manifestPath, JSON.stringify({
      schemaVersion: 1,
      platform,
      targetTriple: "x86_64-unknown-linux-gnu",
      buildTarget: "x86_64-unknown-linux-gnu",
      profile: "release",
      binary: `${platform}/noise_gateway`,
      sha256,
    }));
    const validated = validateMobileNoiseBundle({ root, platformKey: platform, smoke: false });
    assert.equal(validated.binary, binary);

    writeFileSync(binary, "tampered", "utf8");
    assert.throws(
      () => validateMobileNoiseBundle({ root, platformKey: platform, smoke: false }),
      /checksum/u,
    );

    writeFileSync(manifestPath, JSON.stringify({
      schemaVersion: 1,
      platform,
      targetTriple: "x86_64-unknown-linux-gnu",
      buildTarget: "x86_64-unknown-linux-gnu",
      profile: "release",
      binary: `../${platform}/noise_gateway`,
      sha256,
    }));
    assert.throws(
      () => validateMobileNoiseBundle({ root, platformKey: platform, smoke: false }),
      /manifest is invalid/u,
    );

    writeFileSync(manifestPath, JSON.stringify({
      schemaVersion: 1,
      platform,
      targetTriple: "x86_64-unknown-linux-gnu",
      buildTarget: "aarch64-unknown-linux-gnu",
      profile: "release",
      binary: `${platform}/noise_gateway`,
      sha256,
    }));
    assert.throws(
      () => validateMobileNoiseBundle({ root, platformKey: platform, smoke: false }),
      /manifest is invalid/u,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
