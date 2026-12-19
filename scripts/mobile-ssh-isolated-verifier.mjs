#!/usr/bin/env node

import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const FIXED_GATEWAY_HOST = "127.0.0.1";
export const FIXED_GATEWAY_PORT = 8060;
export const DEFAULT_TEMPORARY_ACCOUNT = "sovrel-mobile-verify";
export const DEFAULT_TEMPORARY_SSH_PORT = 22222;

const ACCOUNT_PATTERN = /^sovrel-mobile-[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])$/;

export function validateTemporaryAccount(value) {
  if (typeof value !== "string" || !ACCOUNT_PATTERN.test(value) || value.length > 48) {
    throw new Error("Temporary account must match sovrel-mobile-<2..40 lowercase chars>");
  }
  return value;
}

export function validateTemporarySshPort(value) {
  if (
    !Number.isSafeInteger(value) ||
    value < 1024 ||
    value > 65535 ||
    value === FIXED_GATEWAY_PORT ||
    value === 22
  ) {
    throw new Error("Temporary sshd port must be an isolated 1024-65535 port other than 22/8060");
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

export function renderAuthorizedKeysTemplate() {
  return [
    "# Paste exactly one dedicated mobile public key below, in a single line.",
    "# Remove this placeholder comment before starting the temporary sshd.",
    '# restrict,port-forwarding,permitopen="127.0.0.1:8060" <MOBILE_PUBLIC_KEY>',
    "",
  ].join("\n");
}

export function renderOpenSshConfig({ accountName, port, bundleDir }) {
  const account = validateTemporaryAccount(accountName);
  const sshPort = validateTemporarySshPort(port);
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
    `PermitOpen ${FIXED_GATEWAY_HOST}:${FIXED_GATEWAY_PORT}`,
    "PermitTTY no",
    "PermitTunnel no",
    "PermitUserEnvironment no",
    `Match User ${account}`,
    `    ForceCommand "${denyCommand}"`,
    "",
  ].join("\n");
}

function renderPlan({ accountName, port, bundleDir, writeMode = false }) {
  const dir = normalizeBundleDir(bundleDir);
  const configPath = `${dir}/sshd_config`;
  const authorizedKeysPath = `${dir}/authorized_keys`;
  const hostKeyPath = `${dir}/ssh_host_ed25519_key`;
  const logPath = `${dir}/sshd.log`;
  return {
    mode: writeMode ? "temporary-config-bundle" : "dry-run",
    accountName,
    temporarySshPort: port,
    fixedGatewayTarget: { host: FIXED_GATEWAY_HOST, port: FIXED_GATEWAY_PORT },
    bundleDirectory: dir,
    safety: [
      "Never edit %ProgramData%\\ssh\\sshd_config or the current user's authorized_keys.",
      "Use only a newly created, temporary, non-admin account whose name starts with sovrel-mobile-.",
      "The generator never creates accounts, keys, firewalls or processes; it only prints or writes this bundle.",
      "Do not leave the temporary sshd running after S1.",
    ],
    authorizedKeyRestriction:
      'restrict,port-forwarding,permitopen="127.0.0.1:8060"',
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
      "Allow: static local forward to exactly 127.0.0.1:8060 succeeds and closes cleanly.",
      "Deny: local forward to another Windows port, another hostname, wildcard or IPv6 target.",
      "Deny: shell, non-PTY exec, PTY, SFTP and legacy SCP.",
      "Deny: agent forwarding, X11 forwarding and remote forwarding.",
      "Deny: a dynamic forward cannot reach any target other than 127.0.0.1:8060.",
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
  const port = validateTemporarySshPort(options.port ?? DEFAULT_TEMPORARY_SSH_PORT);
  const bundleDir =
    options.bundleDir ?? path.join(tmpdir(), "sovrel-mobile-ssh-verify");
  const normalizedDir = normalizeBundleDir(bundleDir);
  return {
    plan: renderPlan({ accountName, port, bundleDir: normalizedDir }),
    files: {
      "sshd_config": renderOpenSshConfig({
        accountName,
        port,
        bundleDir: normalizedDir,
      }),
      "authorized_keys": renderAuthorizedKeysTemplate(),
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
  const port = validateTemporarySshPort(options.port ?? DEFAULT_TEMPORARY_SSH_PORT);
  const tempRoot = realpathSync(tmpdir());
  const bundleDir = mkdtempSync(path.join(tempRoot, "sovrel-mobile-ssh-verify-"));
  const resolved = realpathSync(bundleDir);
  if (!resolved.startsWith(`${tempRoot}${path.sep}`)) {
    throw new Error("Refusing to write outside the OS temporary directory");
  }
  const built = buildVerificationPlan({ accountName, port, bundleDir: resolved });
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
  return {
    accountName: validateTemporaryAccount(accountName),
    port: validateTemporarySshPort(port),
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
  console.log(`Fixed target: ${plan.fixedGatewayTarget.host}:${plan.fixedGatewayTarget.port}`);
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
