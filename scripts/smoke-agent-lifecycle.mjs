#!/usr/bin/env node
/**
 * Agent transport lifecycle smoke.
 *
 * Default (`--target local`) starts a private Hub, a loopback fake app-server,
 * and the real Agent connector. It verifies read-only RPC, approval
 * invalidation across disconnect/reconnect, bounded pending settlement, and
 * graceful connector cleanup.
 *
 * `--target wsl` runs the same fake app-server inside the existing isolated WSL
 * sshd fixture. `--profile <alias>` is the only path that can reach a real
 * Tier-2 machine; it requires an explicitly reviewed isolated profile, an
 * absolute test key/known_hosts inside that profile root, and
 * CODEX_SSH_TIER2_ALLOW_NETWORK=1.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  buildWslFixtureSshArgs,
  startWslSshdFixture,
  stopWslSshdFixture,
} from "./fixtures/ssh-service/wsl-sshd-fixture.mjs";
import {
  configFromEnv,
  loadTier2Profile,
  shellQuote,
  validateTier2Artifacts,
  validateTier2Config,
  validateTier2Env,
} from "./tier2-ssh-config.mjs";
import { createSshRunner } from "./fixtures/ssh-service/remote-harness.mjs";

const repo = path.resolve(import.meta.dirname, "..");
const argv = process.argv.slice(2);
const options = { target: "local", profile: null, help: false };

for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index];
  if (arg === "--help" || arg === "-h") options.help = true;
  else if (arg === "--target") {
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error("--target requires local or wsl");
    options.target = value;
    index += 1;
  } else if (arg.startsWith("--target=")) {
    options.target = arg.slice("--target=".length);
  } else if (arg === "--profile") {
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error("--profile requires an alias");
    if (options.profile) throw new Error("--profile may only be given once");
    options.profile = value;
    index += 1;
  } else if (arg.startsWith("--profile=")) {
    const value = arg.slice("--profile=".length);
    if (!value) throw new Error("--profile requires an alias");
    if (options.profile) throw new Error("--profile may only be given once");
    options.profile = value;
  } else {
    throw new Error(`unknown argument: ${arg}`);
  }
}

if (options.help) {
  console.log(
    [
      "Usage: node scripts/smoke-agent-lifecycle.mjs [options]",
      "",
      "  --target local        private Hub + local fake app-server + Agent connector",
      "  --target wsl          private Hub + WSL sshd fixture + SSH Agent connector",
      "  --profile <alias>     reviewed Tier-2 profile; requires",
      "                        CODEX_SSH_TIER2_ALLOW_NETWORK=1 and CODEX_SSH_TIER2_RUN_ID",
      "",
      "The profile path never reads the default user SSH config or CODEX_HOME.",
    ].join("\n"),
  );
  process.exit(0);
}

if (options.target !== "local" && options.target !== "wsl") {
  throw new Error(`unknown target: ${options.target}`);
}
if (options.profile && options.target !== "local") {
  throw new Error("--profile is its own target; do not combine it with --target");
}
if (!options.profile && process.env.CODEX_SSH_TIER2_PROFILE) {
  options.profile = process.env.CODEX_SSH_TIER2_PROFILE;
}
if (options.profile && process.env.CODEX_SSH_TIER2_ALLOW_NETWORK !== "1") {
  console.error(
    "Refusing network access: set CODEX_SSH_TIER2_ALLOW_NETWORK=1 and pass --profile explicitly",
  );
  process.exit(1);
}

const runId = randomBytes(8).toString("hex");
const tempBase = await realpath(os.tmpdir());
const temp = await mkdtemp(path.join(tempBase, `aiaw-agent-lifecycle-${runId}-`));
const children = [];
const alias = `aiaw-agent-${runId}`;
const label = `Agent lifecycle ${runId}`;
let cookie = "";
let hub = null;
let connector = null;
let localFake = null;
let wslFixture = null;
let profileConfig = null;
let profileRunner = null;
let remote = null;
let verified = false;

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function localPortFree(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return false;
  const server = createServer();
  try {
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
    await new Promise((resolve) => server.close(resolve));
    return true;
  } catch {
    try {
      server.close();
    } catch {}
    return false;
  }
}

function start(entry, args, env, stdio = ["ignore", "inherit", "inherit"]) {
  const child = spawn(entry, args, {
    cwd: repo,
    env: { ...process.env, ...env },
    stdio,
    windowsHide: true,
  });
  children.push(child);
  return child;
}

async function waitFor(read, description, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await delay(100);
  }
  assert.fail(`timed out waiting for ${description}`);
}

async function waitForHttp(url, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await fetch(url, { signal: AbortSignal.timeout(1_500) }).catch(() => null);
    if (response?.ok) return;
    await delay(100);
  }
  throw new Error(`HTTP fixture did not start: ${url}`);
}

async function call(url, init = {}) {
  const response = await fetch(url, {
    method: init.method ?? "GET",
    headers: {
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(init.timeoutMs ?? 60_000),
  });
  const setCookie = response.headers.getSetCookie?.() ?? [];
  if (setCookie.length > 0) cookie = setCookie[0].split(";")[0];
  const body = await response.json().catch(() => null);
  return { status: response.status, body };
}

function processIds(pid) {
  if (process.platform === "win32") {
    const script =
      `$items = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}"); ` +
      `$items | ForEach-Object { [int]$_.ProcessId }`;
    const result = spawnSync("pwsh", ["-NoProfile", "-Command", script], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 10_000,
    });
    return String(result.stdout ?? "")
      .split(/\r?\n/)
      .map((line) => Number(line.trim()))
      .filter((value) => Number.isInteger(value) && value > 0);
  }
  const result = spawnSync("ps", ["-o", "pid=", "--ppid", String(pid)], {
    encoding: "utf8",
  });
  return String(result.stdout ?? "")
    .split(/\r?\n/)
    .map((line) => Number(line.trim()))
    .filter((value) => Number.isInteger(value) && value > 0);
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForExit(child, timeoutMs = 15_000) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  await Promise.race([exited, delay(timeoutMs)]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill();
    await Promise.race([exited, delay(5_000)]);
  }
}

async function gracefulStopConnector(child) {
  assert.ok(child.stdin, "connector must expose stdin for the lifecycle smoke");
  child.stdin.write("shutdown\n");
  await waitForExit(child, 20_000);
  assert.notEqual(child.exitCode, null);
}

function sshInvoke(target, script, timeoutMs = 20_000) {
  if (target.kind === "wsl") {
    const args = buildWslFixtureSshArgs(target.state, script);
    const result = spawnSync(
      process.platform === "win32" ? "ssh.exe" : "ssh",
      args,
      {
        encoding: "utf8",
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 256 * 1024,
      },
    );
    if (result.error || result.status !== 0) {
      throw new Error(
        `fixture SSH failed (exit ${result.status ?? "unknown"}): ` +
          `${result.error?.message ?? ""} ${String(result.stderr ?? "").slice(-1000)}`,
      );
    }
    return String(result.stdout ?? "").trim();
  }
  const result = target.runner.run(["sh", "-c", script], { timeoutMs });
  if (result.error || result.status !== 0) {
    throw new Error(
      `fixture SSH failed (exit ${result.status ?? "unknown"}): ` +
        `${result.error?.message ?? ""} ${String(result.stderr ?? "").slice(-1000)}`,
    );
  }
  return String(result.stdout ?? "").trim();
}

function remoteGet(target, route) {
  const script =
    `python3 -c 'import urllib.request; print(urllib.request.urlopen(` +
    `"http://127.0.0.1:${target.port}${route}", timeout=3).read().decode())'`;
  return sshInvoke(target, script);
}

function remotePost(target, route, body = {}) {
  const encoded = Buffer.from(JSON.stringify(body), "utf8").toString("base64");
  const script =
    `python3 -c 'import base64,urllib.request; data=base64.b64decode("${encoded}"); ` +
    `request=urllib.request.Request("http://127.0.0.1:${target.port}${route}", data=data, ` +
    `headers={"Content-Type":"application/json"}); ` +
    `print(urllib.request.urlopen(request, timeout=3).read().decode())'`;
  return JSON.parse(sshInvoke(target, script));
}

function remoteReady(target) {
  try {
    remoteGet(target, "/readyz");
    return true;
  } catch {
    return false;
  }
}

async function waitForRemoteReady(target, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (remoteReady(target)) return;
    await delay(150);
  }
  throw new Error(`remote fake app-server did not become ready on port ${target.port}`);
}

function fixtureHash() {
  return "0".repeat(64);
}

function fakeCommand(target) {
  return [
    "python3",
    target.fakePath,
    "app-server",
    "--listen",
    `ws://127.0.0.1:${target.port}`,
    "--ws-auth",
    "capability-token",
    "--ws-token-sha256",
    fixtureHash(),
    "--run-root",
    target.runRoot,
    "--allow-anonymous",
    "--exit-after",
    "300",
  ].map(shellQuote).join(" ");
}

function wslScript(distro, user, script) {
  const result = spawnSync(
    "wsl.exe",
    [
      "-d",
      distro,
      ...(user ? ["-u", user] : []),
      "--",
      "bash",
      "-s",
    ],
    {
      encoding: "utf8",
      input: script,
      timeout: 60_000,
      windowsHide: true,
      maxBuffer: 512 * 1024,
    },
  );
  if (result.error || result.status !== 0) {
    throw new Error(
      `WSL command failed (exit ${result.status ?? "unknown"}, signal ${
        result.signal ?? "none"
      }): ${result.error?.message ?? ""} ${String(result.stderr ?? "").slice(-1000)}`,
    );
  }
  return String(result.stdout ?? "").trim();
}

function allocateRemotePort(target) {
  if (target.kind === "wsl") {
    const value = wslScript(
      target.state.distro,
      target.state.sshUser,
      `python3 - <<'PY'\nimport socket\ns=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()\nPY`,
    );
    return Number(value.split(/\r?\n/).at(-1));
  }
  const result = target.runner.run(
    [
      "sh",
      "-c",
      `python3 - <<'PY'
import socket
s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()
PY`,
    ],
    { timeoutMs: 15_000 },
  );
  if (result.status !== 0) throw new Error(`remote port allocation failed: ${result.stderr}`);
  return Number(result.stdout.trim().split(/\r?\n/).at(-1));
}

async function chooseRemotePort(target) {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const port = allocateRemotePort(target);
    if (port < 60_000 && await localPortFree(port + 1000)) return port;
  }
  throw new Error("could not allocate a remote port with a free local forward");
}

async function installRemoteFixture(target, source) {
  const encoded = Buffer.from(source).toString("base64");
  if (target.kind === "wsl") {
    const script = [
      "set -euo pipefail",
      `root=${shellQuote(target.state.remoteRoot)}`,
      `test ! -e "$root/bin" || { echo "fixture already installed" >&2; exit 3; }`,
      'install -d -m 0755 "$root/bin" "$root/run" "$root/log"',
      `printf '%s' ${shellQuote(encoded)} | base64 -d > "$root/bin/fake_codex_app_server.py"`,
      'chmod 0644 "$root/bin/fake_codex_app_server.py"',
      `chown -R ${shellQuote(target.state.sshUser)} "$root/bin" "$root/run" "$root/log"`,
    ].join("\n");
    wslScript(target.state.distro, target.state.serviceUser, script);
    return;
  }
  const script = [
    "set -eu",
    `root=${shellQuote(target.remoteRoot)}`,
    'test ! -e "$root/bin" || { echo "fixture already installed" >&2; exit 3; }',
    'install -d -m 0700 "$root/bin" "$root/run" "$root/log"',
    `printf '%s' ${shellQuote(encoded)} | base64 -d > "$root/bin/fake_codex_app_server.py"`,
    'chmod 0600 "$root/bin/fake_codex_app_server.py"',
  ].join("\n");
  const result = target.runner.run(["sh", "-c", script], { timeoutMs: 30_000 });
  if (result.status !== 0) throw new Error(`installing remote fixture failed: ${result.stderr}`);
}

function startRemoteFixture(target) {
  const command =
    `nohup ${fakeCommand(target)} >${shellQuote(target.logPath)} ` +
    `2>&1 </dev/null & echo started`;
  sshInvoke(target, command, 30_000);
}

function readRemoteAppServer(target) {
  const text = sshInvoke(target, `cat ${shellQuote(`${target.runRoot}/app-server.json`)}`);
  return JSON.parse(text);
}

function stopRemoteFixture(target) {
  let state = null;
  try {
    state = readRemoteAppServer(target);
  } catch {
    return;
  }
  if (!Number.isInteger(state?.pid) || state.pid < 1) return;
  const script = [
    "set -eu",
    `pid=${state.pid}`,
    `fake=${shellQuote(target.fakePath)}`,
    'test -r "/proc/$pid/cmdline" || exit 0',
    'args=$(tr "\\0" " " < "/proc/$pid/cmdline")',
    `case "$args" in *"$fake"*) ;; *) echo "refusing to stop an unexpected pid" >&2; exit 4 ;; esac`,
    'kill -TERM "$pid" 2>/dev/null || true',
    'for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$pid" 2>/dev/null || exit 0; sleep 0.2; done',
    'kill -KILL "$pid" 2>/dev/null || true',
  ].join("\n");
  try {
    sshInvoke(target, script);
  } catch {
    /* the connector may already have closed the app-server */
  }
}

function removeProfileRemoteRoot(target) {
  assert.match(target.remoteRoot, /\/ai-agent-workspace-tier2-[a-f0-9]{8,32}$/);
  const script = [
    "set -eu",
    `root=${shellQuote(target.remoteRoot)}`,
    'test -e "$root" || exit 0',
    'test -d "$root" || { echo "refusing to remove a non-directory" >&2; exit 2; }',
    'test ! -L "$root" || { echo "refusing to remove a symlink" >&2; exit 2; }',
    'rm -rf -- "$root"',
  ].join("\n");
  const result = target.runner.run(["sh", "-c", script], { timeoutMs: 30_000 });
  if (result.status !== 0) throw new Error(`removing remote fixture root failed: ${result.stderr}`);
}

async function startLocalFixture() {
  const port = await freePort();
  const runRoot = path.join(temp, "fake-app-server");
  await mkdir(runRoot, { recursive: true, mode: 0o700 });
  const fixturePath = path.join(repo, "scripts", "fixtures", "ssh-service", "fake_codex_app_server.py");
  const child = spawn(
    process.env.PYTHON || (process.platform === "win32" ? "python" : "python3"),
    [
      fixturePath,
      "app-server",
      "--listen",
      `ws://127.0.0.1:${port}`,
      "--ws-auth",
      "capability-token",
      "--ws-token-sha256",
      fixtureHash(),
      "--run-root",
      runRoot,
      "--allow-anonymous",
      "--exit-after",
      "300",
      "--shutdown-on-stdin",
    ],
    {
      cwd: repo,
      env: { ...process.env, HOME: runRoot, TMPDIR: runRoot },
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
    },
  );
  children.push(child);
  await waitForHttp(`http://127.0.0.1:${port}/readyz`);
  return { port, child, get: (route) => localGet(port, route), post: (route, body) => localPost(port, route, body) };
}

function localGet(port, route) {
  const response = spawnSync(
    process.execPath,
    [
      "-e",
      `fetch("http://127.0.0.1:${port}${route}").then(async r => { process.stdout.write(await r.text()); })`,
    ],
    { encoding: "utf8", timeout: 10_000 },
  );
  if (response.status !== 0) throw new Error(`local fixture GET failed: ${response.stderr}`);
  return response.stdout;
}

function localPost(port, route, body = {}) {
  const response = spawnSync(
    process.execPath,
    [
      "-e",
      `fetch("http://127.0.0.1:${port}${route}", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(${JSON.stringify(body)}) }).then(async r => { process.stdout.write(await r.text()); })`,
    ],
    { encoding: "utf8", timeout: 10_000 },
  );
  if (response.status !== 0) throw new Error(`local fixture POST failed: ${response.stderr}`);
  return JSON.parse(response.stdout);
}

async function startWslTarget() {
  wslFixture = await startWslSshdFixture({
    allowTcpForwarding: true,
    permitOpen: ["127.0.0.1:*"],
  });
  const port = await chooseRemotePort({ kind: "wsl", state: wslFixture });
  const source = await readFile(
    path.join(repo, "scripts", "fixtures", "ssh-service", "fake_codex_app_server.py"),
    "utf8",
  );
  const target = {
    kind: "wsl",
    state: wslFixture,
    port,
    sshPort: wslFixture.port,
    remoteRoot: wslFixture.remoteRoot,
    runRoot: `${wslFixture.remoteRoot}/run`,
    logPath: `${wslFixture.remoteRoot}/log/fake.log`,
    fakePath: `${wslFixture.remoteRoot}/bin/fake_codex_app_server.py`,
  };
  await installRemoteFixture(target, source);
  startRemoteFixture(target);
  try {
    await waitForRemoteReady(target);
  } catch (error) {
    const diagnostics = sshInvoke(
      target,
      `ls -la ${shellQuote(`${target.remoteRoot}/bin`)} ${shellQuote(target.runRoot)} 2>&1; ` +
        `cat ${shellQuote(target.logPath)} 2>&1; ` +
        `ps -eo pid,args | grep -F ${shellQuote(target.fakePath)} || true`,
    );
    throw new Error(`${error.message}\n${diagnostics}`);
  }
  target.get = (route) => remoteGet(target, route);
  target.post = (route, body) => remotePost(target, route, body);
  return target;
}

async function startProfileTarget() {
  if (process.env.CODEX_SSH_TIER2_ALLOW_NETWORK !== "1") {
    throw new Error(
      "Refusing network access: set CODEX_SSH_TIER2_ALLOW_NETWORK=1 and pass --profile explicitly",
    );
  }
  if (!options.profile) throw new Error("--profile requires an isolated Tier-2 profile");
  const profile = await loadTier2Profile(options.profile);
  profileConfig = configFromEnv(process.env, profile);
  const issues = [
    ...validateTier2Env(process.env),
    ...profile.issues,
    ...validateTier2Config(profileConfig),
  ];
  if (issues.length > 0) {
    throw new Error(
      `Tier-2 profile is not isolated:\n${issues
        .map((issue) => `- ${issue.field} [${issue.code}]: ${issue.message}`)
        .join("\n")}`,
    );
  }
  const artifacts = await validateTier2Artifacts(profileConfig);
  if (artifacts.issues.length > 0) {
    throw new Error(
      `Tier-2 artifacts are incomplete:\n${artifacts.issues
        .map((issue) => `- ${issue.field} [${issue.code}]: ${issue.message}`)
        .join("\n")}`,
    );
  }
  profileRunner = createSshRunner({
    host: profileConfig.host,
    port: profileConfig.port,
    user: profileConfig.user,
    keyPath: profileConfig.sshKeyPath,
    knownHostsPath: profileConfig.knownHostsPath,
  });
  const port = await chooseRemotePort({ kind: "ssh", runner: profileRunner });
  const target = {
    kind: "ssh",
    runner: profileRunner,
    port,
    sshPort: profileConfig.port ?? 22,
    remoteRoot: profileConfig.remoteRoot,
    runRoot: `${profileConfig.remoteRoot}/run`,
    logPath: `${profileConfig.remoteRoot}/log/fake.log`,
    fakePath: `${profileConfig.remoteRoot}/bin/fake_codex_app_server.py`,
  };
  const source = await readFile(
    path.join(repo, "scripts", "fixtures", "ssh-service", "fake_codex_app_server.py"),
    "utf8",
  );
  await installRemoteFixture(target, source);
  startRemoteFixture(target);
  await waitForRemoteReady(target);
  target.get = (route) => remoteGet(target, route);
  target.post = (route, body) => remotePost(target, route, body);
  return target;
}

function writeSshConfig(target, name, knownHostsPath) {
  const file = path.join(temp, "ssh", "config");
  const emptyKnownHosts = path.join(temp, "ssh", "empty_known_hosts");
  const keyPath =
    target.kind === "wsl" ? target.state.privateKeyPath : profileConfig?.sshKeyPath;
  const host = target.kind === "wsl" ? "127.0.0.1" : profileConfig?.host;
  const sshPort =
    target.kind === "wsl" ? target.state.port : profileConfig?.port ?? 22;
  assert.ok(keyPath && knownHostsPath && host);
  const lines = [
    `Host ${name}`,
    `  HostName ${host}`,
    `  User ${target.kind === "wsl" ? target.state.sshUser : profileConfig.user}`,
    `  Port ${sshPort}`,
    `  IdentityFile ${keyPath}`,
    "  IdentitiesOnly yes",
    "  IdentityAgent none",
    "  BatchMode yes",
    "  StrictHostKeyChecking yes",
    `  UserKnownHostsFile ${knownHostsPath}`,
    `  GlobalKnownHostsFile ${emptyKnownHosts}`,
    "",
  ];
  return { file, emptyKnownHosts, lines };
}

async function prepareSshConfig(target) {
  await mkdir(path.join(temp, "ssh"), { recursive: true, mode: 0o700 });
  let knownHostsPath;
  if (target.kind === "wsl") {
    const publicKey = (await readFile(target.state.publicKeyPath, "utf8")).trim();
    await appendFile(
      target.state.knownHostsPath,
      `${alias} ${publicKey}\n[${alias}]:${target.state.port} ${publicKey}\n`,
      { mode: 0o600 },
    );
    knownHostsPath = target.state.knownHostsPath;
  } else {
    const source = await readFile(profileConfig.knownHostsPath, "utf8");
    const port = profileConfig.port ?? 22;
    const names = new Set([profileConfig.host, `[${profileConfig.host}]:${port}`]);
    const entries = source
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .filter((line) => {
        const [name] = line.split(/\s+/);
        return names.has(name);
      })
      .map((line) => line.slice(line.indexOf(" ") + 1).trim())
      .filter((line) => /^ssh-|^ecdsa-|^sk-/.test(line));
    if (entries.length === 0) {
      throw new Error("profile known_hosts has no plaintext key for the test host");
    }
    knownHostsPath = path.join(temp, "ssh", "known_hosts");
    await writeFile(
      knownHostsPath,
      entries
        .flatMap((entry) => [
          `${alias} ${entry}`,
          `[${alias}]:${target.sshPort} ${entry}`,
        ])
        .join("\n") + "\n",
      { mode: 0o600 },
    );
  }
  const config = writeSshConfig(target, alias, knownHostsPath);
  await writeFile(config.file, config.lines.join("\n"), { mode: 0o600 });
  await writeFile(config.emptyKnownHosts, "", { mode: 0o600 });
  return config.file;
}

async function startHub() {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  hub = start(
    process.execPath,
    ["server/dist/index.js"],
    {
      HOST: "127.0.0.1",
      PORT: String(port),
      CODEX_HUB_DATA: path.join(temp, "hub"),
      CODEX_HUB_SECRET: randomBytes(32).toString("hex"),
      CODEX_HUB_ALLOW_INITIAL_SETUP: "1",
    },
    ["pipe", "ignore", "pipe"],
  );
  await waitForHttp(`${url}/api/health`);
  const username = `agent-lifecycle-${runId}`;
  const password = randomBytes(24).toString("hex");
  const setup = await call(`${url}/api/auth/setup`, {
    method: "POST",
    body: { username, password },
  });
  assert.equal(setup.status, 200);
  const login = await call(`${url}/api/auth/login`, {
    method: "POST",
    body: { username, password },
  });
  assert.equal(login.status, 200);
  const registered = await call(`${url}/api/agents`, {
    method: "POST",
    body: { name: "Agent lifecycle smoke" },
  });
  assert.equal(registered.status, 200);
  return { url, token: registered.body.token };
}

function connectorEnv(agentDir, sshConfig) {
  return {
    CODEX_HUB_AGENT_DIR: agentDir,
    CODEX_HUB_AGENT_STDIN_CONTROL: "shutdown",
    CODEX_HOME: path.join(agentDir, "codex-home"),
    ...(sshConfig ? { CODEX_HUB_AGENT_SSH_CONFIG: sshConfig } : {}),
  };
}

async function startConnector({ url, token, agentDir, basePort, sshConfig }) {
  await mkdir(agentDir, { recursive: true, mode: 0o700 });
  const wireAlias = sshConfig ? alias : "local";
  await writeFile(
    path.join(agentDir, "config.json"),
    JSON.stringify({
      hubUrl: url,
      token,
      hosts: [wireAlias],
      labels: { [wireAlias]: label },
      basePort,
      agyHosts: [],
    }),
    { mode: 0o600 },
  );
  const child = spawn(process.execPath, ["agent/codex-hub-agent.mjs"], {
    cwd: repo,
    env: { ...process.env, ...connectorEnv(agentDir, sshConfig) },
    stdio: ["pipe", "ignore", "pipe"],
    windowsHide: true,
  });
  children.push(child);
  return child;
}

async function findHost(url) {
  return waitFor(async () => {
    const response = await call(`${url}/api/hosts`);
    if (response.status !== 200) return undefined;
    return response.body.hosts.find(
      (host) => host.name === label && host.kind === "agent",
    );
  }, "Agent Host registration");
}

async function waitForOnline(url, hostId) {
  return waitFor(async () => {
    const response = await call(`${url}/api/hosts`);
    if (response.status !== 200) return undefined;
    const host = response.body.hosts.find(
      (entry) => entry.id === hostId,
    );
    return host?.status === "online" ? host : undefined;
  }, "Agent Host online");
}

async function waitForOffline(url, hostId) {
  return waitFor(async () => {
    const response = await call(`${url}/api/hosts`);
    if (response.status !== 200) return undefined;
    const host = response.body.hosts.find(
      (entry) => entry.id === hostId,
    );
    return host?.status === "offline" ? host : undefined;
  }, "Agent Host offline", 10_000);
}

function fixtureState(target) {
  return JSON.parse(target.get("/fixture/state"));
}

function emitApproval(target) {
  return target.post("/fixture/approval", {});
}

function holdThreadList(target, hold) {
  target.post("/fixture/hold-thread-list", { hold });
}

try {
  if (options.profile) {
    remote = await startProfileTarget();
  } else if (options.target === "wsl") {
    remote = await startWslTarget();
  }

  const hubInfo = await startHub();
  const url = hubInfo.url;
  const target =
    remote ??
    (await startLocalFixture());
  if (!remote) localFake = target.child;
  const targetPort = remote ? remote.port : target.port;
  const basePort = targetPort;
  const localPort = basePort + 1000;
  assert.ok(localPort < 65_535, "connector local forward port is out of range");

  const sshConfig = remote ? await prepareSshConfig(remote) : null;
  const agentDir = path.join(temp, "agent");
  connector = await startConnector({
    url,
    token: hubInfo.token,
    agentDir,
    basePort,
    sshConfig,
  });
  const host = await findHost(url);
  const hostId = String(host.id);
  await waitForOnline(url, hostId);

  const sessions = await call(`${url}/api/hosts/${hostId}/sessions?limit=5`);
  assert.equal(sessions.status, 200);
  const indexed = sessions.body.sessions;
  assert.equal(indexed[0]?.id, "fixture-thread", "read-only RPC should reach the fixture");

  const beforeApproval = emitApproval(target);
  const inbox = await waitFor(async () => {
    const response = await call(`${url}/api/hosts/${hostId}/requests`);
    const requests = response.body.requests;
    return requests.length > 0 ? requests : undefined;
  }, "forwarded approval");
  const threadId = String(inbox[0].threadId ?? "fixture-thread");
  const approvalPath = (requestId) =>
    `${url}/api/hosts/${hostId}/sessions/${threadId}/approvals/${requestId}`;
  const approvalId = String(inbox[0].id);

  holdThreadList(target, true);
  const pendingStartedAt = Date.now();
  const hanging = call(
    `${url}/api/hosts/${hostId}/sessions?limit=5&live=1`,
    { timeoutMs: 15_000 },
  );
  await delay(300);
  const childrenBeforeStop = connector.pid ? processIds(connector.pid) : [];
  await gracefulStopConnector(connector);
  const pendingResult = await hanging;
  assert.ok(
    pendingResult.status === 502 || pendingResult.body?.warning === "stale cache",
    "pending RPC must settle after a disconnect instead of waiting for its timeout",
  );
  assert.ok(
    Date.now() - pendingStartedAt < 10_000,
    "pending RPC settlement must be bounded",
  );
  await waitForOffline(url, hostId);
  const cleared = await call(`${url}/api/hosts/${hostId}/requests`);
  assert.deepEqual(cleared.body.requests, []);
  assert.equal(
    (await call(approvalPath(approvalId), { method: "POST", body: { decision: "approved" } }))
      .status,
    404,
  );
  for (const pid of childrenBeforeStop) {
    assert.equal(alive(pid), false, `connector child ${pid} must not survive shutdown`);
  }

  holdThreadList(target, false);
  connector = await startConnector({
    url,
    token: hubInfo.token,
    agentDir,
    basePort,
    sshConfig,
  });
  await waitForOnline(url, hostId);
  // Re-establish the AgentTransport/provider subscription after the reconnect;
  // approval forwarding is attached to a live HostConnection, not to the Host row.
  const refreshed = await call(`${url}/api/hosts/${hostId}/sessions?limit=1&live=1`);
  assert.equal(refreshed.status, 200);
  assert.equal(
    (await call(approvalPath(approvalId), { method: "POST", body: { decision: "approved" } }))
      .status,
    404,
    "an approval from the previous link must stay invalid",
  );

  const afterApproval = emitApproval(target);
  assert.notEqual(afterApproval.id, beforeApproval.id);
  const reconnectedInbox = await waitFor(async () => {
    const response = await call(`${url}/api/hosts/${hostId}/requests`);
    const requests = response.body.requests;
    return requests.length > 0 ? requests : undefined;
  }, "approval after reconnect");
  const newApprovalId = String(reconnectedInbox[0].id);
  assert.notEqual(newApprovalId, approvalId);
  const approved = await call(approvalPath(newApprovalId), {
    method: "POST",
    body: { decision: "approved" },
  });
  assert.equal(approved.status, 200);
  await waitFor(async () => {
    const state = fixtureState(target);
    return state.approvalResponses?.[String(afterApproval.id)] ? state : undefined;
  }, "approval response reaches the fixture");

  const childrenBeforeSecondStop = connector.pid ? processIds(connector.pid) : [];
  await gracefulStopConnector(connector);
  for (const pid of childrenBeforeSecondStop) {
    assert.equal(alive(pid), false, `connector child ${pid} must not survive shutdown`);
  }
  verified = true;
  console.log(
    JSON.stringify(
      {
        ok: true,
        target: options.profile ? `profile:${options.profile}` : options.target,
        hostId,
        approval: "invalidated-on-disconnect",
        pendingRpc: "settled",
        reconnect: "verified",
        connectorChildren: childrenBeforeStop.length + childrenBeforeSecondStop.length,
      },
      null,
      2,
    ),
  );
} finally {
  if (connector && connector.exitCode === null && connector.signalCode === null) {
    try {
      connector.stdin?.write("shutdown\n");
    } catch {}
    await waitForExit(connector, 10_000);
  }
  if (remote) stopRemoteFixture(remote);
  if (localFake) {
    try {
      localFake.stdin?.end("shutdown\n");
    } catch {}
    await waitForExit(localFake, 5000);
  } else if (children.length > 0) {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    await delay(200);
  }
  if (wslFixture) {
    if (!verified) {
      try {
        const log = wslScript(
          wslFixture.distro,
          wslFixture.serviceUser,
          `cat ${shellQuote(`${wslFixture.remoteRoot}/log/fake.log`)} 2>/dev/null; ` +
            `cat ${shellQuote(wslFixture.sshdLogPath)} 2>/dev/null | tail -n 80`,
        );
        if (log) console.error(`WSL fixture diagnostics:\n${log}`);
      } catch (error) {
        console.error(`WSL diagnostics failed: ${error.message}`);
      }
    }
    try {
      await stopWslSshdFixture(wslFixture);
    } catch (error) {
      console.error(`WSL fixture cleanup failed: ${error.message}`);
    }
    wslFixture = null;
  }
  if (remote?.kind === "ssh" && verified) {
    try {
      removeProfileRemoteRoot(remote);
    } catch (error) {
      console.error(`remote fixture cleanup failed: ${error.message}`);
    }
  }
  if (hub && hub.exitCode === null && hub.signalCode === null) {
    hub.kill();
    await waitForExit(hub, 5000);
  }
  if (verified) {
    const resolved = await realpath(temp);
    assert.equal(path.dirname(resolved), tempBase);
    assert.match(path.basename(resolved), /^aiaw-agent-lifecycle-[a-f0-9]{16}-/);
    await rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    assert.equal(fs.existsSync(resolved), false, "smoke temp root must be removed");
  } else {
    console.error(`Preserved failed smoke artifacts at ${temp}`);
  }
}
