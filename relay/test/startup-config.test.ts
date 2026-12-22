import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { startupFailure } from "../src/main.js";
import { SelfHostConfigError } from "../src/selfHostConfig.js";
import {
  isContainerRuntime,
  parseLegacyDevGrants,
  resolveStartupMode,
} from "../src/startupConfig.js";

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function runMain(env: NodeJS.ProcessEnv): ReturnType<typeof spawnSync> {
  const entry = fileURLToPath(new URL("../src/main.js", import.meta.url));
  return spawnSync(process.execPath, [entry], {
    env: {
      ...process.env,
      NODE_ENV: "test",
      RELAY_CONFIG_FILE: "",
      RELAY_DEV_LEGACY_MODE: "",
      RELAY_DEV_ROUTES_JSON: "",
      RELAY_ALLOW_INSECURE_LOOPBACK: "0",
      RELAY_TLS_CERT_FILE: "",
      RELAY_TLS_KEY_FILE: "",
      ...env,
    },
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true,
  });
}

function failureRecord(result: ReturnType<typeof spawnSync>): {
  readonly event?: unknown;
  readonly code?: unknown;
  readonly message?: unknown;
} {
  const lines = `${result.stderr ?? ""}`.trim().split(/\r?\n/u);
  assert.equal(result.status, 1);
  assert.equal(lines.length, 1);
  return JSON.parse(lines[0]!) as Record<string, unknown>;
}

test("production and container startup require a self-host config", () => {
  assert.deepEqual(
    resolveStartupMode(
      { NODE_ENV: "production", RELAY_CONFIG_FILE: "/config/relay.json" },
      { container: false },
    ),
    { kind: "self-host", configFile: "/config/relay.json" },
  );
  for (const [env, options] of [
    [{ NODE_ENV: "production", RELAY_DEV_LEGACY_MODE: "1" }, { container: false }],
    [{ NODE_ENV: "test", RELAY_DEV_LEGACY_MODE: "1" }, { container: true }],
    [{ NODE_ENV: "test" }, { container: false }],
  ] as const) {
    assert.throws(
      () => resolveStartupMode(env, options),
      (error: unknown) =>
        error instanceof SelfHostConfigError && error.code === "config_required",
    );
  }
  assert.equal(
    resolveStartupMode(
      { NODE_ENV: "development", RELAY_DEV_LEGACY_MODE: "1" },
      { container: false },
    ).kind,
    "legacy-dev",
  );
  assert.equal(isContainerRuntime({ container: "podman" }), true);
});

test("legacy development grants accept hashes only and reject raw tokens", () => {
  const routeId = "route_dev_legacy_0123456789";
  const gatewayHash = sha256("gateway-dev-credential");
  const mobileHash = sha256("mobile-dev-credential");
  const grants = parseLegacyDevGrants(
    JSON.stringify([
      {
        routeId,
        gatewayCredentialSha256: gatewayHash,
        mobileCredentialSha256: mobileHash,
        credentialMode: "reusable",
      },
    ]),
  );
  assert.deepEqual(grants, [
    {
      routeId,
      role: "gateway",
      credentialSha256: gatewayHash,
      credentialMode: "reusable",
    },
    {
      routeId,
      role: "mobile",
      credentialSha256: mobileHash,
      credentialMode: "reusable",
    },
  ]);

  const rawToken = "raw-dev-token-must-not-be-accepted";
  assert.throws(
    () =>
      parseLegacyDevGrants(
        JSON.stringify([{ routeId, token: rawToken, roles: ["gateway"] }]),
      ),
    (error: unknown) =>
      error instanceof SelfHostConfigError &&
      error.code === "invalid_dev_route_grant" &&
      !error.message.includes(rawToken),
  );
});

test("main entrypoint refuses production fallback and redacts failure paths", () => {
  const production = runMain({
    NODE_ENV: "production",
    RELAY_DEV_LEGACY_MODE: "1",
  });
  const productionLog = failureRecord(production);
  assert.equal(productionLog.event, "relay_startup_failed");
  assert.equal(productionLog.code, "config_required");
  assert.equal(`${production.stdout}${production.stderr}`.includes("legacy-dev"), false);

  const dir = mkdtempSync(path.join(tmpdir(), "relay-legacy-tls-"));
  try {
    const certFile = path.join(dir, "cert.pem");
    const keyFile = path.join(dir, "privkey.pem");
    writeFileSync(certFile, "not-a-certificate");
    writeFileSync(keyFile, "x".repeat(40));
    if (process.platform !== "win32") chmodSync(keyFile, 0o644);
    const unsafe = runMain({
      RELAY_DEV_LEGACY_MODE: "1",
      RELAY_TLS_CERT_FILE: certFile,
      RELAY_TLS_KEY_FILE: keyFile,
    });
    const unsafeLog = failureRecord(unsafe);
    assert.equal(unsafeLog.code, "tls_file_invalid");
    assert.equal(`${unsafe.stdout}${unsafe.stderr}`.includes(dir), false);

    const rawToken = "raw-legacy-token-do-not-echo";
    const raw = runMain({
      RELAY_DEV_LEGACY_MODE: "1",
      RELAY_ALLOW_INSECURE_LOOPBACK: "1",
      RELAY_DEV_ROUTES_JSON: JSON.stringify([
        {
          routeId: "route_dev_legacy_0123456789",
          token: rawToken,
          roles: ["gateway"],
        },
      ]),
    });
    const rawLog = failureRecord(raw);
    assert.equal(rawLog.code, "invalid_dev_route_grant");
    assert.equal(`${raw.stdout}${raw.stderr}`.includes(rawToken), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unknown startup errors never echo raw paths", () => {
  assert.deepEqual(startupFailure(new Error("C:\\private\\secret-path")), {
    code: "startup_failed",
    message: "relay startup failed",
  });
});
