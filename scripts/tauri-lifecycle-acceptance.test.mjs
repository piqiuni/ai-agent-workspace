import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import {
  acceptanceGates,
  isolatedEnvironment,
  isWithin,
  normalizeIdentifier,
  normalizePort,
  parseAcceptanceArgs,
  validateIsolation,
} from "./tauri-lifecycle-acceptance.mjs";

const PRODUCTION_PROFILE = path.resolve("C:\\Users\\test\\AppData\\Local\\com.piqiuni.aiagentworkspace");

test("arguments require an explicit isolated variant", () => {
  assert.throws(() => parseAcceptanceArgs([]), /--exe/);
  assert.throws(() => parseAcceptanceArgs(["---exe"]), /unknown argument/);
  assert.throws(() => parseAcceptanceArgs(["--exe", "a.exe"]), /--app-root/);
  assert.throws(
    () => parseAcceptanceArgs(["--exe", "a.exe", "--app-root", "root"]),
    /--expect-identifier/,
  );
});

test("arguments parse a complete isolated launch", () => {
  const options = parseAcceptanceArgs([
    "--exe",
    "C:\\build\\app.exe",
    "--app-root",
    "C:\\build\\app-root",
    "--expect-identifier",
    "com.piqiuni.aiagentworkspace.t1acceptance",
    "--port",
    "23996",
    "--json",
  ]);
  assert.equal(options.exePath, "C:\\build\\app.exe");
  assert.equal(options.identifier, "com.piqiuni.aiagentworkspace.t1acceptance");
  assert.equal(options.port, 23996);
  assert.equal(options.json, true);
});

test("the production identifier and user gateway port are rejected", () => {
  assert.throws(() => normalizeIdentifier("com.piqiuni.aiagentworkspace"), /production identifier/);
  assert.throws(() => normalizePort("8060"), /user Gateway/);
  assert.throws(() => normalizePort("80"), /between 1024 and 65535/);
  assert.equal(normalizePort(null), null);
});

test("isolation refuses roots and executables inside the production profile", () => {
  assert.equal(isWithin(PRODUCTION_PROFILE, PRODUCTION_PROFILE), true);
  assert.equal(isWithin(path.join(PRODUCTION_PROFILE, "hub"), PRODUCTION_PROFILE), true);
  assert.equal(isWithin("C:\\build\\app-root", PRODUCTION_PROFILE), false);
  assert.throws(
    () =>
      validateIsolation({
        exePath: "C:\\build\\app.exe",
        appRoot: PRODUCTION_PROFILE,
        identifier: "com.piqiuni.aiagentworkspace.t1acceptance",
        productionProfile: PRODUCTION_PROFILE,
      }),
    /inside the production profile/,
  );
  assert.throws(
    () =>
      validateIsolation({
        exePath: path.join(PRODUCTION_PROFILE, "app.exe"),
        appRoot: "C:\\build\\app-root",
        identifier: "com.piqiuni.aiagentworkspace.t1acceptance",
        productionProfile: PRODUCTION_PROFILE,
      }),
    /inside the production profile/,
  );
});

test("the launch environment strips inherited Hub configuration", () => {
  const env = isolatedEnvironment(
    {
      Path: "C:\\Windows",
      AI_AGENT_WORKSPACE_PORT: "8060",
      CODEX_HUB_DATA: "C:\\real-hub-data",
      CODEX_HUB_ALLOW_INITIAL_SETUP: "1",
      NODE_OPTIONS: "--require=evil",
    },
    { port: 23996 },
  );
  assert.equal(env.Path, "C:\\Windows");
  assert.equal(env.AI_AGENT_WORKSPACE_PORT, "23996");
  assert.equal(env.CODEX_HUB_DATA, undefined);
  assert.equal(env.CODEX_HUB_ALLOW_INITIAL_SETUP, undefined);
  assert.equal(env.NODE_OPTIONS, undefined);
});

test("gates fail closed on missing evidence", () => {
  const { gates, ok } = acceptanceGates({});
  assert.equal(ok, false);
  assert.equal(gates.variantExe, false);
  assert.equal(gates.gatewayHealthy, false);
  assert.equal(gates.forcedKillCleanedUp, false);
});

test("a complete report passes only when every lifecycle gate holds", () => {
  const report = {
    variant: { embeddedIdentifier: true, embeddedAppRoot: true },
    gateway: { port: 23996, health: { ok: true, product: "ai-agent-workspace" } },
    windows: { trayPresent: true, hotkeyPresent: true, hotkeyError: 1409 },
    singleInstance: { forwarded: true, appProcesses: 1 },
    forcedKill: { cleanedUp: true, portReleased: true },
    environment: {
      userGatewayBefore: { reachable: false },
      userGatewayAfter: { reachable: false },
    },
  };
  const { gates, ok } = acceptanceGates(report);
  assert.equal(ok, true);
  assert.deepEqual(Object.values(gates).filter((passed) => !passed), []);

  report.windows.hotkeyError = 0;
  assert.equal(acceptanceGates(report).ok, false);
});
