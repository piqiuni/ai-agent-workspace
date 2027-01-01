import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  acceptanceStatus,
  acceptanceGates,
  gatewayEnvironment,
  inspectPackage,
  isStableProductVersion,
  normalizePort,
  normalizeExpectedSha256,
  packageVersionFromName,
  parseAcceptanceArgs,
  resolveAdminInstallAppDir,
  validatePayloadLayout,
} from "./windows-install-acceptance.mjs";

test("acceptance arguments fail closed without an explicit package", () => {
  assert.throws(() => parseAcceptanceArgs([]), /--package/);
  assert.throws(() => parseAcceptanceArgs(["--package"]), /requires a value/);
  assert.throws(() => parseAcceptanceArgs(["--package", "x.msi", "--unknown"]), /unknown argument/);
  assert.throws(
    () => parseAcceptanceArgs(["--package", "x.msi", "--launch-shell"]),
    /unknown argument/,
  );
  assert.throws(
    () => parseAcceptanceArgs(["--package", "x.msi", "--mode", "install"]),
    /mode must be one of/,
  );
});

test("acceptance arguments never target the user Gateway port", () => {
  assert.throws(() => normalizePort("8060"), /user Gateway/);
  assert.throws(() => normalizePort("80"), /between 1024 and 65535/);
  assert.equal(normalizePort("18060"), 18_060);
  assert.equal(normalizePort(null), null);

  const options = parseAcceptanceArgs([
    "--package",
    "Sovrel_0.1.10_x64_en-US.msi",
    "--expected-sha256",
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "--port",
    "19000",
    "--timeout",
    "45000",
    "--json",
  ]);
  assert.equal(options.mode, "acceptance");
  assert.equal(
    options.expectedSha256,
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  );
  assert.equal(options.port, 19_000);
  assert.equal(options.timeoutMs, 45_000);
  assert.equal("launchShell" in options, false);
  assert.equal(options.json, true);
});

test("acceptance requires a package hash while dry-run stays diagnostic", () => {
  assert.throws(
    () => parseAcceptanceArgs(["--package", "x.msi"]),
    /--expected-sha256/,
  );
  assert.throws(
    () => parseAcceptanceArgs(["--package", "x.msi", "--expected-sha256", "abc"]),
    /64-character hexadecimal/,
  );
  assert.throws(() => normalizeExpectedSha256("g".repeat(64)), /64-character hexadecimal/);

  const dryRun = parseAcceptanceArgs(["--package", "x.msi", "--mode", "dry-run"]);
  assert.equal(dryRun.expectedSha256, null);
  const status = acceptanceStatus("dry-run", {});
  assert.equal(status.accepted, false);
  assert.equal(status.diagnosticOnly, true);
  assert.equal(status.exitCode, 0);
  assert.equal(status.gates, null);
});

test("expected hashes are normalized and mismatches close the gate", () => {
  const expectedSha256 = "A".repeat(64);
  assert.equal(normalizeExpectedSha256(expectedSha256), "a".repeat(64));

  const report = {
    package: { sha256MatchesExpected: true },
  };
  assert.equal(acceptanceGates(report).gates.sha256Matches, true);
  assert.equal(
    acceptanceGates({ package: { sha256MatchesExpected: false } }).gates.sha256Matches,
    false,
  );
  assert.equal(acceptanceGates({ package: {} }).gates.sha256Matches, false);
});

test("package versions come from the delivery filename, not a guessed path", () => {
  assert.equal(
    packageVersionFromName("Sovrel_0.1.10_x64_en-US.msi"),
    "0.1.10",
  );
  assert.equal(packageVersionFromName("setup.exe"), null);
  assert.equal(
    packageVersionFromName("Sovrel_0.1.12-beta.1_x64_en-US.msi"),
    null,
  );
  assert.equal(isStableProductVersion("0.1.12"), true);
  assert.equal(isStableProductVersion("0.1.12-beta.1"), false);
  assert.equal(isStableProductVersion("0.1"), false);
});

test("payload layout requires the packaged runtime, server, web and dependencies", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "windows-install-layout-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const appDir = resolveAdminInstallAppDir(root);
  const gatewayDir = path.join(appDir, "gateway");
  assert.equal(validatePayloadLayout(appDir).ok, false);

  await mkdir(path.join(gatewayDir, "runtime"), { recursive: true });
  await mkdir(path.join(gatewayDir, "server", "dist"), { recursive: true });
  await mkdir(path.join(gatewayDir, "web"), { recursive: true });
  await mkdir(path.join(gatewayDir, "node_modules", "express"), { recursive: true });
  await writeFile(path.join(appDir, "ai-agent-workspace.exe"), "");
  await writeFile(path.join(gatewayDir, "version.json"), "{}");
  await writeFile(path.join(gatewayDir, "runtime", "node.exe"), "");
  await writeFile(path.join(gatewayDir, "server", "dist", "index.js"), "");
  await writeFile(path.join(gatewayDir, "web", "index.html"), "");
  await writeFile(path.join(gatewayDir, "node_modules", "express", "package.json"), "{}");

  const layout = validatePayloadLayout(appDir);
  assert.equal(layout.ok, true);
  assert.deepEqual(layout.missing, []);
});

test("acceptance gates only pass when every declared check passed", () => {
  const passing = {
    package: { sha256MatchesExpected: true, versionFromName: "0.1.12" },
    extraction: { layout: { ok: true } },
    payload: {
      executableVersion: { productVersion: "0.1.12", fileVersion: "0.1.12" },
      productVersionMatches: true,
      fileVersionMatches: true,
    },
    gateway: {
      health: { ok: true, product: "ai-agent-workspace", version: "0.1.12" },
      setupStatus: { body: { required: false, localOwnerMode: true } },
      termination: { graceful: true },
      portReleased: true,
    },
    ui: {
      static: { assets: 2, assetFailures: [] },
      browser: { ok: true, authMode: "local-owner" },
    },
    cleanup: { removed: true },
  };
  const pass = acceptanceGates(passing);
  assert.equal(pass.ok, true);
  assert.equal(Object.values(pass.gates).every(Boolean), true);
  const sessionPass = acceptanceGates({
    ...passing,
    gateway: {
      ...passing.gateway,
      setupStatus: { body: { required: true, localOwnerMode: false } },
    },
    ui: {
      ...passing.ui,
      browser: { ok: true, authMode: "session" },
    },
  });
  assert.equal(sessionPass.ok, true);

  const failures = {
    authEntryValid: {
      ...passing,
      ui: { ...passing.ui, browser: { ok: true, authMode: "session" } },
    },
    gracefulShutdown: {
      ...passing,
      gateway: { ...passing.gateway, termination: { graceful: false } },
    },
    portReleased: {
      ...passing,
      gateway: { ...passing.gateway, portReleased: false },
    },
    browserUi: {
      ...passing,
      ui: { ...passing.ui, browser: { ok: false, error: "browser" } },
    },
    cleanupRemoved: { ...passing, cleanup: { removed: false } },
    sha256Matches: { ...passing, package: { sha256MatchesExpected: false } },
    stableVersions: {
      ...passing,
      gateway: {
        ...passing.gateway,
        health: { ...passing.gateway.health, version: "0.1.12-beta.1" },
      },
    },
    productVersionMatches: {
      ...passing,
      payload: { ...passing.payload, productVersionMatches: false },
    },
    fileVersionMatches: {
      ...passing,
      payload: { ...passing.payload, fileVersionMatches: false },
    },
    gatewayVersionMatchesPackage: {
      ...passing,
      gateway: {
        ...passing.gateway,
        health: { ...passing.gateway.health, version: "0.1.5" },
      },
    },
  };
  for (const [field, report] of Object.entries(failures)) {
    const result = acceptanceGates(report);
    assert.equal(result.gates[field], false);
    assert.equal(result.ok, false);
  }
});

test("Gateway environment drops inherited hub settings before isolation", () => {
  const env = gatewayEnvironment(
    {
      PATH: "C:\\tools",
      SystemRoot: "C:\\Windows",
      NODE_OPTIONS: "--inspect",
      CODEX_HUB_DATA: "C:\\real-user-data",
      CODEX_HUB_SECRET: "real-secret",
      CODEX_HUB_ADMIN_USER: "real-admin",
      CODEX_HUB_CODEX_BIN: "C:\\real-codex.exe",
      codex_hub_session_ttl_ms: "1",
    },
    {
      gatewayDir: "C:\\temp\\gateway",
      dataDir: "C:\\temp\\hub-data",
      port: 19_000,
    },
  );

  assert.equal(env.PATH, "C:\\tools");
  assert.equal(env.SystemRoot, "C:\\Windows");
  assert.equal("NODE_OPTIONS" in env, false);
  assert.equal("codex_hub_session_ttl_ms" in env, false);
  assert.equal(env.HOST, "127.0.0.1");
  assert.equal(env.PORT, "19000");
  assert.equal(env.CODEX_HUB_DATA, "C:\\temp\\hub-data");
  // The join itself is platform-specific: assert the Windows separator only on
  // Windows, and the runner's native join everywhere else.
  assert.equal(
    env.CODEX_HUB_WEB,
    process.platform === "win32"
      ? "C:\\temp\\gateway\\web"
      : path.join("C:\\temp\\gateway", "web"),
  );
  assert.equal(env.CODEX_HUB_ALLOW_INITIAL_SETUP, "1");
  assert.equal(env.CODEX_HUB_MANAGED, "1");
  assert.deepEqual(
    Object.keys(env).filter((key) => key.startsWith("CODEX_HUB_")).sort(),
    [
      "CODEX_HUB_ALLOW_INITIAL_SETUP",
      "CODEX_HUB_DATA",
      "CODEX_HUB_MANAGED",
      "CODEX_HUB_WEB",
    ],
  );

  const unrelatedLaunch = gatewayEnvironment(
    { PATH: "C:\\tools", CODEX_HUB_WEB: "C:\\real-user-web" },
    {
      gatewayDir: "C:\\temp\\gateway",
      dataDir: "C:\\temp\\hub-data",
      port: 19_001,
      codexHome: "C:\\temp\\local-codex-home",
      webDir: null,
      secret: "ephemeral-fixture-secret",
    },
  );
  assert.equal("CODEX_HUB_WEB" in unrelatedLaunch, false);
  assert.equal(unrelatedLaunch.CODEX_HOME, "C:\\temp\\local-codex-home");
  assert.equal(unrelatedLaunch.CODEX_HUB_SECRET, "ephemeral-fixture-secret");
});

test("package metadata fails closed when the filename has no version", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "windows-install-name-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const unnamed = path.join(root, "setup.msi");
  await writeFile(unnamed, "not a real msi");
  await assert.rejects(() => inspectPackage(unnamed), /cannot derive a version/);
});

test("package metadata explicitly rejects prerelease versions", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "windows-install-prerelease-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prerelease = path.join(root, "Sovrel_1.2.3-beta.1_x64_en-US.msi");
  await writeFile(prerelease, "not a real msi");
  await assert.rejects(() => inspectPackage(prerelease), /stable x\.y\.z release/);
});

test("tauri.conf.json unifies Windows MSI and NSIS perMachine install path and locks WiX upgradeCode", async () => {
  const repoRoot = path.resolve(fileURLToPath(import.meta.url), "..", "..");
  const configPath = path.join(repoRoot, "src-tauri", "tauri.conf.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));

  assert.equal(config.identifier, "com.piqiuni.aiagentworkspace");
  assert.equal(config.productName, "Sovrel");

  const upgradeCode = config.bundle?.windows?.wix?.upgradeCode;
  assert.equal(upgradeCode, "2718213F-6992-5E66-8172-10B33FFA5E34");
  assert.match(
    upgradeCode,
    /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/,
  );
  assert.equal(config.bundle?.windows?.nsis?.installMode, "perMachine");
});
