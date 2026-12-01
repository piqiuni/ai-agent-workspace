import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";

import {
  buildWslFixtureSshArgs,
  startWslSshdFixture,
  stopWslSshdFixture,
} from "./fixtures/ssh-service/wsl-sshd-fixture.mjs";

const repo = path.resolve(import.meta.dirname, "..");
const codex = path.resolve(process.argv[2] ?? process.env.CODEX_BIN ?? "");
const archive = path.resolve(process.argv[3] ?? process.env.CODEX_SSH_LINUX_ARCHIVE ?? "");
assert.ok(process.argv[2] || process.env.CODEX_BIN, "Pass the native Windows Codex executable");
assert.ok(
  process.argv[3] || process.env.CODEX_SSH_LINUX_ARCHIVE,
  "Pass the official Linux Codex tar.gz",
);
await fs.access(codex);
await fs.access(archive);

const linuxCodexName = "codex-x86_64-unknown-linux-musl";
const runId = crypto.randomBytes(8).toString("hex");
const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-ssh-terminal-http-"));
const gatewayData = path.join(root, "hub-data");
const gatewayHome = path.join(root, "gateway-home");
const gatewayCodexHome = path.join(root, "gateway-codex-home");
const gatewayWeb = path.join(repo, "web", "dist");
const modelKey = crypto.randomBytes(32).toString("hex");
const children = new Set();
const sockets = new Set();
const frames = [];
let terminalOutput = "";
let fixture;
let gateway;
let gatewayDone;
let gatewayOutput = "";
let remoteRoot;
let remoteCodex;
let remoteWrapper;
let model;
let cookie = "";
let localPort = null;
let remotePort = null;
let terminalId = null;
let remoteHome = "";

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function encode(value) {
  return Buffer.from(String(value)).toString("base64");
}

function runWsl(script, timeoutMs = 60_000) {
  return execFileSync(
    "wsl.exe",
    [
      "-d",
      fixture.distro,
      "--",
      "bash",
      "-c",
      `printf '%s' ${encode(script)} | base64 -d | bash`,
    ],
    { encoding: "utf8", timeout: timeoutMs, windowsHide: true },
  ).replaceAll("\u0000", "").trim();
}

function start(command, args, options = {}) {
  const child = spawn(command, args, { windowsHide: true, ...options });
  const tracked = { child, done: once(child, "close"), stdout: "", stderr: "" };
  tracked.done.catch(() => {});
  child.stdout?.on("data", (data) => {
    tracked.stdout = (tracked.stdout + data.toString()).slice(-16_384);
  });
  child.stderr?.on("data", (data) => {
    tracked.stderr = (tracked.stderr + data.toString()).slice(-16_384);
  });
  children.add(tracked);
  return tracked;
}

async function stopChild(tracked) {
  if (!tracked || tracked.child.exitCode !== null) return;
  try {
    tracked.child.stdin?.end();
    tracked.child.kill();
  } catch {
    /* best-effort fixture cleanup */
  }
  await Promise.race([tracked.done.then(() => true), new Promise((resolve) => {
    setTimeout(() => resolve(false), 3_000);
  })]);
}

async function until(read, label, timeoutMs = 30_000, diagnostics) {
  const deadline = Date.now() + timeoutMs;
  do {
    const value = await read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  const detail = diagnostics ? await diagnostics() : "";
  throw new Error(`Timed out: ${label}${detail ? `\n${detail}` : ""}`);
}

async function freePort() {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

function wslPorts(count) {
  const values = runWsl(
    `python3 -c 'import socket\nss=[]\nfor _ in range(${count}):\n s=socket.socket(); s.bind((\"127.0.0.1\",0)); ss.append(s)\nprint(\" \".join(str(s.getsockname()[1]) for s in ss))\n[s.close() for s in ss]'`,
  )
    .split(/\s+/)
    .map(Number);
  assert.equal(values.length, count);
  return values;
}

function archivePathForWsl(value) {
  const absolute = path.resolve(value);
  if (!/^[A-Za-z]:\\/.test(absolute)) throw new Error("archive must be on a Windows drive");
  return `/mnt/${absolute[0].toLowerCase()}/${absolute.slice(3).replaceAll("\\", "/")}`;
}

async function loopbackOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const finish = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.setTimeout(700, () => finish(false));
  });
}

function remotePortOpen(port) {
  const output = runWsl(
    `python3 -c 'import socket
s=socket.socket(); s.settimeout(0.5)
try:
 s.connect(("127.0.0.1",${port})); print("open")
except Exception:
 print("closed")
finally:
 s.close()'`,
    20_000,
  );
  return output.split(/\r?\n/).at(-1) === "open";
}

function remoteRuntimes() {
  return runWsl("ps -eo pid=,args=")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.includes(remoteRoot) && line.includes("app-server --listen ws://127.0.0.1:"));
}

function runtimePortFrom(lines) {
  const match = lines[0]?.match(/--listen ws:\/\/127\.0\.0\.1:(\d+)/);
  return match ? Number(match[1]) : null;
}

function gatewayProcesses(rootPid) {
  const script = [
    `$root=${rootPid}`,
    "$processes=@(Get-CimInstance Win32_Process)",
    "$descendants=[System.Collections.Generic.HashSet[int]]::new()",
    "[void]$descendants.Add($root)",
    "do {",
    "  $changed=$false",
    "  foreach ($process in $processes) {",
    "    $parent=[int]$process.ParentProcessId",
    "    $id=[int]$process.ProcessId",
    "    if ($descendants.Contains($parent) -and -not $descendants.Contains($id)) {",
    "      [void]$descendants.Add($id); $changed=$true",
    "    }",
    "  }",
    "} while ($changed)",
    "$result=@()",
    "foreach ($process in $processes) {",
    "  $id=[int]$process.ProcessId",
    "  if ($id -eq $root -or -not $descendants.Contains($id)) { continue }",
    "  $result += [pscustomobject]@{ pid=$id; name=[string]$process.Name; commandLine=[string]$process.CommandLine }",
    "}",
    "ConvertTo-Json -InputObject $result -Compress",
  ].join("\n");
  const output = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8", windowsHide: true },
  ).trim();
  const parsed = JSON.parse(output || "null");
  return parsed === null ? [] : Array.isArray(parsed) ? parsed : [parsed];
}

function describeProcesses() {
  const processes = gatewayProcesses(gateway.child.pid);
  const tunnels = processes.filter((entry) =>
    /ssh(\.exe)?$/i.test(entry.name)
      && String(entry.commandLine).includes(" -N ")
      && String(entry.commandLine).includes(" -L 127.0.0.1:"));
  const servers = processes.filter((entry) =>
    /ssh(\.exe)?$/i.test(entry.name)
      && String(entry.commandLine).includes("app-server")
      && String(entry.commandLine).includes("--listen"));
  const tuis = processes.filter((entry) =>
    /^codex.*\.exe$/i.test(entry.name)
      && String(entry.commandLine).includes("resume")
      && String(entry.commandLine).includes("--remote"));
  return { processes, tunnels, servers, tuis };
}

function pidExists(pid) {
  if (!pid) return false;
  const output = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", `if (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) { 'yes' } else { 'no' }`],
    { encoding: "utf8", windowsHide: true },
  ).trim();
  return output === "yes";
}

function stopPid(pid) {
  execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", `Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue`],
    { windowsHide: true },
  );
}

async function call(route, input = {}) {
  const response = await fetch(`${gatewayUrl}${route}`, {
    method: input.method ?? "GET",
    headers: {
      ...(input.body ? { "content-type": "application/json" } : {}),
      ...(cookie ? { cookie } : {}),
      ...(input.headers ?? {}),
    },
    body: input.body ? JSON.stringify(input.body) : undefined,
    signal: AbortSignal.timeout(60_000),
  });
  const setCookie = response.headers.getSetCookie?.().find((value) => value.startsWith("ch_session="));
  if (setCookie) cookie = setCookie.split(";")[0];
  const text = await response.text();
  let body = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* preserve text for diagnostics */
  }
  assert.ok(
    response.ok,
    `${input.method ?? "GET"} ${route}: ${response.status} ${JSON.stringify(body)}`,
  );
  return body;
}

let gatewayUrl = "";

function readableTerminalOutput(value) {
  return value
    .replace(/\x1B\][^\x07]*(?:\x07|\x1B\\)/g, "")
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x08\x0B-\x1F\x7F]/g, "")
    .slice(-8_000);
}

function attachTerminal(id) {
  const url = new URL(`/api/hosts/${hostId}/sessions/${encodeURIComponent(sessionId)}/terminal/socket`, gatewayUrl);
  url.protocol = "ws:";
  url.searchParams.set("terminalId", id);
  const socket = new WebSocket(url, { headers: { cookie } });
  sockets.add(socket);
  frames.length = 0;
  terminalOutput = "";
  socket.on("message", (data) => {
    const frame = JSON.parse(data.toString());
    frames.push(frame);
    if (frame.type === "output") terminalOutput = (terminalOutput + frame.data).slice(-128_000);
  });
  return socket;
}

async function sendInput(socket, data, id) {
  socket.send(JSON.stringify({ type: "input", id, data }));
  await until(
    () => frames.some((frame) => frame.type === "input-ack" && frame.id === id),
    `terminal input acknowledgement ${id}`,
    20_000,
    () => `frames=${JSON.stringify(frames.slice(-8))}\noutput=${readableTerminalOutput(terminalOutput)}`,
  );
}

function defaultCredentialSnapshot() {
  const defaultCodexHome = path.join(os.homedir(), ".codex");
  const files = ["auth.json", "config.toml"];
  return files.map((name) => {
    const file = path.join(defaultCodexHome, name);
    try {
      const stat = fsSync.statSync(file);
      return { file, exists: true, size: stat.size, mtimeMs: stat.mtimeMs };
    } catch {
      return { file, exists: false, size: null, mtimeMs: null };
    }
  });
}

function productionListeners() {
  try {
    const output = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-NetTCPConnection -State Listen -LocalPort 8060 -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess | Sort-Object -Unique",
      ],
      { encoding: "utf8", windowsHide: true },
    ).trim();
    return output ? output.split(/\r?\n/).map(Number).sort() : [];
  } catch {
    return [];
  }
}

let hostId = null;
let workspaceId = null;
let sessionId = null;
const spawnBase = path.join(gatewayData, "codex-terminal-cwd");

async function spawnDirs() {
  try {
    return (await fs.readdir(spawnBase)).sort();
  } catch {
    return [];
  }
}

async function cleanup() {
  for (const socket of sockets) socket.close();
  if (gateway && gateway.child?.exitCode === null) {
    try {
      gateway.child.stdin.end("shutdown\n");
      const exited = await Promise.race([
        gateway.done.then(() => true),
        new Promise((resolve) => setTimeout(() => resolve(false), 9_000)),
      ]);
      if (!exited) gateway.child.kill();
    } catch {
      /* fixture cleanup best-effort */
    }
  }
  for (const tracked of [...children].reverse()) await stopChild(tracked);
  if (fixture && remoteRoot) {
    try {
      runWsl(
        [
          "set -u",
          `root=${shellQuote(remoteRoot)}`,
          `case "$root" in "$HOME"/.cache/codex-ssh-terminal-http-[a-f0-9]*) ;; *) exit 64 ;; esac`,
          'test -d "$root" || exit 0',
          'for pid in $(ps -eo pid=,args= | awk -v r="$root" \'index($0,r){print $1}\'); do',
          '  case "$pid" in ""|*[!0-9]*) continue ;; esac',
          '  kill -TERM "$pid" 2>/dev/null || true',
          'done',
          'for _ in 1 2 3 4 5; do',
          '  ps -eo args= | grep -F "$root" >/dev/null 2>&1 || break',
          '  sleep 1',
          'done',
          'for pid in $(ps -eo pid=,args= | awk -v r="$root" \'index($0,r){print $1}\'); do',
          '  case "$pid" in ""|*[!0-9]*) continue ;; esac',
          '  kill -KILL "$pid" 2>/dev/null || true',
          'done',
          'if [ -d "$root" ]; then rm -rf -- "$root"; fi',
        ].join("\n"),
        30_000,
      );
    } catch (error) {
      console.error(`Could not remove the isolated remote fixture: ${error.message}`);
    }
  }
  if (fixture) {
    try {
      await stopWslSshdFixture(fixture);
    } catch (error) {
      console.error(`Could not stop the isolated sshd fixture: ${error.message}`);
    }
  }
  await fs.rm(root, { recursive: true, force: true }).catch(() => {});
}

async function main() {
  await Promise.all([fs.mkdir(gatewayData), fs.mkdir(gatewayHome), fs.mkdir(gatewayCodexHome)]);
  const beforeCredentials = defaultCredentialSnapshot();
  const before8060 = productionListeners();

  fixture = await startWslSshdFixture({
    runId,
    allowTcpForwarding: true,
    permitOpen: ["127.0.0.1:*"],
    timeoutMs: 30_000,
  });

  remoteHome = runWsl('printf "%s" "$HOME"');
  assert.match(remoteHome, /^\//, "WSL home must be absolute");
  remoteRoot = `${remoteHome}/.cache/codex-ssh-terminal-http-${runId}`;
  remoteCodex = `${remoteRoot}/bin/${linuxCodexName}`;
  remoteWrapper = `${remoteRoot}/bin/codex-ssh-fixture`;
  const remoteWorkspace = `${remoteRoot}/workspace`;
  const remoteCodexHome = `${remoteRoot}/home`;
  const [modelPort] = wslPorts(1);

  const modelScript = `
import http.server, json, sys
port = int(sys.argv[1])
key = sys.argv[2]
class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        if self.path != "/v1/responses":
            self.send_response(404); self.end_headers(); return
        if self.headers.get("Authorization") != "Bearer " + key:
            self.send_response(401); self.end_headers(); return
        length = int(self.headers.get("content-length") or 0)
        self.rfile.read(length)
        sys.stderr.write("model request\\n"); sys.stderr.flush()
        created = {"id": "resp_terminal_http_fixture", "object": "response", "status": "in_progress", "output": []}
        completed = {"id": "resp_terminal_http_fixture", "object": "response", "status": "completed", "output": [],
                     "usage": {"input_tokens": 1, "output_tokens": 0, "total_tokens": 1}}
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.end_headers()
        self.wfile.write(("event: response.created\\ndata: %s\\n\\n" % json.dumps({"type": "response.created", "response": created})).encode())
        self.wfile.write(("event: response.completed\\ndata: %s\\n\\n" % json.dumps({"type": "response.completed", "response": completed})).encode())
    def log_message(self, *args):
        pass
http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
`;

  const config = `
model = "gpt-5.2"
model_provider = "ssh_terminal_http_fixture"
check_for_update_on_startup = false

[model_providers.ssh_terminal_http_fixture]
name = "SSH terminal HTTP fixture"
base_url = "http://127.0.0.1:${modelPort}/v1"
env_key = "CODEX_SSH_TERMINAL_KEY"
wire_api = "responses"
`;

  const wrapper = [
    "#!/bin/sh",
    `export CODEX_SSH_TERMINAL_KEY=${shellQuote(modelKey)}`,
    `exec ${shellQuote(remoteCodex)} "$@"`,
    "",
  ].join("\n");

  runWsl(
    [
      "set -euo pipefail",
      `root=${shellQuote(remoteRoot)}`,
      'case "$root" in "$HOME"/.cache/codex-ssh-terminal-http-*) ;; *) echo "unsafe fixture root" >&2; exit 64 ;; esac',
      'test ! -e "$root" || { echo "remote fixture root already exists" >&2; exit 65; }',
      'mkdir -p "$root/bin" "$root/home" "$root/workspace"',
      `tar -xzf ${shellQuote(archivePathForWsl(archive))} -C "$root/bin"`,
      `chmod 700 "$root/bin" ${shellQuote(remoteCodex)}`,
      `printf '%s' ${encode(config)} | base64 -d > "$root/home/config.toml"`,
      `printf '%s' ${encode(modelScript)} | base64 -d > "$root/model.py"`,
      `printf '%s' ${encode(wrapper)} | base64 -d > ${shellQuote(remoteWrapper)}`,
      `chmod 700 ${shellQuote(remoteWrapper)}`,
      'chmod 600 "$root/home/config.toml"',
    ].join("; "),
  );

  model = start(
    "ssh.exe",
    buildWslFixtureSshArgs(
      fixture,
      `exec env CODEX_SSH_TERMINAL_KEY=${shellQuote(modelKey)} python3 ${shellQuote(`${remoteRoot}/model.py`)} ${modelPort} ${shellQuote(modelKey)}`,
    ),
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  await until(() => remotePortOpen(modelPort), "isolated WSL model endpoint", 20_000, () => model.stderr);

  const port = await freePort();
  gatewayUrl = `http://127.0.0.1:${port}`;
  const gatewayEnv = { ...process.env };
  for (const key of Object.keys(gatewayEnv)) {
    if (/^(OPENAI_API_KEY|CODEX_API_KEY|CODEX_ACCESS_TOKEN|HTTPS?_PROXY|ALL_PROXY)$/i.test(key)) {
      delete gatewayEnv[key];
    }
  }
  gateway = start(
    process.execPath,
    ["server/dist/index.js"],
    {
      cwd: repo,
      env: {
        ...gatewayEnv,
        PORT: String(port),
        HOST: "127.0.0.1",
        CODEX_HUB_DATA: gatewayData,
        CODEX_HUB_WEB: gatewayWeb,
        CODEX_HUB_ALLOW_INITIAL_SETUP: "1",
        CODEX_HUB_ADMIN_USER: "",
        CODEX_HUB_ADMIN_PASSWORD: "",
        CODEX_HUB_SECRET: "",
        CODEX_HUB_CODEX_BIN: codex,
        HOME: gatewayHome,
        USERPROFILE: gatewayHome,
        XDG_CONFIG_HOME: gatewayHome,
        CODEX_HOME: gatewayCodexHome,
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  gatewayDone = gateway.done;
  gateway.stdout = "";
  gateway.stderr = "";
  gateway.child.stdout.on("data", (data) => {
    gatewayOutput = (gatewayOutput + data.toString()).slice(-16_384);
  });
  gateway.child.stderr.on("data", (data) => {
    gatewayOutput = (gatewayOutput + data.toString()).slice(-16_384);
  });

  await until(async () => {
    try {
      const response = await fetch(`${gatewayUrl}/api/health`, { signal: AbortSignal.timeout(500) });
      return response.ok;
    } catch {
      return false;
    }
  }, "Gateway health", 30_000, () => gatewayOutput);

  await call("/api/auth/setup", {
    method: "POST",
    body: { username: "codex-ssh-terminal-http", password: crypto.randomBytes(18).toString("hex") },
  });
  const { host } = await call("/api/hosts", {
    method: "POST",
    body: {
      name: "isolated Codex SSH HTTP terminal",
      kind: "ssh",
      sshTarget: `${fixture.sshUser}@127.0.0.1`,
      sshPort: fixture.port,
      sshKeyPath: fixture.privateKeyPath,
      sshKnownHostsPath: fixture.knownHostsPath,
      codexSshTransport: "managed-websocket",
      codexHome: remoteCodexHome,
      codexBin: remoteWrapper,
    },
  });
  hostId = host.id;
  assert.equal(host.kind, "ssh", "Host source must be reported as ssh");
  assert.equal(host.codexSshTransport, "managed-websocket");

  const { workspace } = await call("/api/workspaces", {
    body: { hostId, cwd: remoteWorkspace, kind: "checkout" },
    method: "POST",
  });
  workspaceId = workspace.id;
  const { verification } = await call(`/api/workspaces/${workspaceId}/verify`, {
    method: "POST",
    body: {},
  });
  assert.equal(
    verification.state,
    "verified",
    `SSH workspace must be verified before session creation: ${JSON.stringify(verification)}`,
  );

  const created = await call(`/api/hosts/${hostId}/sessions`, {
    method: "POST",
    body: { provider: "codex", workspaceId, permission: "readonly" },
  });
  sessionId = created.sessionId ?? created.session?.id;
  assert.ok(sessionId, `session creation did not return an id: ${JSON.stringify(created)}`);

  const seedText = "Smoke: seed SSH HTTP terminal thread";
  const started = await call(`/api/hosts/${hostId}/sessions/${encodeURIComponent(sessionId)}/messages`, {
    method: "POST",
    body: { text: seedText, permission: "readonly" },
  });
  assert.equal(started.mode, "start");
  await until(async () => {
    const { session, turns } = await call(
      `/api/hosts/${hostId}/sessions/${encodeURIComponent(sessionId)}?fresh=1`,
    );
    const newest = turns?.at(-1);
    return newest?.status === "completed" && JSON.stringify(turns).includes(seedText);
  }, "seed turn completion", 60_000, async () => {
    const { session, turns, warning } = await call(
      `/api/hosts/${hostId}/sessions/${encodeURIComponent(sessionId)}?fresh=1`,
    );
    return JSON.stringify({ session: session, warning, turns: turns?.slice(-2) });
  });

  const launched = await call(`/api/hosts/${hostId}/sessions/${encodeURIComponent(sessionId)}/terminal`, {
    method: "POST",
    body: {},
  });
  terminalId = launched.terminalId;
  assert.match(String(terminalId), /^[0-9a-f-]{36}$/i, "terminalId must be a UUID");
  assert.equal(launched.running, true, "SSH terminal must report a running Gateway PTY");
  assert.equal(
    Object.hasOwn(launched, "cwd"),
    false,
    `SSH terminal response must omit the Gateway-local cwd: ${JSON.stringify(launched)}`,
  );
  const spawnDirsAfterFirstLaunch = await spawnDirs();

  const firstProcesses = describeProcesses();
  assert.equal(firstProcesses.tunnels.length, 1, "exactly one Gateway SSH local forward");
  assert.equal(firstProcesses.servers.length, 1, "exactly one Gateway SSH app-server session");
  localPort = Number(String(firstProcesses.tunnels[0].commandLine).match(/-L 127\.0\.0\.1:(\d+):/)?.[1]);
  assert.ok(localPort, "could not identify the Gateway SSH forward port");
  const runtimes = remoteRuntimes();
  assert.equal(runtimes.length, 1, `expected one remote app-server, got ${JSON.stringify(runtimes)}`);
  remotePort = runtimePortFrom(runtimes);
  assert.ok(remotePort, `could not identify the remote app-server port: ${JSON.stringify(runtimes)}`);
  assert.equal(
    String(firstProcesses.tunnels[0].commandLine).includes(`-L 127.0.0.1:${localPort}:127.0.0.1:${remotePort}`),
    true,
    "Gateway SSH forward must target the observed remote app-server port",
  );

  let socket = attachTerminal(terminalId);
  await once(socket, "open");
  await until(
    () => frames.some((frame) => frame.type === "ready" && frame.terminalId === terminalId),
    "authenticated terminal ready frame",
    30_000,
    () => `frames=${JSON.stringify(frames)}\noutput=${readableTerminalOutput(terminalOutput)}`,
  );
  await until(
    () => terminalOutput.includes("for shortcuts"),
    "native Codex TUI",
    60_000,
    () => `frames=${JSON.stringify(frames.slice(-8))}\noutput=${readableTerminalOutput(terminalOutput)}`,
  );

  let inputId = crypto.randomUUID();
  await sendInput(socket, "/", inputId);
  await until(
    () => terminalOutput.includes("show current session configuration"),
    "native slash picker",
    30_000,
    () => readableTerminalOutput(terminalOutput),
  );
  inputId = crypto.randomUUID();
  await sendInput(socket, "status", inputId);
  await until(
    () => terminalOutput.includes("› /status"),
    "native status selection",
    30_000,
    () => readableTerminalOutput(terminalOutput),
  );
  inputId = crypto.randomUUID();
  await sendInput(socket, "\r", inputId);
  await until(
    () => {
      const plain = readableTerminalOutput(terminalOutput);
      return plain.includes(sessionId) && /Read\s*Only/i.test(plain);
    },
    "session status output",
    30_000,
    () => readableTerminalOutput(terminalOutput),
  );

  const tuiPid = firstProcesses.tuis[0]?.pid;
  const tunnelPid = firstProcesses.tunnels[0]?.pid;
  const serverPid = firstProcesses.servers[0]?.pid;
  assert.ok(tuiPid && tunnelPid && serverPid, "could not identify the SSH terminal process tree");

  // Abruptly remove the Gateway-side SSH forward. The TUI must report an exit
  // frame, and HostConnection must reclaim the remote app-server and port.
  stopPid(tunnelPid);
  await until(
    () => frames.some((frame) => frame.type === "exit"),
    "SSH disconnect exit frame",
    30_000,
    () => `frames=${JSON.stringify(frames.slice(-10))}\noutput=${readableTerminalOutput(terminalOutput)}`,
  );
  socket.close();
  await once(socket, "close");
  socket = null;
  await until(async () => {
    const { hosts } = await call("/api/hosts");
    return hosts.find((entry) => entry.id === hostId)?.status === "offline";
  }, "Gateway observes forwarded SSH disconnect", 30_000);
  await until(() => remoteRuntimes().length === 0, "remote app-server cleanup after disconnect", 40_000, () =>
    runWsl("ps -eo pid=,args= | grep '[c]odex' || true; ss -H -ltn"),
  );
  await until(() => !remotePortOpen(remotePort), "remote app-server port release", 20_000);
  await until(async () => !(await loopbackOpen(localPort)), "Gateway SSH forward port release", 15_000);
  assert.equal(pidExists(tuiPid), false, "Gateway TUI must exit after SSH disconnect");
  assert.equal(pidExists(serverPid), false, "Gateway SSH app-server session must close after disconnect");
  const spawnDirsAfterDisconnect = await spawnDirs();

  // Re-open the same thread: a fresh managed app-server, tunnel and TUI must be
  // built from the same verified workspace.
  const relaunched = await call(`/api/hosts/${hostId}/sessions/${encodeURIComponent(sessionId)}/terminal`, {
    method: "POST",
    body: {},
  });
  terminalId = relaunched.terminalId;
  const secondProcesses = describeProcesses();
  assert.equal(secondProcesses.tunnels.length, 1, "recovery must create exactly one SSH forward");
  assert.equal(secondProcesses.servers.length, 1, "recovery must create exactly one app-server session");
  assert.equal(remoteRuntimes().length, 1, "recovery must create exactly one remote app-server");
  localPort = Number(String(secondProcesses.tunnels[0].commandLine).match(/-L 127\.0\.0\.1:(\d+):/)?.[1]);
  remotePort = runtimePortFrom(remoteRuntimes());
  assert.ok(localPort && remotePort);
  socket = attachTerminal(terminalId);
  await once(socket, "open");
  await until(
    () => frames.some((frame) => frame.type === "ready" && frame.terminalId === terminalId),
    "recovered terminal ready frame",
    30_000,
  );
  await until(
    () => terminalOutput.includes("for shortcuts"),
    "recovered native Codex TUI",
    60_000,
    () => readableTerminalOutput(terminalOutput),
  );
  const spawnDirsAfterReopen = await spawnDirs();

  const deleted = await call(
    `/api/hosts/${hostId}/sessions/${encodeURIComponent(sessionId)}/terminal`,
    { method: "DELETE" },
  );
  assert.equal(deleted.ok, true);
  const control = await call(`/api/hosts/${hostId}/sessions/${encodeURIComponent(sessionId)}/input-control`);
  assert.deepEqual(control, { managed: true, channel: "structured", state: "ready" });
  await until(
    () => !describeProcesses().tuis.length,
    "Gateway TUI cleanup after terminal DELETE",
    15_000,
  );
  const spawnDirsAfterDelete = await spawnDirs();
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  const spareDirDetails = [];
  for (const name of spawnDirsAfterDelete) {
    try {
      spareDirDetails.push({
        name,
        entries: await fs.readdir(path.join(spawnBase, name)),
      });
    } catch (error) {
      spareDirDetails.push({ name, error: error.message });
    }
  }
  assert.deepEqual(
    await spawnDirs(),
    [],
    `terminal DELETE must remove the SSH spawn directory: ${JSON.stringify({
      afterFirstLaunch: spawnDirsAfterFirstLaunch,
      afterDisconnect: spawnDirsAfterDisconnect,
      afterReopen: spawnDirsAfterReopen,
      afterDelete: spawnDirsAfterDelete,
      afterRetryWindow: await spawnDirs(),
      spareDirDetails,
    })}`,
  );
  // The Host runtime is not terminal-owned: it stays alive for the chat session.
  assert.equal(describeProcesses().tunnels.length, 1, "terminal DELETE keeps the Host tunnel");
  assert.equal(remoteRuntimes().length, 1, "terminal DELETE keeps the remote app-server");

  // A normal Gateway shutdown is the owner of the Host runtime. Unlike a hard
  // kill, it must reclaim the tunnel, remote app-server and all loopback ports.
  const third = await call(`/api/hosts/${hostId}/sessions/${encodeURIComponent(sessionId)}/terminal`, {
    method: "POST",
    body: {},
  });
  terminalId = third.terminalId;
  socket = attachTerminal(terminalId);
  await once(socket, "open");
  await until(
    () => frames.some((frame) => frame.type === "ready" && frame.terminalId === terminalId),
    "shutdown terminal ready frame",
    30_000,
  );
  const shutdownProcesses = describeProcesses();
  assert.equal(shutdownProcesses.tunnels.length, 1);
  assert.equal(shutdownProcesses.servers.length, 1);
  assert.equal(shutdownProcesses.tuis.length, 1);
  const shutdownPids = {
    tui: shutdownProcesses.tuis[0].pid,
    tunnel: shutdownProcesses.tunnels[0].pid,
    server: shutdownProcesses.servers[0].pid,
  };

  gateway.child.stdin.end("shutdown\n");
  const [gatewayExit] = await Promise.race([
    gatewayDone,
    new Promise((resolve) => setTimeout(() => resolve("timeout"), 20_000)),
  ]);
  assert.equal(gatewayExit, 0, `Gateway shutdown exit: ${gatewayExit}\n${gatewayOutput}`);
  await until(() => !pidExists(shutdownPids.tui), "Gateway TUI cleanup on shutdown", 10_000);
  await until(() => !pidExists(shutdownPids.tunnel), "SSH tunnel cleanup on shutdown", 10_000);
  await until(() => !pidExists(shutdownPids.server), "SSH app-server session cleanup on shutdown", 10_000);
  await until(() => remoteRuntimes().length === 0, "remote app-server cleanup on shutdown", 40_000, () =>
    runWsl("ps -eo pid=,args= | grep '[c]odex' || true; ss -H -ltn"),
  );
  await until(() => !remotePortOpen(remotePort), "remote port release on shutdown", 20_000);
  await until(
    async () => !(await loopbackOpen(localPort)),
    "local forward port release on shutdown",
    15_000,
  );
  await until(async () => !(await loopbackOpen(port)), "Gateway port release on shutdown", 15_000);
  assert.deepEqual(
    await spawnDirs(),
    [],
    "Gateway shutdown must remove SSH spawn directories",
  );

  const afterCredentials = defaultCredentialSnapshot();
  assert.deepEqual(afterCredentials, beforeCredentials, "default Codex credentials must not be touched");
  assert.deepEqual(productionListeners(), before8060, "production Gateway port 8060 must not be touched");

  process.stdout.write(
    `${JSON.stringify({
      ok: true,
      smoke: "codex-ssh-terminal-http",
      gatewayHttpTerminal: true,
      authenticatedTerminalWebSocket: true,
      hostKind: host.kind,
      transport: host.codexSshTransport,
      terminalId,
      sessionId,
      remoteCwd: remoteWorkspace,
      terminalResponseCwdOmitted: true,
      slashStatusInteraction: true,
      disconnectExit: true,
      disconnectCleanup: true,
      terminalDeleteCleanedTui: true,
      terminalDeleteRetainedHostRuntime: true,
      shutdownCleanup: true,
      portsReleased: { gateway: port, localForward: localPort, remoteAppServer: remotePort },
      production8060Listeners: before8060,
      defaultCredentialsTouched: false,
    })}\n`,
  );
}

try {
  await main();
} catch (error) {
  process.stderr.write(`${error.stack ?? error.message}\n`);
  if (gatewayOutput) process.stderr.write(`Gateway output tail:\n${gatewayOutput}\n`);
  throw error;
} finally {
  await cleanup();
}
