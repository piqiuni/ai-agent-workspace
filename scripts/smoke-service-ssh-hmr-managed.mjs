import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import {
  startWslSshdFixture,
  stopWslSshdFixture,
} from "./fixtures/ssh-service/wsl-sshd-fixture.mjs";
import {
  cleanupRemoteFixture,
  createWslRunner,
  installFixtureSource,
  posixQuote,
  resolveRemoteRunRoot,
  removeRemoteRunRoot,
  startRemoteHmrFixture,
  stopRemoteHmrFixture,
} from "./fixtures/ssh-service/remote-harness.mjs";

/**
 * Tier-1 acceptance for an SSH Host whose Codex app-server transport is
 * `managed-websocket`: a real Gateway, a temporary loopback WSL sshd, and the
 * stdlib fake app-server. No model, thread, turn, real CODEX_HOME, or user
 * credentials are involved.
 *
 * The fake app-server is launched by the Gateway itself through SSH and then
 * reached through the Gateway's SSH -L tunnel. The remote HMR fixture is a
 * second, independent service forward owned by a browser WebSocket tunnel.
 */

const distro = process.env.CODEX_SSH_SMOKE_WSL_DISTRO ?? "Ubuntu-24.04";
const fixtureSource = fileURLToPath(
  new URL("./fixtures/ssh-service/remote_hmr_fixture.py", import.meta.url),
);
const appServerSource = fileURLToPath(
  new URL("./fixtures/ssh-service/fake_codex_app_server.py", import.meta.url),
);
const tempBase = await realpath(tmpdir());
const root = await mkdtemp(path.join(tempBase, "aiaw-managed-ssh-hmr-"));
const localChildren = new Set();

let sshFixture;
let runner;
let remoteRoot;
let runRoot;
let fixtureHandle;
let fixturePort;
let gateway;
let browser;
let setupContext;
let previewContext;
let proven = false;
let summary;

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

/**
 * `wsl.exe -- sh -c <script>` does not preserve `$var` in this environment,
 * while the repo's existing fixtures already pass scripts base64-encoded. Keep
 * the harness API but route shell scripts through the same encoding.
 */
function createSafeWslRunner(options) {
  const base = createWslRunner(options);
  return {
    ...base,
    run(argv, runOptions = {}) {
      if (argv[0] === "sh" && argv[1] === "-c" && typeof argv[2] === "string") {
        const encoded = Buffer.from(argv[2]).toString("base64");
        return base.run(
          ["bash", "-c", `printf '%s' ${encoded} | base64 -d | bash`],
          runOptions,
        );
      }
      return base.run(argv, runOptions);
    },
  };
}

async function writeRemoteFile(file, content, mode) {
  const script = [
    "set -eu",
    `umask 077`,
    `cat > ${shellQuote(file)}`,
    `chmod ${mode} ${shellQuote(file)}`,
  ].join("\n");
  const child = runner.spawn(["bash", "-c", script], { env: process.env });
  let stderr = "";
  child.stderr?.on("data", (data) => {
    stderr = (stderr + data.toString()).slice(-4_096);
  });
  child.stdin.end(content);
  const [code] = await once(child, "close");
  if (code !== 0) {
    throw new Error(`writing ${file} failed (exit ${code}): ${stderr}`);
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
    await delay(100);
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

/**
 * Counts only the ssh -N -L child for the HMR service port. The managed
 * app-server tunnel is a sibling with a different remote port and must not be
 * mistaken for a leaked service forward.
 */
function serviceForwardPids(gatewayPid, remotePort) {
  const script = `
$root = ${Number(gatewayPid)}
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
  $_.CommandLine -match '-L\\s+127\\.0\\.0\\.1:\\d+:127\\.0\\.0\\.1:${Number(remotePort)}(?:\\s|$)'
})
[Console]::Out.Write((($target | ForEach-Object { [string]$_.ProcessId }) -join ','))
`;
  const output = execFileSync(
    "pwsh.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  ).trim();
  return output ? output.split(",").map(Number) : [];
}

async function waitForServiceForwards(count, label) {
  return until(
    () => {
      const pids = serviceForwardPids(gateway.child.pid, fixturePort);
      return pids.length === count ? pids : null;
    },
    label,
    20_000,
    () =>
      `Gateway SSH service forwards for ${fixturePort}: ${JSON.stringify(
        serviceForwardPids(gateway.child.pid, fixturePort),
      )}`,
  );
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
  await stopGateway();
  if (fixtureHandle) {
    try {
      await cleanupRemoteFixture(fixtureHandle, { verified: proven });
    } catch (error) {
      console.error(`Could not clean the remote HMR fixture: ${error.message}`);
    }
  }
  if (proven && runner && remoteRoot) {
    try {
      await removeRemoteRunRoot({ runner, runRoot: remoteRoot });
    } catch (error) {
      console.error(`Could not remove the installed fixture root: ${error.message}`);
    }
  }
  if (sshFixture) {
    try {
      await stopWslSshdFixture(sshFixture);
    } catch (error) {
      console.error(`Could not stop the temporary sshd: ${error.message}`);
    }
    sshFixture = undefined;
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
    assert.match(path.basename(target), /^aiaw-managed-ssh-hmr-/);
    await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } else {
    console.error(
      `Unresolved managed-websocket smoke fixture preserved: ${root}, ${remoteRoot}, and ${runRoot}`,
    );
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

async function installManagedAppServer(remoteRootPath) {
  const source = await readFile(appServerSource, "utf8");
  const fakePath = `${remoteRootPath}/bin/fake_codex_app_server.py`;
  const wrapperPath = `${remoteRootPath}/bin/managed-app-server`;
  const runsBase = `${remoteRootPath}/app-server-runs`;
  const wrapper = [
    "#!/bin/sh",
    "set -eu",
    `base=${shellQuote(runsBase)}`,
    'install -d -m 0700 "$base"',
    'run=$(mktemp -d "$base/run.XXXXXXXX")',
    `exec python3 ${shellQuote(fakePath)} "$@" --run-root "$run"`,
    "",
  ].join("\n");
  await writeRemoteFile(fakePath, source, "0600");
  await writeRemoteFile(wrapperPath, wrapper, "0700");
  return { fakePath, wrapperPath, runsBase };
}

async function latestAppServerLog(runsBase) {
  const script = [
    "set -u",
    `base=${shellQuote(runsBase)}`,
    'latest=$(ls -1dt "$base"/run.*/app-server.log 2>/dev/null | head -n 1 || true)',
    'test -n "$latest" || exit 1',
    'cat "$latest"',
  ].join("\n");
  const result = await runner.run(["sh", "-c", script], { timeoutMs: 15_000 });
  return result.status === 0 ? result.stdout : null;
}

try {
  assert.ok(process.platform === "win32", "This Tier-1 smoke runs on Windows with WSL");

  sshFixture = await startWslSshdFixture({
    distro,
    allowTcpForwarding: true,
    permitOpen: ["127.0.0.1:*"],
  });
  runner = createSafeWslRunner({ distro, user: sshFixture.sshUser });
  remoteRoot = resolveRemoteRunRoot({ runner });
  runRoot = resolveRemoteRunRoot({ runner });
  const fixturePath = await installFixtureSource({
    runner,
    remoteRoot,
    sourcePath: fixtureSource,
  });
  const managed = await installManagedAppServer(remoteRoot);

  fixtureHandle = await startRemoteHmrFixture({
    runner,
    fixturePath,
    runRoot,
    allowedBase: runRoot.replace(/\/[^/]+$/, ""),
    updateDelay: 1.5,
    safetySeconds: 600,
  });
  fixturePort = Number(fixtureHandle.state.port);
  assert.ok(Number.isInteger(fixturePort) && fixturePort > 0);

  const hubPort = await freePort();
  const hubUrl = `http://127.0.0.1:${hubPort}`;
  const username = "managed-ssh-hmr-smoke";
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
      name: "managed-websocket SSH service HMR",
      kind: "ssh",
      sshTarget: `${sshFixture.sshUser}@127.0.0.1`,
      sshPort: sshFixture.port,
      sshKeyPath: sshFixture.privateKeyPath,
      sshKnownHostsPath: sshFixture.knownHostsPath,
      codexBin: managed.wrapperPath,
      codexHome: `${remoteRoot}/codex-home`,
      codexSshTransport: "managed-websocket",
    },
  });
  assert.ok(createdHost.ok(), await createdHost.text());
  const host = (await createdHost.json()).host;
  assert.ok(host?.id, "SSH Host was not created");
  assert.equal(host.codexSshTransport, "managed-websocket");

  const probe = await setupContext.request.post(`${hubUrl}/api/hosts/${host.id}/probe`);
  assert.ok(probe.ok(), await probe.text());
  assert.equal((await probe.json()).ok, true, await probe.text());

  const appServerLog = await until(
    () => latestAppServerLog(managed.runsBase),
    "managed fake app-server log",
    20_000,
    () => `Gateway exit=${gateway.child.exitCode}\n${gateway.stdout}\n${gateway.stderr}`,
  );
  assert.match(appServerLog, /rpc initialize/, appServerLog);
  assert.match(appServerLog, /ws open \//, appServerLog);

  const createdService = await setupContext.request.post(
    `${hubUrl}/api/hosts/${host.id}/services`,
    { data: { port: fixturePort, label: "managed SSH HMR fixture" } },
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
  const appServerLogAfterProxy = await latestAppServerLog(managed.runsBase);
  assert.ok(appServerLogAfterProxy, "managed fake app-server log disappeared");
  assert.match(appServerLogAfterProxy, /rpc command\/exec exit=0/, appServerLogAfterProxy);
  await waitForServiceForwards(0, "no SSH service forward before browser open");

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

  const fixtureLogAfterOpen = await runner.readText(`${runRoot}/fixture.log`);
  assert.match(fixtureLogAfterOpen, new RegExp(`ws open /svc/${service.id}/hmr`));
  await waitForServiceForwards(1, "SSH service forward after browser open");

  await previewContext.close();
  previewContext = undefined;
  await waitForServiceForwards(0, "SSH service forward release after browser close");
  const fixtureLogAfterBrowserClose = await runner.readText(`${runRoot}/fixture.log`);
  assert.match(fixtureLogAfterBrowserClose, new RegExp(`ws close /svc/${service.id}/hmr`));

  previewContext = await browser.newContext({
    storageState,
    viewport: { width: 1280, height: 900 },
  });
  await layout(previewContext);
  const outagePage = await openHmrPage(previewContext, serviceUrl);
  await waitForServiceForwards(1, "SSH service forward before fixture shutdown");

  const stopped = await stopRemoteHmrFixture(fixtureHandle);
  assert.equal(stopped.stopped, true, JSON.stringify(stopped));
  assert.equal(stopped.state?.status, "stopped", JSON.stringify(stopped.state));

  const close = await waitForHmrClose(outagePage);
  assert.ok([1000, 1006, 1011].includes(Number(close.code)), JSON.stringify(close));
  await waitForServiceForwards(0, "SSH service forward release after fixture shutdown");
  await previewContext.close();
  previewContext = undefined;

  proven = true;
  summary = {
    status: "passed",
    gateway: hubUrl,
    transport: "managed-websocket",
    host: host.id,
    serviceUrl,
    marker: "v1->v2",
    subprotocol: "vite-hmr",
    browserCloseReleasedForward: true,
    fixtureStopClose: close,
    fakeAppServer: {
      initialize: true,
      serviceProxy: true,
      runRoot: managed.runsBase,
    },
    cleanup: "removed temporary local, WSL, and managed app-server fixtures",
  };
} finally {
  await cleanup();
}
console.log(JSON.stringify(summary, null, 2));
