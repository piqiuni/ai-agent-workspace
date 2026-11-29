import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const distro = process.env.CODEX_SSH_SMOKE_WSL_DISTRO ?? "Ubuntu-24.04";
const sshdPath = "/usr/sbin/sshd";
const fixtureSource = fileURLToPath(
  new URL("./fixtures/ssh-service/remote_hmr_fixture.py", import.meta.url),
);
const appServerSource = fileURLToPath(
  new URL("./fixtures/ssh-service/synthetic_stdio_app_server.py", import.meta.url),
);
const tempBase = await realpath(tmpdir());
const root = await mkdtemp(path.join(tempBase, "aiaw-service-ssh-hmr-"));
const localChildren = new Set();
let remoteHome;
let remoteRoot;
let fixture;
let fixturePort;
let fixturePid;
let fixtureScriptPath;
let syntheticAppServerPath;
let sshd;
let sshPort;
let sshConfigPath;
let gateway;
let browser;
let setupContext;
let previewContext;
let fixtureStopped = false;
let proven = false;
let summary;

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function wslBashArgs(script, user) {
  const encoded = Buffer.from(script).toString("base64");
  return [
    "-d", distro,
    ...(user ? ["-u", user] : []),
    "--", "bash", "-lc",
    `printf '%s' ${encoded} | base64 -d | bash`,
  ];
}

function runWsl(script, user) {
  return execFileSync("wsl.exe", wslBashArgs(script, user), {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
}

function readRemoteFile(file) {
  try {
    return runWsl(`cat -- ${shellQuote(file)}`);
  } catch {
    return null;
  }
}

function start(command, args, options = {}) {
  const child = spawn(command, args, { windowsHide: true, ...options });
  const process = { child, done: once(child, "close"), stdout: "", stderr: "" };
  process.done.catch((error) => {
    process.stderr += error.message;
  });
  child.stdout?.on("data", (data) => {
    process.stdout = (process.stdout + data.toString()).slice(-16_384);
  });
  child.stderr?.on("data", (data) => {
    process.stderr = (process.stderr + data.toString()).slice(-16_384);
  });
  localChildren.add(process);
  return process;
}

async function until(read, label, timeout = 30_000, diagnostics) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await delay(50);
  }
  const details = await diagnostics?.();
  throw new Error(`Timed out: ${label}${details ? `\n${details}` : ""}`);
}

async function freePort() {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  return port;
}

function gatewayForwards(rootPid) {
  const script = `
$root = ${rootPid}
$processes = @(Get-CimInstance Win32_Process)
$descendants = [System.Collections.Generic.HashSet[int]]::new()
[void]$descendants.Add($root)
do {
  $changed = $false
  foreach ($process in $processes) {
    $parent = [int]$process.ParentProcessId
    $id = [int]$process.ProcessId
    if ($descendants.Contains($parent) -and -not $descendants.Contains($id)) {
      [void]$descendants.Add($id)
      $changed = $true
    }
  }
} while ($changed)
$target = @($processes | Where-Object {
  $descendants.Contains([int]$_.ProcessId) -and
  $_.Name -ieq 'ssh.exe' -and
  $_.CommandLine -match '(?<!\\S)-N(?=\\s)' -and
  $_.CommandLine -match '-L\\s+127\\.0\\.0\\.1:'
})
[Console]::Out.Write((($target | ForEach-Object { [string]$_.ProcessId }) -join ','))
`;
  const output = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  ).trim();
  return output ? output.split(",").map(Number) : [];
}

async function stopRemoteProcess(process, pidFile, expectedArg, user) {
  if (!process) return;
  try {
    process.child.kill();
  } catch {
    /* WSL may already be gone */
  }
  await Promise.race([process.done.then(() => true), delay(1_000, false)]).catch(() => {});
  try {
    runWsl(
      [
        "set -eu",
        `pid_file=${shellQuote(pidFile)}`,
        'test -s "$pid_file" || exit 0',
        'pid=$(cat "$pid_file")',
        'test -r "/proc/$pid/cmdline" || exit 0',
        'args=$(tr "\\0" " " < "/proc/$pid/cmdline")',
        `case "$args" in *${shellQuote(expectedArg)}*) kill -TERM "$pid" ;; *) echo "Refusing to stop unexpected process $pid: $args" >&2; exit 1 ;; esac`,
        'for _ in 1 2 3 4 5; do kill -0 "$pid" 2>/dev/null || break; sleep 1; done',
        'args=$(tr "\\0" " " < "/proc/$pid/cmdline" 2>/dev/null || true)',
        `case "$args" in *${shellQuote(expectedArg)}*) kill -KILL "$pid" 2>/dev/null || true ;; esac`,
      ].join("; "),
      user,
    );
  } catch (error) {
    console.error(`Could not stop isolated WSL process: ${error.message}`);
  }
  await Promise.race([process.done.then(() => true), delay(1_000, false)]).catch(() => {});
}

async function stopFixture() {
  if (!fixture || fixtureStopped) return;
  fixtureStopped = true;
  if (fixture.child.exitCode === null && fixturePid && fixtureScriptPath) {
    try {
      runWsl(
        [
          "set -eu",
          `pid=${shellQuote(String(fixturePid))}`,
          'test -r "/proc/$pid/cmdline" || exit 0',
          'args=$(tr "\\0" " " < "/proc/$pid/cmdline")',
          `case "$args" in *${shellQuote(fixtureScriptPath)}*) kill -TERM "$pid" ;; *) echo "Refusing to stop unexpected fixture $pid: $args" >&2; exit 1 ;; esac`,
          'for _ in 1 2 3 4 5; do kill -0 "$pid" 2>/dev/null || break; sleep 1; done',
          'args=$(tr "\\0" " " < "/proc/$pid/cmdline" 2>/dev/null || true)',
          `case "$args" in *${shellQuote(fixtureScriptPath)}*) kill -KILL "$pid" 2>/dev/null || true ;; esac`,
        ].join("; "),
      );
    } catch (error) {
      console.error(`Could not stop isolated HMR fixture: ${error.message}`);
    }
  }
  const exited = await Promise.race([
    fixture.done.then(() => true),
    delay(8_000, false),
  ]).catch(() => true);
  if (!exited && fixture.child.exitCode === null) {
    try {
      fixture.child.kill();
    } catch {
      /* bounded cleanup */
    }
    await Promise.race([fixture.done.then(() => true), delay(2_000, false)]).catch(() => {});
  }
  if (fixture.child.exitCode !== 0 && fixture.child.exitCode !== null) {
    console.error(`Fixture exited with ${fixture.child.exitCode}\n${fixture.stderr}`);
  }
}

async function stopGateway() {
  if (!gateway || gateway.child.exitCode !== null) return;
  if (!gateway.child.stdin.writableEnded) gateway.child.stdin.end("shutdown\n");
  const exited = await Promise.race([
    gateway.done.then(() => true),
    delay(9_000, false, { ref: false }),
  ]);
  if (!exited) gateway.child.kill();
  await gateway.done.catch(() => {});
}

async function cleanup() {
  await previewContext?.close().catch(() => {});
  await setupContext?.close().catch(() => {});
  await browser?.close().catch(() => {});
  await stopFixture();
  await stopGateway();
  if (sshd) {
    await stopRemoteProcess(sshd, `${remoteRoot}/sshd.pid`, sshConfigPath, "root");
    sshd = undefined;
  }
  for (const process of [...localChildren].reverse()) {
    try {
      if (process.child.exitCode === null) {
        const exited = await Promise.race([
          process.done.then(() => true),
          delay(1_500, false),
        ]);
        if (!exited) process.child.kill();
      }
      await process.done.catch(() => {});
    } catch {
      /* best-effort cleanup */
    }
  }

  if (proven) {
    const target = await realpath(root);
    assert.equal(path.dirname(target), tempBase);
    assert.match(path.basename(target), /^aiaw-service-ssh-hmr-/);
    await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    if (remoteRoot) {
      const cache = `${remoteHome}/.cache`;
      runWsl(
        [
          `root=${shellQuote(remoteRoot)}`,
          'parent=${root%/*}',
          'name=${root##*/}',
          `test "$parent" = ${shellQuote(cache)} && [[ "$name" =~ ^aiaw-service-ssh-hmr-[a-f0-9]{16}$ ]] && rm -rf -- "$root"`,
        ].join("; "),
      );
    }
  } else {
    console.error(`Unresolved smoke fixture preserved for inspection: ${root} and ${remoteRoot}`);
  }
}

async function layout(container) {
  await container.addInitScript(() => {
    const NativeWebSocket = window.WebSocket;
    const records = [];
    Object.defineProperty(window, "__aiawWsRecords", {
      value: records,
      configurable: true,
    });
    function WrappedWebSocket(url, protocols) {
      const socket = new NativeWebSocket(url, protocols);
      const record = {
        url: String(url),
        protocols: protocols ? Array.from(protocols).map(String) : [],
        close: null,
      };
      records.push(record);
      socket.addEventListener("close", (event) => {
        record.close = {
          code: event.code,
          reason: String(event.reason || ""),
          wasClean: Boolean(event.wasClean),
        };
      });
      return socket;
    }
    WrappedWebSocket.prototype = NativeWebSocket.prototype;
    for (const name of ["CONNECTING", "OPEN", "CLOSING", "CLOSED"]) {
      WrappedWebSocket[name] = NativeWebSocket[name];
    }
    window.WebSocket = WrappedWebSocket;
  });
}

async function openHmrPage(context, serviceUrl) {
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  page.on("pageerror", (error) => {
    console.error(`Edge page error: ${error.message}`);
  });
  await page.goto(serviceUrl);
  await page.getByText("HMR marker v1", { exact: true }).waitFor();
  await page.getByText("HMR marker v2", { exact: true }).waitFor();
  return page;
}

function hmrRecords(page) {
  return page.evaluate(() => window.__aiawWsRecords ?? []);
}

async function waitForHmrClose(page) {
  return until(
    async () => {
      const records = await hmrRecords(page);
      const record = records.find((entry) => new URL(entry.url).pathname.endsWith("/hmr"));
      return record?.close ?? null;
    },
    "browser HMR WebSocket close",
    15_000,
    async () => `records=${JSON.stringify(await hmrRecords(page))}`,
  );
}

async function waitForForwardCount(count, label) {
  return until(
    () => {
      const pids = gatewayForwards(gateway.child.pid);
      return pids.length === count ? pids : null;
    },
    label,
    20_000,
    () => `Gateway SSH forwards: ${JSON.stringify(gatewayForwards(gateway.child.pid))}`,
  );
}

try {
  assert.ok(process.platform === "win32", "This Tier-1 smoke runs on Windows with WSL");
  const fixtureText = await readFile(fixtureSource, "utf8");
  const appServerText = await readFile(appServerSource, "utf8");
  await mkdir(path.join(root, "hub"), { recursive: true });
  await mkdir(path.join(root, "home", ".ssh"), { recursive: true });
  await mkdir(path.join(root, "codex-home"), { recursive: true });

  const keyDir = path.join(root, "ssh");
  await mkdir(keyDir, { recursive: true });
  const keyPath = path.join(keyDir, "id_ed25519");
  const knownHostsPath = path.join(keyDir, "known_hosts");
  execFileSync(
    "ssh-keygen.exe",
    ["-q", "-t", "ed25519", "-N", "", "-C", "aiaw-service-ssh-hmr", "-f", keyPath],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );
  const publicKey = (await readFile(`${keyPath}.pub`, "utf8")).trim();

  const user = runWsl("id -un").trim().split(/\r?\n/).at(-1);
  remoteHome = runWsl('printf "%s" "$HOME"').trim().split(/\r?\n/).at(-1);
  assert.ok(remoteHome?.startsWith("/"), `Expected an absolute WSL home: ${remoteHome}`);
  remoteRoot = `${remoteHome}/.cache/aiaw-service-ssh-hmr-${randomBytes(8).toString("hex")}`;
  sshConfigPath = `${remoteRoot}/sshd_config`;
  fixtureScriptPath = `${remoteRoot}/bin/remote_hmr_fixture.py`;
  syntheticAppServerPath = `${remoteRoot}/bin/synthetic_stdio_app_server.py`;

  runWsl(
    [
      "set -euo pipefail",
      `root=${shellQuote(remoteRoot)}`,
      'mkdir -p "$root/bin" "$root/home"',
      `printf '%s' ${shellQuote(Buffer.from(fixtureText).toString("base64"))} | base64 -d > ${shellQuote(fixtureScriptPath)}`,
      `chmod 700 ${shellQuote(fixtureScriptPath)}`,
    ].join("; "),
  );
  runWsl(
    [
      "set -euo pipefail",
      `printf '%s' ${shellQuote(Buffer.from(appServerText).toString("base64"))} | base64 -d > ${shellQuote(syntheticAppServerPath)}`,
      `chmod 700 ${shellQuote(syntheticAppServerPath)}`,
    ].join("; "),
  );

  fixture = start(
    "wsl.exe",
    wslBashArgs(
      [
        `exec python3 ${shellQuote(fixtureScriptPath)}`,
        `--run-root ${shellQuote(`${remoteRoot}/run`)}`,
        `--allowed-base ${shellQuote(remoteRoot)}`,
        "--update-delay 1.5",
        "--exit-after 600",
      ].join(" "),
    ),
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  const fixtureState = await until(
    () => {
      const text = readRemoteFile(`${remoteRoot}/run/server.json`);
      if (!text) return null;
      try {
        const state = JSON.parse(text);
        return state.status === "ready" ? state : null;
      } catch {
        return null;
      }
    },
    "remote loopback HMR fixture",
    20_000,
    () => `fixture exit=${fixture.child.exitCode}\n${fixture.stdout}\n${fixture.stderr}`,
  );
  fixturePort = Number(fixtureState.port);
  fixturePid = Number(fixtureState.pid);
  assert.ok(Number.isInteger(fixturePort) && fixturePort > 0);
  assert.ok(Number.isInteger(fixturePid) && fixturePid > 0);

  const ports = runWsl(
    "python3 -c 'import socket; s=socket.socket(); s.bind((\"127.0.0.1\",0)); print(s.getsockname()[1]); s.close()'",
  ).trim().split(/\s+/).map(Number);
  sshPort = ports.at(-1);
  assert.ok(Number.isInteger(sshPort) && sshPort > 0);

  const sshdConfig = `
Port ${sshPort}
ListenAddress 127.0.0.1
HostKey ${remoteRoot}/host_ed25519
PidFile ${remoteRoot}/sshd.pid
AuthorizedKeysFile ${remoteRoot}/authorized_keys
StrictModes no
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
PermitRootLogin no
UsePAM no
AllowUsers ${user}
AllowTcpForwarding local
PermitOpen 127.0.0.1:${fixturePort}
GatewayPorts no
LogLevel VERBOSE
`;
  runWsl(
    [
      "set -euo pipefail",
      `root=${shellQuote(remoteRoot)}`,
      `printf '%s\\n' ${shellQuote(publicKey)} > "$root/authorized_keys"`,
      `printf '%s' ${shellQuote(Buffer.from(sshdConfig).toString("base64"))} | base64 -d > ${shellQuote(sshConfigPath)}`,
      'chmod 600 "$root/authorized_keys"',
      'ssh-keygen -q -t ed25519 -N "" -f "$root/host_ed25519"',
      `${sshdPath} -t -f ${shellQuote(sshConfigPath)}`,
    ].join("; "),
  );

  sshd = start(
    "wsl.exe",
    wslBashArgs(
      `install -d -m 0755 /run/sshd; echo $$ > ${shellQuote(`${remoteRoot}/sshd.pid`)}; exec ${sshdPath} -D -e -f ${shellQuote(sshConfigPath)}`,
      "root",
    ),
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  await until(
    () => {
      if (sshd.child.exitCode !== null) return false;
      try {
        return runWsl("ss -H -ltn").split(/\r?\n/).some((line) =>
          line.trim().split(/\s+/)[3] === `127.0.0.1:${sshPort}`,
        );
      } catch {
        return false;
      }
    },
    "temporary loopback sshd",
    20_000,
    () => `sshd exit=${sshd.child.exitCode}\n${sshd.stdout}\n${sshd.stderr}`,
  );

  const hostPublicKey = runWsl(`cat -- ${shellQuote(`${remoteRoot}/host_ed25519.pub`)}`)
    .split(/\r?\n/)
    .find((line) => line.startsWith("ssh-ed25519 "));
  assert.ok(hostPublicKey, "sshd host key must be an ed25519 public key");
  await writeFile(knownHostsPath, `[127.0.0.1]:${sshPort} ${hostPublicKey}\n`, { mode: 0o600 });

  const hubPort = await freePort();
  const hubUrl = `http://127.0.0.1:${hubPort}`;
  const username = "service-ssh-hmr-smoke";
  const password = randomBytes(24).toString("hex");
  gateway = start(
    process.execPath,
    [fileURLToPath(new URL("../server/dist/index.js", import.meta.url))],
    {
      cwd: root,
      env: {
        ...process.env,
        HOST: "127.0.0.1",
        PORT: String(hubPort),
        CODEX_HUB_DATA: path.join(root, "hub"),
        CODEX_HUB_ADMIN_USER: username,
        CODEX_HUB_ADMIN_PASSWORD: password,
        CODEX_HUB_SECRET: randomBytes(32).toString("hex"),
        CODEX_HUB_SERVICE_DOMAIN: "",
        CODEX_HOME: path.join(root, "codex-home"),
        HOME: path.join(root, "home"),
        USERPROFILE: path.join(root, "home"),
        SSH_AUTH_SOCK: "",
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  await until(
    async () => {
      if (gateway.child.exitCode !== null) return false;
      const response = await fetch(`${hubUrl}/api/health`, {
        signal: AbortSignal.timeout(1_000),
      }).catch(() => null);
      return response?.ok ? true : false;
    },
    "Gateway startup",
    20_000,
    () => `Gateway exit=${gateway.child.exitCode}\n${gateway.stdout}\n${gateway.stderr}`,
  );

  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || "msedge" });
  setupContext = await browser.newContext();
  const login = await setupContext.request.post(`${hubUrl}/api/auth/login`, {
    data: { username, password },
  });
  assert.ok(login.ok(), await login.text());

  const createdHost = await setupContext.request.post(`${hubUrl}/api/hosts`, {
    data: {
      name: "isolated SSH service HMR",
      kind: "ssh",
      sshTarget: `${user}@127.0.0.1`,
      sshPort,
      sshKeyPath: keyPath,
      sshKnownHostsPath: knownHostsPath,
      codexBin: syntheticAppServerPath,
      codexSshTransport: "proxy",
    },
  });
  assert.ok(createdHost.ok(), await createdHost.text());
  const host = (await createdHost.json()).host;
  assert.ok(host?.id, "SSH Host was not created");
  assert.equal(host.codexSshTransport, "proxy");

  const createdService = await setupContext.request.post(
    `${hubUrl}/api/hosts/${host.id}/services`,
    { data: { port: fixturePort, label: "SSH HMR fixture" } },
  );
  assert.ok(createdService.ok(), await createdService.text());
  const service = (await createdService.json()).service;
  assert.ok(service?.id, "SSH service mapping was not created");
  const serviceUrl = `${hubUrl}${service.url}`;

  const httpPage = await setupContext.request.get(serviceUrl);
  assert.ok(httpPage.ok(), await httpPage.text());
  const httpBody = await httpPage.text();
  assert.match(httpBody, /HMR marker v1/);
  assert.match(httpBody, /\["vite-hmr"\]/);

  const storageState = await setupContext.storageState();
  previewContext = await browser.newContext({
    storageState,
    viewport: { width: 1280, height: 900 },
  });
  await layout(previewContext);
  const page = await openHmrPage(previewContext, serviceUrl);
  const records = await hmrRecords(page);
  const hmr = records.find((entry) => new URL(entry.url).pathname.endsWith("/hmr"));
  assert.ok(hmr, `HMR WebSocket was not observed: ${JSON.stringify(records)}`);
  assert.ok(hmr.protocols.includes("vite-hmr"), JSON.stringify(hmr));
  assert.equal(new URL(hmr.url).pathname, `${service.url}hmr`);
  assert.equal(hmr.close, null);

  const fixtureLogAfterOpen = readRemoteFile(`${remoteRoot}/run/fixture.log`) ?? "";
  assert.match(fixtureLogAfterOpen, new RegExp(`ws open /svc/${service.id}/hmr`));
  await waitForForwardCount(1, "SSH service forward after browser open");

  await previewContext.close();
  previewContext = undefined;
  await waitForForwardCount(0, "SSH service forward release after browser close");
  const fixtureLogAfterBrowserClose = readRemoteFile(`${remoteRoot}/run/fixture.log`) ?? "";
  assert.match(fixtureLogAfterBrowserClose, new RegExp(`ws close /svc/${service.id}/hmr`));
  console.log("SSH HMR page reached v2 and browser close released the forward.");

  previewContext = await browser.newContext({
    storageState,
    viewport: { width: 1280, height: 900 },
  });
  await layout(previewContext);
  const outagePage = await openHmrPage(previewContext, serviceUrl);
  await waitForForwardCount(1, "SSH service forward before fixture shutdown");

  await stopFixture();
  const fixtureFinal = JSON.parse(readRemoteFile(`${remoteRoot}/run/server.json`) ?? "{}");
  assert.equal(fixtureFinal.status, "stopped", JSON.stringify(fixtureFinal));
  assert.match(String(fixtureFinal.stop_reason), /^(signal:15|stdin)$/);

  const close = await waitForHmrClose(outagePage);
  assert.ok([1000, 1006, 1011].includes(Number(close.code)), JSON.stringify(close));
  assert.ok(close.reason !== undefined, JSON.stringify(close));
  await waitForForwardCount(0, "SSH service forward release after fixture shutdown");
  await previewContext.close();
  previewContext = undefined;

  proven = true;
  summary = {
    status: "passed",
    gateway: hubUrl,
    serviceUrl,
    marker: "v1->v2",
    subprotocol: "vite-hmr",
    browserCloseReleasedForward: true,
    fixtureStopClose: close,
    cleanup: "removed temporary local and WSL fixtures",
  };
} finally {
  await cleanup();
}
console.log(JSON.stringify(summary, null, 2));
