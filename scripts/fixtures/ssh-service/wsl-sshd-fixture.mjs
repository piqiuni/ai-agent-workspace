import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

export const WSL_SSHD_PREFIX = "aiaw-wsl-sshd-";
const RUN_ID_RE = /^[a-f0-9]{16}$/;
const DISTRO_RE = /^[A-Za-z0-9._-]{1,64}$/;
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const REMOTE_ROOT_RE = /^\/tmp\/aiaw-wsl-sshd-[a-f0-9]{16}$/;
const PERMIT_OPEN_RE =
  /^(?:\*|[A-Za-z0-9._-]{1,200}|\[[0-9a-fA-F:.]{1,64}\]):(?:\*|[0-9]{1,5})$/;
const SSHD_PATH = "/usr/sbin/sshd";
const DEFAULT_TIMEOUT_MS = 20_000;

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}
function wslBashArgs(script, distro, user) {
  const encoded = Buffer.from(script).toString("base64");
  return [
    "-d", distro,
    ...(user ? ["-u", user] : []),
    "--", "bash", "-c",
    `printf '%s' ${encoded} | base64 -d | bash`,
  ];
}

function commandFailure(error) {
  const stderr = String(error?.stderr ?? "").trim();
  const stdout = String(error?.stdout ?? "").trim();
  return stderr || stdout || error?.message || "unknown command failure";
}

function runWsl(script, { distro, user } = {}) {
  try {
    return execFileSync("wsl.exe", wslBashArgs(script, distro, user), {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      timeout: 30_000,
    }).replaceAll("\u0000", "").trim();
  } catch (error) {
    throw new Error(`WSL command failed: ${commandFailure(error)}`);
  }
}

function validateDistro(distro) {
  const value = String(distro ?? "").trim();
  if (!DISTRO_RE.test(value)) throw new Error("WSL distro must be a short name without shell syntax");
  return value;
}

function validateUser(user, field) {
  const value = String(user ?? "").trim();
  if (!USER_RE.test(value)) throw new Error(`${field} must be a plain lowercase Linux account name`);
  return value;
}

function isPathWithin(root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

async function createLocalRoot(id) {
  const tempBase = await fs.promises.realpath(os.tmpdir());
  const localRoot = path.join(tempBase, `${WSL_SSHD_PREFIX}${id}`);
  if (!isPathWithin(tempBase, localRoot) || path.dirname(localRoot) !== tempBase) {
    throw new Error("local fixture root escaped the system temp directory");
  }
  await fs.promises.mkdir(localRoot, { mode: 0o700 });
  return { tempBase, localRoot };
}

async function removeLocalRoot(tempBase, localRoot, id) {
  if (!fs.existsSync(localRoot)) return false;
  const info = await fs.promises.lstat(localRoot);
  const resolved = path.resolve(localRoot);
  if (info.isSymbolicLink()) throw new Error("local fixture root became a symlink");
  if (path.dirname(resolved) !== path.resolve(tempBase)) {
    throw new Error("local fixture root changed parent before cleanup");
  }
  if (path.basename(resolved) !== `${WSL_SSHD_PREFIX}${id}`) {
    throw new Error("local fixture root no longer matches its run id");
  }
  await fs.promises.rm(resolved, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  return true;
}

function allocateWslPort(distro) {
  const script = `
set -euo pipefail
python3 - <<'PY'
import socket
s = socket.socket()
s.bind(("127.0.0.1", 0))
print(s.getsockname()[1])
s.close()
PY
`;
  const value = Number.parseInt(runWsl(script, { distro }), 10);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error("WSL did not return a valid ephemeral SSH port");
  }
  return value;
}

function readWslUser(distro) {
  const value = runWsl('id -un', { distro }).split(/\r?\n/).at(-1)?.trim();
  return validateUser(value, "WSL SSH user");
}

/**
 * PermitOpen values become sshd_config lines, so they must not carry
 * whitespace or control characters that could inject another directive.
 */
export function normalizePermitOpen(values) {
  if (values === undefined) return [];
  if (!Array.isArray(values)) throw new Error("permitOpen must be an array of host:port strings");
  if (values.length > 8) throw new Error("permitOpen accepts at most 8 entries");
  return values.map((value) => {
    const entry = String(value ?? "").trim();
    if (!PERMIT_OPEN_RE.test(entry)) {
      throw new Error(`permitOpen entry must be host:port without whitespace: ${entry}`);
    }
    const port = entry.slice(entry.lastIndexOf(":") + 1);
    if (port !== "*" && (Number(port) < 1 || Number(port) > 65535)) {
      throw new Error(`permitOpen port is out of range: ${entry}`);
    }
    return entry;
  });
}

export function buildWslSshdConfig(config) {
  const destinations = normalizePermitOpen(config.permitOpen);
  const forwarding = config.allowTcpForwarding
    ? [
        "AllowTcpForwarding yes",
        ...(destinations.length ? destinations : ["127.0.0.1:*"]).map(
          (entry) => `PermitOpen ${entry}`,
        ),
      ]
    : ["AllowTcpForwarding no"];
  return [
    `Port ${config.port}`,
    "ListenAddress 127.0.0.1",
    `HostKey ${config.remoteRoot}/host_ed25519`,
    `PidFile ${config.remoteRoot}/sshd.pid`,
    `AuthorizedKeysFile ${config.remoteRoot}/authorized_keys`,
    "StrictModes no",
    "PasswordAuthentication no",
    "KbdInteractiveAuthentication no",
    "PubkeyAuthentication yes",
    "PermitEmptyPasswords no",
    "PermitRootLogin no",
    "UsePAM no",
    "AuthenticationMethods publickey",
    "AuthorizedKeysCommand none",
    "PermitUserRC no",
    "PermitUserEnvironment no",
    ...forwarding,
    "AllowAgentForwarding no",
    "AllowStreamLocalForwarding no",
    "GatewayPorts no",
    "X11Forwarding no",
    "PermitTunnel no",
    `AllowUsers ${config.sshUser}`,
    "LoginGraceTime 5",
    "MaxAuthTries 3",
    "MaxSessions 4",
    "LogLevel VERBOSE",
  ].join("\n");
}

function processMatches(distro, serviceUser, pidFile, configPath) {
  const script = [
    "set -u",
    `pid_file=${shellQuote(pidFile)}`,
    'test -s "$pid_file" || exit 1',
    'pid=$(cat "$pid_file")',
    'case "$pid" in ""|*[!0-9]*) exit 1 ;; esac',
    'test -r "/proc/$pid/cmdline" || exit 1',
    'args=$(tr "\\0" " " < "/proc/$pid/cmdline")',
    `case "$args" in *${shellQuote(configPath)}*) exit 0 ;; *) exit 1 ;; esac`,
  ].join("; ");
  try {
    runWsl(script, { distro, user: serviceUser });
    return true;
  } catch {
    return false;
  }
}

function hasLoopbackListener(distro, port) {
  try {
    const output = runWsl("ss -H -ltn", { distro });
    return output.split(/\r?\n/).some((line) => line.trim().split(/\s+/)[3] === `127.0.0.1:${port}`);
  } catch {
    return false;
  }
}

async function waitForListener(state, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (hasLoopbackListener(state.distro, state.port)
      && processMatches(state.distro, state.serviceUser, state.sshdPidFile, state.sshdConfigPath)) {
      return;
    }
    await delay(100);
  }
  throw new Error(`temporary sshd did not listen on 127.0.0.1:${state.port} within ${timeoutMs} ms`);
}

function readHostPublicKey(state) {
  const value = runWsl(
    `cat ${shellQuote(`${state.remoteRoot}/host_ed25519.pub`)}`,
    { distro: state.distro, user: state.serviceUser },
  ).split(/\r?\n/).find((line) => line.startsWith("ssh-ed25519 "));
  if (!value) throw new Error("temporary sshd did not create an ed25519 host key");
  return value;
}

function prepareRemoteFixture(state, publicKey, configText) {
  const script = [
    "set -euo pipefail",
    `root=${shellQuote(state.remoteRoot)}`,
    `sshd=${shellQuote(SSHD_PATH)}`,
    `case "$root" in /tmp/${WSL_SSHD_PREFIX}*) ;; *) echo "refusing unsafe remote root" >&2; exit 64 ;; esac`,
    'test ! -e "$root" || { echo "remote fixture root already exists" >&2; exit 65; }',
    'install -d -m 0711 "$root"',
    "install -d -m 0755 /run/sshd",
    `umask 077`,
    `printf '%s\\n' ${shellQuote(publicKey)} > "$root/authorized_keys"`,
    `chown ${shellQuote(state.sshUser)} "$root/authorized_keys"`,
    `printf '%s' ${shellQuote(Buffer.from(configText).toString("base64"))} | base64 -d > "$root/sshd_config"`,
    `chmod 600 "$root/authorized_keys" "$root/sshd_config"`,
    'ssh-keygen -q -t ed25519 -N "" -C aiaw-wsl-sshd-fixture -f "$root/host_ed25519"',
    'chmod 600 "$root/host_ed25519"',
    `"$sshd" -t -f "$root/sshd_config"`,
  ].join("; ");
  runWsl(script, { distro: state.distro, user: state.serviceUser });
}

function launchSshd(state) {
  const script = [
    "set -euo pipefail",
    "umask 077",
    "install -d -m 0755 /run/sshd",
    `exec ${shellQuote(SSHD_PATH)} -D -e -f ${shellQuote(state.sshdConfigPath)} >> ${shellQuote(state.sshdLogPath)} 2>&1`,
  ].join("; ");
  const child = spawn("wsl.exe", wslBashArgs(script, state.distro, state.serviceUser), {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
}

function readRemoteLog(state) {
  try {
    return runWsl(
      `test -f ${shellQuote(state.sshdLogPath)} && tail -n 40 ${shellQuote(state.sshdLogPath)} || true`,
      { distro: state.distro, user: state.serviceUser },
    );
  } catch {
    return "";
  }
}

export function buildWslFixtureSshArgs(state, remoteScript = "true") {
  if (!path.isAbsolute(state.emptySshConfigPath)) throw new Error("empty SSH config path must be absolute");
  if (!path.isAbsolute(state.knownHostsPath)) throw new Error("known_hosts path must be absolute");
  if (!path.isAbsolute(state.privateKeyPath)) throw new Error("private key path must be absolute");
  return [
    "-F", state.emptySshConfigPath,
    "-T",
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=5",
    "-o", "StrictHostKeyChecking=yes",
    "-o", `UserKnownHostsFile=${state.knownHostsPath}`,
    "-o", `GlobalKnownHostsFile=${state.emptySshConfigPath}`,
    "-o", "IdentitiesOnly=yes",
    "-o", "IdentityAgent=none",
    "-o", "PasswordAuthentication=no",
    "-o", "KbdInteractiveAuthentication=no",
    "-o", "PreferredAuthentications=publickey",
    "-p", String(state.port),
    "-i", state.privateKeyPath,
    "--", `${state.sshUser}@127.0.0.1`, "sh", "-c", shellQuote(remoteScript),
  ];
}

function runFixtureSsh(state, script, timeoutMs) {
  const result = spawnSync("ssh.exe", buildWslFixtureSshArgs(state, script), {
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 128 * 1024,
  });
  if (result.error || result.status !== 0) {
    throw new Error([
      `fixture SSH failed (exit ${result.status ?? "unknown"})`,
      result.error ? result.error.message : "",
      String(result.stderr ?? "").trim().slice(-2000),
    ].filter(Boolean).join("\n"));
  }
  return String(result.stdout ?? "").trim();
}

export async function startWslSshdFixture(options = {}) {
  if (process.platform !== "win32") throw new Error("this fixture launches WSL from Windows");
  const id = String(options.runId ?? randomBytes(8).toString("hex")).trim();
  if (!RUN_ID_RE.test(id)) throw new Error("run id must be 16 lowercase hex characters");
  const distro = validateDistro(options.distro ?? process.env.CODEX_SSH_SMOKE_WSL_DISTRO ?? "Ubuntu-24.04");
  const serviceUser = validateUser(options.serviceUser ?? "root", "service user");
  const sshUser = validateUser(options.sshUser ?? readWslUser(distro), "SSH user");
  if (sshUser === "root") throw new Error("SSH user must be non-root");
  const timeoutMs = Number(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 120_000) {
    throw new Error("timeout must be between 1000 and 120000 ms");
  }
  const permitOpen = normalizePermitOpen(options.permitOpen);

  const { tempBase, localRoot } = await createLocalRoot(id);
  const remoteRoot = `/tmp/${WSL_SSHD_PREFIX}${id}`;
  const statePath = path.join(localRoot, "state.json");
  const emptySshConfigPath = path.join(localRoot, "empty_ssh_config");
  const privateKeyPath = path.join(localRoot, "id_ed25519");
  const publicKeyPath = `${privateKeyPath}.pub`;
  const knownHostsPath = path.join(localRoot, "known_hosts");
  const state = {
    version: 1,
    id,
    distro,
    serviceUser,
    sshUser,
    host: "127.0.0.1",
    port: null,
    localRoot,
    remoteRoot,
    statePath,
    emptySshConfigPath,
    privateKeyPath,
    publicKeyPath,
    knownHostsPath,
    sshdConfigPath: `${remoteRoot}/sshd_config`,
    sshdLogPath: `${remoteRoot}/sshd.log`,
    sshdPidFile: `${remoteRoot}/sshd.pid`,
    allowTcpForwarding: options.allowTcpForwarding === true,
    permitOpen,
    startedAt: new Date().toISOString(),
  };

  try {
    state.port = allocateWslPort(distro);
    await fs.promises.writeFile(emptySshConfigPath, "", { mode: 0o600 });
    execFileSync("ssh-keygen.exe", [
      "-q", "-t", "ed25519", "-N", "",
      "-C", `${WSL_SSHD_PREFIX}${id}`,
      "-f", privateKeyPath,
    ], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const publicKey = (await fs.promises.readFile(publicKeyPath, "utf8")).trim();
    assert.match(publicKey, /^ssh-ed25519 /);

    prepareRemoteFixture(state, publicKey, buildWslSshdConfig(state));
    launchSshd(state);
    await waitForListener(state, timeoutMs);

    const hostPublicKey = readHostPublicKey(state);
    await fs.promises.writeFile(knownHostsPath, `[127.0.0.1]:${state.port} ${hostPublicKey}\n`, { mode: 0o600 });

    const marker = runFixtureSsh(state, "printf '%s' aiaw-wsl-sshd-fixture-ok", 10_000);
    assert.equal(marker, "aiaw-wsl-sshd-fixture-ok");

    await fs.promises.writeFile(statePath, JSON.stringify(state, null, 2), { mode: 0o600 });
    return state;
  } catch (error) {
    if (state.port === null) {
      await removeLocalRoot(tempBase, localRoot, id);
      throw error;
    }
    const log = readRemoteLog(state);
    try {
      await stopWslSshdFixture(state);
    } catch (cleanupError) {
      throw new Error(`${error.message}\nRemote log:\n${log}\nCleanup failed: ${cleanupError.message}`);
    }
    await removeLocalRoot(tempBase, localRoot, id);
    throw new Error(`${error.message}${log ? `\nRemote log:\n${log}` : ""}`);
  }
}

async function loadState(stateOrPath) {
  if (typeof stateOrPath === "object" && stateOrPath !== null) return stateOrPath;
  const statePath = path.resolve(String(stateOrPath));
  const state = JSON.parse(await fs.promises.readFile(statePath, "utf8"));
  return state;
}

function validateState(state) {
  if (!RUN_ID_RE.test(String(state?.id ?? ""))) throw new Error("fixture state has an invalid run id");
  if (!REMOTE_ROOT_RE.test(String(state.remoteRoot ?? ""))) throw new Error("fixture state has an unsafe remote root");
  if (String(state.remoteRoot) !== `/tmp/${WSL_SSHD_PREFIX}${state.id}`) {
    throw new Error("fixture state remote root does not match its run id");
  }
  if (!path.isAbsolute(String(state.localRoot ?? ""))) throw new Error("fixture state has an unsafe local root");
  if (path.basename(String(state.localRoot)) !== `${WSL_SSHD_PREFIX}${state.id}`) {
    throw new Error("fixture state local root does not match its run id");
  }
  validateDistro(state.distro);
  validateUser(state.serviceUser, "service user");
}

export async function stopWslSshdFixture(stateOrPath, options = {}) {
  const state = await loadState(stateOrPath);
  validateState(state);
  const script = [
    "set -u",
    `root=${shellQuote(state.remoteRoot)}`,
    `pid_file=${shellQuote(state.sshdPidFile)}`,
    `config=${shellQuote(state.sshdConfigPath)}`,
    `port=${shellQuote(state.port)}`,
    `case "$root" in /tmp/${WSL_SSHD_PREFIX}*) ;; *) echo "refusing unsafe remote root" >&2; exit 64 ;; esac`,
    'stopped=0',
    'if test -s "$pid_file"; then',
    '  pid=$(cat "$pid_file")',
    '  case "$pid" in ""|*[!0-9]*) echo "invalid sshd pid" >&2; exit 65 ;; esac',
    '  if test -r "/proc/$pid/cmdline"; then',
    '    args=$(tr "\\0" " " < "/proc/$pid/cmdline")',
    `    case "$args" in *${shellQuote(state.sshdConfigPath)}*)`,
    '      kill -TERM "$pid" 2>/dev/null || true',
    '      for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$pid" 2>/dev/null || break; sleep 0.2; done',
    '      if kill -0 "$pid" 2>/dev/null; then',
    '        args=$(tr "\\0" " " < "/proc/$pid/cmdline" 2>/dev/null || true)',
    `        case "$args" in *${shellQuote(state.sshdConfigPath)}*) kill -KILL "$pid" 2>/dev/null || true ;; esac`,
    '      fi',
    '      stopped=1',
    '    ;;',
    '    *) echo "refusing to stop a process without this fixture config" >&2; exit 66 ;;',
    '    esac',
    '  fi',
    'fi',
    'if ss -H -ltn 2>/dev/null | awk \'{print $4}\' | grep -Fxq "127.0.0.1:$port"; then',
    '  echo "fixture listener is still active; refusing to remove its root" >&2',
    '  exit 67',
    'fi',
    `case "$root" in /tmp/${WSL_SSHD_PREFIX}*) rm -rf -- "$root" ;; esac`,
    'printf \'{"stopped":%s}\' "$stopped"',
  ].join("\n");

  const output = runWsl(script, { distro: state.distro, user: state.serviceUser });
  const remoteResult = JSON.parse(output.split(/\r?\n/).at(-1));

  let localRemoved = false;
  if (options.removeLocalRoot !== false) {
    const tempBase = await fs.promises.realpath(os.tmpdir());
    localRemoved = await removeLocalRoot(tempBase, state.localRoot, state.id);
  }
  return {
    ok: true,
    runId: state.id,
    remoteStopped: remoteResult.stopped === 1,
    remoteRootRemoved: true,
    localRootRemoved: localRemoved,
  };
}

export async function selftestWslSshdFixture(options = {}) {
  const fixture = await startWslSshdFixture(options);
  let probe;
  try {
    const empty = await fs.promises.readFile(fixture.emptySshConfigPath, "utf8");
    assert.equal(empty, "");
    const knownHosts = await fs.promises.readFile(fixture.knownHostsPath, "utf8");
    assert.match(knownHosts, new RegExp(`^\\[127\\.0\\.0\\.1\\]:${fixture.port} ssh-ed25519 `));
    probe = runFixtureSsh(fixture, "printf '%s' fixture-selftest-ok", 10_000);
    assert.equal(probe, "fixture-selftest-ok");
  } finally {
    const stopped = await stopWslSshdFixture(fixture);
    assert.equal(stopped.localRootRemoved, true);
    assert.equal(fs.existsSync(fixture.localRoot), false);
  }
  return {
    status: "passed",
    distro: fixture.distro,
    sshUser: fixture.sshUser,
    port: fixture.port,
    emptySshConfig: true,
    publicKeyOnly: true,
    probe,
    cleanup: true,
  };
}

function usage() {
  return [
    "Usage:",
    "  node scripts/fixtures/ssh-service/wsl-sshd-fixture.mjs start [options]",
    "  node scripts/fixtures/ssh-service/wsl-sshd-fixture.mjs stop --state <state.json>",
    "  node scripts/fixtures/ssh-service/wsl-sshd-fixture.mjs --selftest [options]",
    "",
    "Options:",
    "  --distro <name>             WSL distro, default Ubuntu-24.04",
    "  --ssh-user <name>           non-root WSL account, default current account",
    "  --service-user <name>       sshd launch account, default root",
    "  --run-id <16 hex>           local and remote fixture id",
    "  --allow-tcp-forwarding      permit SSH tunnels for service fixtures",
    "  --timeout-ms <number>       listener readiness timeout, default 20000",
    "",
    "PowerShell:",
    "  $f = node .\\scripts\\fixtures\\ssh-service\\wsl-sshd-fixture.mjs start | ConvertFrom-Json",
    "  node .\\scripts\\fixtures\\ssh-service\\wsl-sshd-fixture.mjs stop --state $f.statePath",
  ].join("\n");
}

function parseCli(argv) {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    return { command: "help", options: {} };
  }
  const command = argv[0] === "--selftest" ? "selftest" : argv[0];
  if (!["start", "stop", "selftest"].includes(command)) throw new Error(`unknown command: ${argv[0]}`);
  const options = {};
  for (let index = argv[0] === "--selftest" ? 0 : 1; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error(`${arg} requires a value`);
      index += 1;
      return value;
    };
    if (arg === "--distro") options.distro = next();
    else if (arg === "--ssh-user") options.sshUser = next();
    else if (arg === "--service-user") options.serviceUser = next();
    else if (arg === "--run-id") options.runId = next();
    else if (arg === "--timeout-ms") options.timeoutMs = Number(next());
    else if (arg === "--state") options.state = next();
    else if (arg === "--allow-tcp-forwarding") options.allowTcpForwarding = true;
    else if (arg !== "--selftest") throw new Error(`unknown option: ${arg}`);
  }
  return { command, options };
}

async function main(argv) {
  const { command, options } = parseCli(argv);
  if (command === "help") {
    console.log(usage());
    return;
  }
  if (command === "start") {
    console.log(JSON.stringify(await startWslSshdFixture(options), null, 2));
    return;
  }
  if (command === "stop") {
    if (!options.state) throw new Error("stop requires --state <state.json>");
    console.log(JSON.stringify(await stopWslSshdFixture(options.state), null, 2));
    return;
  }
  if (command === "selftest") {
    console.log(JSON.stringify(await selftestWslSshdFixture(options), null, 2));
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(`wsl-sshd-fixture: ${error.message}`);
    process.exitCode = 1;
  }
}
