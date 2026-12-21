#!/usr/bin/env node

import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MOBILE_LOOPBACK_HOST = "127.0.0.1";
export const DEFAULT_TEMPORARY_MOBILE_PROTOCOL_PORT = 18443;
export const DEFAULT_GATEWAY_HTTP_PORT = 8060;
export const DEFAULT_TEMPORARY_ACCOUNT = "sovrel-mobile-verify";
export const DEFAULT_TEMPORARY_SSH_PORT = 22222;

const ACCOUNT_PATTERN = /^sovrel-mobile-[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])$/;

export function validateTemporaryAccount(value) {
  if (typeof value !== "string" || !ACCOUNT_PATTERN.test(value) || value.length > 48) {
    throw new Error("Temporary account must match sovrel-mobile-<2..40 lowercase chars>");
  }
  return value;
}

export function validateTemporarySshPort(
  value,
  mobileProtocolPort = DEFAULT_TEMPORARY_MOBILE_PROTOCOL_PORT,
  gatewayHttpPort = DEFAULT_GATEWAY_HTTP_PORT,
) {
  if (
    !Number.isSafeInteger(value) ||
    value < 1024 ||
    value > 65535 ||
    value === mobileProtocolPort ||
    value === gatewayHttpPort ||
    value === 22
  ) {
    throw new Error(
      "Temporary sshd port must be an isolated 1024-65535 port distinct from HTTP and mobile-protocol ports",
    );
  }
  return value;
}

export function validateGatewayHttpPort(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 65535) {
    throw new Error("Gateway HTTP/UI port must be an integer in 1-65535");
  }
  return value;
}

export function validateMobileProtocolPort(
  value,
  sshPort = DEFAULT_TEMPORARY_SSH_PORT,
  gatewayHttpPort = DEFAULT_GATEWAY_HTTP_PORT,
) {
  if (
    !Number.isSafeInteger(value) ||
    value < 1024 ||
    value > 65535 ||
    value === DEFAULT_GATEWAY_HTTP_PORT ||
    value === gatewayHttpPort ||
    value === sshPort
  ) {
    throw new Error(
      "Mobile protocol port must be a dedicated 1024-65535 loopback port distinct from SSH, 8060 and the HTTP/UI port",
    );
  }
  return value;
}

function normalizeBundleDir(value) {
  if (
    typeof value !== "string" ||
    value.length < 3 ||
    value.length > 220 ||
    /[\u0000-\u001f"]/.test(value) ||
    !path.isAbsolute(value)
  ) {
    throw new Error("Verifier bundle directory must be an absolute, control-free path");
  }
  return value.replace(/\\/g, "/");
}

export function renderDenyCommand() {
  return [
    "@echo off",
    "rem This file is the only command Windows OpenSSH may attempt to start.",
    "rem S1 must prove that shell, exec and legacy SCP are denied.",
    "exit /b 1",
    "",
  ].join("\r\n");
}

export function renderAuthorizedKeysTemplate({
  mobileProtocolPort,
  sshPort,
  gatewayHttpPort,
}) {
  const httpPort = validateGatewayHttpPort(gatewayHttpPort);
  const targetPort = validateMobileProtocolPort(mobileProtocolPort, sshPort, httpPort);
  validateTemporarySshPort(sshPort, targetPort, httpPort);
  return [
    "# Paste exactly one dedicated mobile public key below, in a single line.",
    "# Remove this placeholder comment before starting the temporary sshd.",
    `# restrict,port-forwarding,permitopen="${MOBILE_LOOPBACK_HOST}:${targetPort}" <MOBILE_PUBLIC_KEY>`,
    "",
  ].join("\n");
}

export function renderOpenSshConfig({
  accountName,
  port,
  bundleDir,
  mobileProtocolPort = DEFAULT_TEMPORARY_MOBILE_PROTOCOL_PORT,
  gatewayHttpPort = DEFAULT_GATEWAY_HTTP_PORT,
}) {
  const account = validateTemporaryAccount(accountName);
  const httpPort = validateGatewayHttpPort(gatewayHttpPort);
  const mobilePort = validateMobileProtocolPort(mobileProtocolPort, port, httpPort);
  const sshPort = validateTemporarySshPort(port, mobilePort, httpPort);
  const dir = normalizeBundleDir(bundleDir);
  const authorizedKeys = `${dir}/authorized_keys`;
  const denyCommand = `${dir}/deny-command.cmd`;
  const hostKey = `${dir}/ssh_host_ed25519_key`;
  const pidFile = `${dir}/sshd.pid`;

  return [
    "# Generated for an isolated, temporary Windows OpenSSH S1 verification.",
    "# Never copy this file over %ProgramData%\\ssh\\sshd_config.",
    `Port ${sshPort}`,
    "ListenAddress 127.0.0.1",
    "AddressFamily inet",
    `PidFile "${pidFile}"`,
    `HostKey "${hostKey}"`,
    `AuthorizedKeysFile "${authorizedKeys}"`,
    "AuthorizedKeysCommand none",
    `AllowUsers ${account}`,
    "AuthenticationMethods publickey",
    "PubkeyAuthentication yes",
    "PasswordAuthentication no",
    "KbdInteractiveAuthentication no",
    "PermitEmptyPasswords no",
    "PermitRootLogin no",
    "StrictModes yes",
    "UseDNS no",
    "LoginGraceTime 15",
    "MaxAuthTries 2",
    "MaxSessions 1",
    "AllowTcpForwarding local",
    "AllowStreamLocalForwarding no",
    "AllowAgentForwarding no",
    "X11Forwarding no",
    "GatewayPorts no",
    `PermitOpen ${MOBILE_LOOPBACK_HOST}:${mobilePort}`,
    "PermitTTY no",
    "PermitTunnel no",
    "PermitUserEnvironment no",
    `Match User ${account}`,
    `    ForceCommand "${denyCommand}"`,
    "",
  ].join("\n");
}

function renderPlan({
  accountName,
  port,
  bundleDir,
  mobileProtocolPort = DEFAULT_TEMPORARY_MOBILE_PROTOCOL_PORT,
  gatewayHttpPort = DEFAULT_GATEWAY_HTTP_PORT,
  writeMode = false,
}) {
  const dir = normalizeBundleDir(bundleDir);
  const httpPort = validateGatewayHttpPort(gatewayHttpPort);
  const mobilePort = validateMobileProtocolPort(mobileProtocolPort, port, httpPort);
  const sshPort = validateTemporarySshPort(port, mobilePort, httpPort);
  const configPath = `${dir}/sshd_config`;
  const authorizedKeysPath = `${dir}/authorized_keys`;
  const hostKeyPath = `${dir}/ssh_host_ed25519_key`;
  const logPath = `${dir}/sshd.log`;
  return {
    mode: writeMode ? "temporary-config-bundle" : "dry-run",
    accountName,
    temporarySshPort: sshPort,
    mobileProtocolTarget: { host: MOBILE_LOOPBACK_HOST, port: mobilePort },
    gatewayHttpPort: httpPort,
    bundleDirectory: dir,
    safety: [
      "Never edit %ProgramData%\\ssh\\sshd_config or the current user's authorized_keys.",
      "Use only a newly created, temporary, non-admin account whose name starts with sovrel-mobile-.",
      "The generator never creates accounts, keys, firewalls or processes; it only prints or writes this bundle.",
      "PermitOpen target is a dedicated mobile-protocol listener, never the HTTP/UI port 8060.",
      "Do not leave the temporary sshd running after S1.",
    ],
    authorizedKeyRestriction:
      `restrict,port-forwarding,permitopen="${MOBILE_LOOPBACK_HOST}:${mobilePort}"`,
    generatedFiles: {
      config: configPath,
      authorizedKeys: authorizedKeysPath,
      denyCommand: `${dir}/deny-command.cmd`,
      temporaryHostKeyToCreate: hostKeyPath,
      temporaryLog: logPath,
    },
    manualSteps: [
      `Create temporary local account ${accountName} with an unrelated random password; do not add it to Administrators.`,
      "Confirm the account is not a member of S-1-5-32-544 before starting the temporary sshd.",
      `Create a temporary host key under ${hostKeyPath} and record its SHA-256 public fingerprint for the paired route.`,
      `Put one dedicated mobile public key in ${authorizedKeysPath}; the public key line must include the generated restriction prefix.`,
      "Start only the temporary sshd explicitly with the generated -f config and -E log; never install or replace the system config.",
      "Run the positive and negative matrix below before treating S1 as verified; failure keeps SSH Direct feature-disabled.",
      `Stop the temporary sshd and delete the temporary account, host key and bundle after the test.`,
    ],
    verificationMatrix: [
      `Allow: static local forward to exactly ${MOBILE_LOOPBACK_HOST}:${mobilePort} succeeds and closes cleanly.`,
      `Deny: local forward to HTTP/UI ports ${DEFAULT_GATEWAY_HTTP_PORT}${httpPort === DEFAULT_GATEWAY_HTTP_PORT ? "" : ` and ${httpPort}`}, another port, another hostname, wildcard or IPv6 target.`,
      "Deny: shell, non-PTY exec, PTY, SFTP and legacy SCP.",
      "Deny: agent forwarding, X11 forwarding and remote forwarding.",
      `Deny: a dynamic forward cannot reach any target other than ${MOBILE_LOOPBACK_HOST}:${mobilePort}.`,
      "Deny: password, keyboard-interactive and account with no authorized key.",
      "Deny: wrong or changed Host Key on the client before any forwarding data.",
      "Deny: shell/exec still fails if a generic SSH client holds the same mobile key.",
      "Cleanup: disconnect and account/key revocation leave no listener or session.",
    ],
    invocationPattern:
      "Run a temporary sshd only with: sshd.exe -D -f <generated sshd_config> -E <generated sshd.log>",
  };
}

export function buildVerificationPlan(options = {}) {
  const accountName = validateTemporaryAccount(
    options.accountName ?? DEFAULT_TEMPORARY_ACCOUNT,
  );
  const gatewayHttpPort = validateGatewayHttpPort(
    options.gatewayHttpPort ?? DEFAULT_GATEWAY_HTTP_PORT,
  );
  const requestedSshPort = options.port ?? DEFAULT_TEMPORARY_SSH_PORT;
  const mobileProtocolPort = validateMobileProtocolPort(
    options.mobileProtocolPort ?? DEFAULT_TEMPORARY_MOBILE_PROTOCOL_PORT,
    requestedSshPort,
    gatewayHttpPort,
  );
  const port = validateTemporarySshPort(
    requestedSshPort,
    mobileProtocolPort,
    gatewayHttpPort,
  );
  const bundleDir =
    options.bundleDir ?? path.join(tmpdir(), "sovrel-mobile-ssh-verify");
  const normalizedDir = normalizeBundleDir(bundleDir);
  return {
    plan: renderPlan({
      accountName,
      port,
      bundleDir: normalizedDir,
      mobileProtocolPort,
      gatewayHttpPort,
    }),
    files: {
      "sshd_config": renderOpenSshConfig({
        accountName,
        port,
        bundleDir: normalizedDir,
        mobileProtocolPort,
        gatewayHttpPort,
      }),
      "authorized_keys": renderAuthorizedKeysTemplate({
        mobileProtocolPort,
        sshPort: port,
        gatewayHttpPort,
      }),
      "deny-command.cmd": renderDenyCommand(),
    },
  };
}

/**
 * Writes only a freshly created bundle below the OS temp directory. It never
 * accepts a caller-controlled destination and never starts sshd.
 */
export function writeTemporaryConfigBundle(options = {}) {
  const accountName = validateTemporaryAccount(
    options.accountName ?? DEFAULT_TEMPORARY_ACCOUNT,
  );
  const gatewayHttpPort = validateGatewayHttpPort(
    options.gatewayHttpPort ?? DEFAULT_GATEWAY_HTTP_PORT,
  );
  const requestedSshPort = options.port ?? DEFAULT_TEMPORARY_SSH_PORT;
  const mobileProtocolPort = validateMobileProtocolPort(
    options.mobileProtocolPort ?? DEFAULT_TEMPORARY_MOBILE_PROTOCOL_PORT,
    requestedSshPort,
    gatewayHttpPort,
  );
  const port = validateTemporarySshPort(
    requestedSshPort,
    mobileProtocolPort,
    gatewayHttpPort,
  );
  const tempRoot = realpathSync(tmpdir());
  const bundleDir = mkdtempSync(path.join(tempRoot, "sovrel-mobile-ssh-verify-"));
  const resolved = realpathSync(bundleDir);
  if (!resolved.startsWith(`${tempRoot}${path.sep}`)) {
    throw new Error("Refusing to write outside the OS temporary directory");
  }
  const built = buildVerificationPlan({
    accountName,
    port,
    bundleDir: resolved,
    mobileProtocolPort,
    gatewayHttpPort,
  });
  for (const [name, content] of Object.entries(built.files)) {
    writeFileSync(path.join(resolved, name), content, {
      encoding: "utf8",
      flag: "wx",
    });
  }
  const plan = {
    ...built.plan,
    mode: "temporary-config-bundle",
  };
  writeFileSync(
    path.join(resolved, "PLAN.md"),
    [
      "# Isolated Windows OpenSSH verification plan",
      "",
      ...plan.safety.map((line) => `- ${line}`),
      "",
      "## Manual steps",
      "",
      ...plan.manualSteps.map((line, index) => `${index + 1}. ${line}`),
      "",
      "## Verification matrix",
      "",
      ...plan.verificationMatrix.map((line) => `- ${line}`),
      "",
    ].join("\n"),
    { encoding: "utf8", flag: "wx" },
  );
  return { plan, bundleDir: resolved };
}

function parseArgs(argv) {
  let accountName = DEFAULT_TEMPORARY_ACCOUNT;
  let port = DEFAULT_TEMPORARY_SSH_PORT;
  let mobileProtocolPort = DEFAULT_TEMPORARY_MOBILE_PROTOCOL_PORT;
  let gatewayHttpPort = DEFAULT_GATEWAY_HTTP_PORT;
  let writeTemp = false;
  let json = false;
  let help = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--account") {
      const next = argv[index + 1];
      if (!next) throw new Error("--account requires a value");
      accountName = next;
      index += 1;
    } else if (arg === "--port") {
      const next = argv[index + 1];
      if (!next || !/^[0-9]+$/.test(next)) throw new Error("--port requires an integer");
      port = Number(next);
      index += 1;
    } else if (arg === "--mobile-protocol-port") {
      const next = argv[index + 1];
      if (!next || !/^[0-9]+$/.test(next)) {
        throw new Error("--mobile-protocol-port requires an integer");
      }
      mobileProtocolPort = Number(next);
      index += 1;
    } else if (arg === "--gateway-http-port") {
      const next = argv[index + 1];
      if (!next || !/^[0-9]+$/.test(next)) {
        throw new Error("--gateway-http-port requires an integer");
      }
      gatewayHttpPort = Number(next);
      index += 1;
    } else if (arg === "--write-temp-config") {
      writeTemp = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  const httpPort = validateGatewayHttpPort(gatewayHttpPort);
  const mobilePort = validateMobileProtocolPort(mobileProtocolPort, port, httpPort);
  return {
    accountName: validateTemporaryAccount(accountName),
    port: validateTemporarySshPort(port, mobilePort, httpPort),
    mobileProtocolPort: mobilePort,
    gatewayHttpPort: httpPort,
    writeTemp,
    json,
    help,
  };
}

function printHuman(result) {
  const { plan, files } = result;
  console.log(`M13 SSH Direct isolated verification (${plan.mode})`);
  console.log(`Temporary account: ${plan.accountName}`);
  console.log(`Temporary sshd port: ${plan.temporarySshPort}`);
  console.log(
    `Mobile protocol target: ${plan.mobileProtocolTarget.host}:${plan.mobileProtocolTarget.port}`,
  );
  console.log(`Gateway HTTP/UI port (must remain denied): ${plan.gatewayHttpPort}`);
  console.log("");
  console.log("Safety:");
  for (const line of plan.safety) console.log(`- ${line}`);
  console.log("");
  console.log("Manual steps:");
  plan.manualSteps.forEach((line, index) => console.log(`${index + 1}. ${line}`));
  console.log("");
  console.log("Verification matrix:");
  for (const line of plan.verificationMatrix) console.log(`- ${line}`);
  if (files) {
    console.log("");
    console.log("Generated sshd_config (preview):");
    console.log("---");
    console.log(files["sshd_config"]);
    console.log("---");
  }
  if (result.bundleDir) {
    console.log("");
    console.log(`Temporary bundle written to: ${result.bundleDir}`);
    console.log("No account, key, process, firewall or system config was created or changed.");
  } else {
    console.log("");
    console.log("Dry-run only: no files were written and no process was started.");
  }
}

function main() {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
      console.log(
        [
          "Usage: node scripts/mobile-ssh-isolated-verifier.mjs [options]",
          "",
          "Options:",
          `  --account <name>   ${DEFAULT_TEMPORARY_ACCOUNT} (must start with sovrel-mobile-)`,
          `  --port <port>      ${DEFAULT_TEMPORARY_SSH_PORT}`,
          `  --mobile-protocol-port <port> ${DEFAULT_TEMPORARY_MOBILE_PROTOCOL_PORT}`,
          `  --gateway-http-port <port>    ${DEFAULT_GATEWAY_HTTP_PORT}`,
          "  --write-temp-config Write a fresh bundle only under the OS temp directory",
          "  --json              Print machine-readable dry-run output",
          "  --help              Show this help",
        ].join("\n"),
      );
      return;
    }
    if (args.writeTemp) {
      const result = writeTemporaryConfigBundle(args);
      if (args.json) console.log(JSON.stringify(result, null, 2));
      else printHuman(result);
      return;
    }
    const built = buildVerificationPlan(args);
    if (args.json) console.log(JSON.stringify(built.plan, null, 2));
    else printHuman(built);
  } catch (error) {
    console.error(`mobile-ssh-isolated-verifier: ${error instanceof Error ? error.message : "failed"}`);
    process.exitCode = 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
