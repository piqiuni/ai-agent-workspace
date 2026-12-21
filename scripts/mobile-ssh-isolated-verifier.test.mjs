import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  DEFAULT_TEMPORARY_MOBILE_PROTOCOL_PORT,
  buildVerificationPlan,
  renderOpenSshConfig,
  validateMobileProtocolPort,
  validateTemporaryAccount,
  validateTemporarySshPort,
  writeTemporaryConfigBundle,
} from "./mobile-ssh-isolated-verifier.mjs";

test("temporary account and port validation rejects production/ambiguous values", () => {
  assert.equal(validateTemporaryAccount("sovrel-mobile-verify"), "sovrel-mobile-verify");
  for (const value of ["Administrator", "admin", "sovrel", "sovrel-mobile-", "sovrel-mobile-a"]) {
    assert.throws(() => validateTemporaryAccount(value));
  }
  assert.equal(validateTemporarySshPort(22222), 22222);
  for (const value of [22, 80, 8060, 18443, 65536, 22.5]) {
    assert.throws(() => validateTemporarySshPort(value));
  }
  assert.equal(validateMobileProtocolPort(18443), 18443);
  for (const value of [22, 1023, 8060, 22222, 65536, 22.5]) {
    assert.throws(() => validateMobileProtocolPort(value));
  }
});

test("generated config allows only a fixed loopback forwarding destination", () => {
  const config = renderOpenSshConfig({
    accountName: "sovrel-mobile-verify",
    port: 22222,
    bundleDir: path.join(tmpdir(), "sovrel-mobile-verify-config"),
  });
  assert.match(config, /^ListenAddress 127\.0\.0\.1$/m);
  assert.match(config, /^AllowTcpForwarding local$/m);
  assert.match(config, /^AllowStreamLocalForwarding no$/m);
  assert.match(config, /^AllowAgentForwarding no$/m);
  assert.match(config, /^X11Forwarding no$/m);
  assert.match(config, /^GatewayPorts no$/m);
  assert.match(
    config,
    new RegExp(`^PermitOpen 127\\.0\\.0\\.1:${DEFAULT_TEMPORARY_MOBILE_PROTOCOL_PORT}$`, "m"),
  );
  assert.doesNotMatch(config, /^PermitOpen 127\.0\.0\.1:8060$/m);
  assert.match(config, /^PermitTTY no$/m);
  assert.match(config, /^PermitTunnel no$/m);
  assert.match(config, /^AuthenticationMethods publickey$/m);
  assert.match(config, /^\s+ForceCommand ".*deny-command\.cmd"$/m);
  assert.doesNotMatch(config, /^Subsystem\s+sftp/im);
  assert.doesNotMatch(config, /AllowTcpForwarding\s+yes/i);
  assert.doesNotMatch(config, /PasswordAuthentication\s+yes/i);
});

test("default plan is dry-run and contains no callable broad forwarding API", () => {
  const built = buildVerificationPlan();
  assert.equal(built.plan.mode, "dry-run");
  assert.equal(built.plan.mobileProtocolTarget.host, "127.0.0.1");
  assert.equal(built.plan.mobileProtocolTarget.port, DEFAULT_TEMPORARY_MOBILE_PROTOCOL_PORT);
  assert.equal(built.plan.gatewayHttpPort, 8060);
  assert.match(
    built.files["authorized_keys"],
    new RegExp(`permitopen="127\\.0\\.0\\.1:${DEFAULT_TEMPORARY_MOBILE_PROTOCOL_PORT}"`),
  );
  assert.match(built.files["deny-command.cmd"], /exit \/b 1/);
  assert.ok(
    built.plan.safety.some((line) =>
      line.includes("Never edit %ProgramData%\\ssh\\sshd_config"),
    ),
  );
});

test("write mode creates only a fresh OS-temp bundle and never system SSH files", () => {
  const tempRoot = path.resolve(tmpdir());
  const result = writeTemporaryConfigBundle({
    accountName: "sovrel-mobile-test",
    port: 22223,
  });
  try {
    assert.equal(result.plan.mode, "temporary-config-bundle");
    assert.ok(path.resolve(result.bundleDir).startsWith(`${tempRoot}${path.sep}`));
    assert.match(
      readFileSync(path.join(result.bundleDir, "sshd_config"), "utf8"),
      new RegExp(`^PermitOpen 127\\.0\\.0\\.1:${DEFAULT_TEMPORARY_MOBILE_PROTOCOL_PORT}$`, "m"),
    );
    assert.match(
      readFileSync(path.join(result.bundleDir, "PLAN.md"), "utf8"),
      /disconnect and account\/key revocation/i,
    );
  } finally {
    const resolved = path.resolve(result.bundleDir);
    if (!resolved.startsWith(`${tempRoot}${path.sep}`)) {
      throw new Error("Refusing cleanup outside OS temp directory");
    }
    rmSync(resolved, { recursive: true, force: true });
  }
});

test("custom mobile listener port stays distinct from a custom HTTP/UI port", () => {
  const config = renderOpenSshConfig({
    accountName: "sovrel-mobile-verify",
    port: 22333,
    bundleDir: path.join(tmpdir(), "sovrel-mobile-verify-custom"),
    mobileProtocolPort: 19443,
    gatewayHttpPort: 9060,
  });
  assert.match(config, /^PermitOpen 127\.0\.0\.1:19443$/m);
  assert.doesNotMatch(config, /^PermitOpen 127\.0\.0\.1:(?:8060|9060)$/m);
  const built = buildVerificationPlan({
    port: 22333,
    mobileProtocolPort: 19443,
    gatewayHttpPort: 9060,
  });
  assert.equal(built.plan.temporarySshPort, 22333);
  assert.equal(built.plan.gatewayHttpPort, 9060);
  assert.match(built.files["authorized_keys"], /permitopen="127\.0\.0\.1:19443"/);
  assert.doesNotMatch(built.files["authorized_keys"], /22222|8060|9060/);
  assert.throws(() =>
    buildVerificationPlan({
      mobileProtocolPort: 9060,
      gatewayHttpPort: 9060,
    }),
  );
});
