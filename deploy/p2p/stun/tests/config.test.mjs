import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  loadStunConfig,
  parseStunConfig,
  StunConfigError,
  summarizeConfig,
} from "../config.mjs";
import { configExamplePath, readConfigExample } from "./helpers.mjs";

function expectConfigError(action, code) {
  assert.throws(
    action,
    (error) => error instanceof StunConfigError && error.code === code,
    `expected ${code}`,
  );
}

test("example config is explicit, STUN-only, and passes strict validation", () => {
  const input = readConfigExample();
  const config = parseStunConfig(input);
  assert.equal(config.schemaVersion, 1);
  assert.equal(config.role, "stun-only");
  assert.deepEqual(config.features, {
    binding: true,
    turn: false,
    allocation: false,
    relay: false,
    forwarding: false,
    businessData: false,
  });
  assert.deepEqual(config.listeners, [
    { family: "ipv4", host: "0.0.0.0", port: 3478 },
    { family: "ipv6", host: "::", port: 3478 },
  ]);
  assert.deepEqual(config.health, { host: "127.0.0.1", port: 9641 });
  assert.equal(config.amplification.echoRequestAttributes, false);
  assert.equal(config.amplification.maxRequestBytes, 256);
  assert.equal(config.amplification.maxResponseBytes, 48);
  assert.equal(config.amplification.maxRatio, 2.5);
  assert.equal(config.logging.mode, "aggregate-only");

  const summary = summarizeConfig(config);
  assert.equal(summary.udpListeners, 2);
  assert.deepEqual(summary.families, ["ipv4", "ipv6"]);
  assert.equal(JSON.stringify(summary).includes("3478"), false);
  assert.equal(JSON.stringify(summary).includes("127.0.0.1"), false);
  assert.equal(loadStunConfig(configExamplePath).role, "stun-only");
});

test("unknown keys, unsafe features, and implicit bindings are rejected", () => {
  const base = readConfigExample();
  expectConfigError(() => parseStunConfig({ ...base, extra: true }), "invalid_root");
  expectConfigError(
    () => parseStunConfig({ ...base, schemaVersion: 2 }),
    "unsupported_schema_version",
  );
  expectConfigError(
    () => parseStunConfig({ ...base, role: "turn" }),
    "invalid_role",
  );
  expectConfigError(
    () => parseStunConfig({
      ...base,
      features: { ...base.features, turn: true },
    }),
    "invalid_features",
  );
  expectConfigError(
    () => parseStunConfig({
      ...base,
      features: { ...base.features, forwarding: "no" },
    }),
    "invalid_features",
  );
  expectConfigError(
    () => parseStunConfig({ ...base, listeners: [] }),
    "invalid_listeners",
  );
  expectConfigError(
    () => parseStunConfig({
      ...base,
      listeners: [{ family: "ipv4", host: "localhost", port: 3478 }],
    }),
    "invalid_listener",
  );
  expectConfigError(
    () => parseStunConfig({
      ...base,
      listeners: [{ family: "ipv6", host: "127.0.0.1", port: 3478 }],
    }),
    "invalid_listener",
  );
  expectConfigError(
    () => parseStunConfig({
      ...base,
      listeners: [
        { family: "ipv4", host: "0.0.0.0", port: 3478 },
        { family: "ipv4", host: "127.0.0.1", port: 3478 },
      ],
    }),
    "conflicting_listeners",
  );
  expectConfigError(
    () => parseStunConfig({
      ...base,
      health: { host: "0.0.0.0", port: 9641 },
    }),
    "invalid_health",
  );
});

test("rate, amplification, and logging bounds fail closed", () => {
  const base = readConfigExample();
  const withAmplification = (changes) =>
    parseStunConfig({
      ...base,
      amplification: { ...base.amplification, ...changes },
    });
  expectConfigError(
    () => withAmplification({ minRequestBytes: 19 }),
    "invalid_amplification",
  );
  expectConfigError(
    () => withAmplification({ maxRatio: 3 }),
    "invalid_amplification",
  );
  expectConfigError(
    () => withAmplification({ echoRequestAttributes: true }),
    "invalid_amplification",
  );
  expectConfigError(
    () => withAmplification({ maxResponseBytes: 128 }),
    "invalid_amplification",
  );
  expectConfigError(
    () => withAmplification({ maxAttributes: 17 }),
    "invalid_amplification",
  );

  const withLimits = (changes) =>
    parseStunConfig({ ...base, limits: { ...base.limits, ...changes } });
  expectConfigError(() => withLimits({ globalPacketsPerSecond: 0 }), "invalid_limits");
  expectConfigError(() => withLimits({ perSourceBurst: 0 }), "invalid_limits");
  expectConfigError(() => withLimits({ maxTrackedSources: 16_385 }), "invalid_limits");
  expectConfigError(() => withLimits({ sourceIdleTtlMs: 999 }), "invalid_limits");

  expectConfigError(
    () => parseStunConfig({ ...base, logging: { ...base.logging, mode: "requests" } }),
    "invalid_logging",
  );
});

test("file loader rejects non-absolute, BOM, and symlinked config paths without path leakage", () => {
  expectConfigError(
    () => loadStunConfig("relative/config.json"),
    "absolute_config_path_required",
  );

  const dir = mkdtempSync(path.join(tmpdir(), "stun-config-"));
  try {
    const bomFile = path.join(dir, "bom.json");
    writeFileSync(bomFile, `\uFEFF${JSON.stringify(readConfigExample())}`, "utf8");
    expectConfigError(() => loadStunConfig(bomFile), "config_bom_rejected");

    const invalidFile = path.join(dir, "invalid.json");
    writeFileSync(invalidFile, "{", "utf8");
    assert.throws(
      () => loadStunConfig(invalidFile),
      (error) =>
        error instanceof StunConfigError &&
        error.code === "config_json_invalid" &&
        !error.message.includes(dir),
    );

    if (process.platform !== "win32") {
      const validFile = path.join(dir, "valid.json");
      writeFileSync(validFile, JSON.stringify(readConfigExample()), { encoding: "utf8", mode: 0o600 });
      const link = path.join(dir, "link.json");
      symlinkSync(validFile, link);
      expectConfigError(() => loadStunConfig(link), "config_symlink_rejected");
      chmodSync(validFile, 0o666);
      expectConfigError(
        () => loadStunConfig(validFile),
        "config_writable_by_group_or_other",
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
