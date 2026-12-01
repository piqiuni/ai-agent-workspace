import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import pty from "node-pty";
import WebSocket from "ws";
import {
  buildWslFixtureSshArgs,
  startWslSshdFixture,
  stopWslSshdFixture,
} from "./fixtures/ssh-service/wsl-sshd-fixture.mjs";

const distro = process.env.CODEX_SSH_SMOKE_WSL_DISTRO ?? "Ubuntu-24.04";
const codex = process.argv[2] ?? process.env.CODEX_BIN ?? "";
const archive = process.argv[3] ?? process.env.CODEX_SSH_LINUX_ARCHIVE ?? "";
assert.ok(codex, "Pass the native Windows Codex executable");
assert.ok(archive, "Pass the official Linux Codex tar.gz");
await fs.access(codex);
await fs.access(archive);

const id = crypto.randomBytes(8).toString("hex");
const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-ssh-terminal-smoke-"));
const token = crypto.randomBytes(32).toString("hex");
const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
const modelKey = crypto.randomBytes(32).toString("hex");
const children = new Set();
let fixture;
let remoteRoot;
let remoteCodex;
let localPort;
let appPort;
let modelPort;
let aborted = false;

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
      distro,
      "--",
      "bash",
      "-lc",
      `printf '%s' ${encode(script)} | base64 -d | bash`,
    ],
    { encoding: "utf8", timeout: timeoutMs, windowsHide: true },
  ).trim();
}

function start(command, args, options = {}) {
  const child = spawn(command, args, { windowsHide: true, ...options });
  const tracked = {
    child,
    done: once(child, "close"),
    stderr: "",
    stdout: "",
  };
  tracked.done.catch(() => {});
  child.stdout?.on("data", (data) => {
    tracked.stdout = (tracked.stdout + data.toString()).slice(-8_192);
  });
  child.stderr?.on("data", (data) => {
    tracked.stderr = (tracked.stderr + data.toString()).slice(-8_192);
  });
  children.add(tracked);
  return tracked;
}

async function kill(child) {
  if (!child || child.exitCode !== null) return;
  try {
    child.stdin?.end();
    child.kill();
  } catch {
    /* best-effort process cleanup */
  }
}

async function until(read, label, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  do {
    const value = await read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 80));
  } while (Date.now() < deadline);
  throw new Error(`Timed out: ${label}`);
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
    `python3 -c 'import socket\nss=[]\nfor _ in range(${count}):\n s=socket.socket(); s.bind(("127.0.0.1",0)); ss.append(s)\nprint(" ".join(str(s.getsockname()[1]) for s in ss))\n[s.close() for s in ss]'`,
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

function tunnelArgs() {
  return [
    "-F", fixture.emptySshConfigPath,
    "-N",
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=5",
    "-o", "StrictHostKeyChecking=yes",
    "-o", `UserKnownHostsFile=${fixture.knownHostsPath}`,
    "-o", `GlobalKnownHostsFile=${fixture.emptySshConfigPath}`,
    "-o", "IdentitiesOnly=yes",
    "-o", "IdentityAgent=none",
    "-o", "ExitOnForwardFailure=yes",
    "-p", String(fixture.port),
    "-i", fixture.privateKeyPath,
    "-L", `127.0.0.1:${localPort}:127.0.0.1:${appPort}`,
    "--", `${fixture.sshUser}@127.0.0.1`,
  ];
}

class RpcClient {
  constructor(url) {
    this.url = url;
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
    this.ws = null;
  }

  async connect() {
    this.ws = new WebSocket(this.url, { headers: { Authorization: `Bearer ${token}` } });
    this.ws.on("message", (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.id !== undefined && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message ?? "RPC failed"));
        else resolve(message.result);
        return;
      }
      if (message.method) this.events.push(message);
    });
    await once(this.ws, "open");
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  notify(method, params) {
    this.ws.send(JSON.stringify({ method, params }));
  }

  waitFor(method, predicate = () => true, timeoutMs = 30_000) {
    return until(
      () => this.events.find((event) => event.method === method && predicate(event.params)),
      method,
      timeoutMs,
    );
  }

  close() {
    this.ws?.close();
  }
}

const textInput = (text) => [{ type: "text", text, text_elements: [] }];

async function cleanup() {
  for (const tracked of children) await kill(tracked.child);
  if (remoteRoot) {
    try {
      runWsl(
        [
          `root=${shellQuote(remoteRoot)}`,
          `expected=${shellQuote(tokenHash)}`,
          `appport=${appPort}`,
          `modelport=${modelPort}`,
          'case "$root" in "$HOME"/.cache/codex-ssh-terminal-[a-f0-9]*) ;; *) exit 0 ;; esac',
          `for pid in $(ps -eo pid=,args= | awk -v t="$expected" -v p="$appport" 'index($0,t) && index($0,"app-server --listen ws://127.0.0.1:"p){print $1}'); do kill -TERM "$pid" 2>/dev/null || true; done`,
          `for pid in $(ps -eo pid=,args= | awk -v p="$modelport" 'index($0,"model.py "p){print $1}'); do kill -TERM "$pid" 2>/dev/null || true; done`,
          "sleep 1",
          'rm -rf -- "$root"',
        ].join("; "),
        15_000,
      );
    } catch {
      /* isolated fixture cleanup is best-effort */
    }
  }
  if (fixture) {
    try {
      await stopWslSshdFixture(fixture);
    } catch {
      /* sshd cleanup is best-effort */
    }
  }
  await fs.rm(root, { recursive: true, force: true }).catch(() => {});
}

async function main() {
  fixture = await startWslSshdFixture({
    runId: crypto.randomBytes(8).toString("hex"),
    allowTcpForwarding: true,
    permitOpen: ["127.0.0.1:*"],
    timeoutMs: 30_000,
  });

  const remoteHome = runWsl('printf "%s" "$HOME"');
  assert.match(remoteHome, /^\//, "WSL home must be absolute");
  remoteRoot = `${remoteHome}/.cache/codex-ssh-terminal-${id}`;
  remoteCodex = `${remoteRoot}/bin/codex-x86_64-unknown-linux-musl`;
  [appPort, modelPort] = wslPorts(2);
  localPort = await freePort();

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
        created = {"id": "resp_terminal_fixture", "object": "response", "status": "in_progress", "output": []}
        completed = {"id": "resp_terminal_fixture", "object": "response", "status": "completed", "output": [],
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
model_provider = "ssh_terminal_fixture"
check_for_update_on_startup = false

[model_providers.ssh_terminal_fixture]
name = "SSH terminal fixture"
base_url = "http://127.0.0.1:${modelPort}/v1"
env_key = "CODEX_SSH_TERMINAL_KEY"
wire_api = "responses"
`;

  runWsl(
    [
      "set -euo pipefail",
      `root=${shellQuote(remoteRoot)}`,
      'mkdir -p "$root/bin" "$root/home" "$root/workspace"',
      `tar -xzf ${shellQuote(archivePathForWsl(archive))} -C "$root/bin"`,
      `chmod 700 "$root/bin" ${shellQuote(remoteCodex)}`,
      `printf '%s' ${encode(config)} | base64 -d > "$root/home/config.toml"`,
      `printf '%s' ${encode(modelScript)} | base64 -d > "$root/model.py"`,
      'chmod 600 "$root/home/config.toml"',
    ].join("; "),
  );

  // Keep the remote processes in the lifetime of their SSH sessions; WSL tears
  // down the distro session when the launcher exits, so `wsl.exe ... &` is not
  // a reliable process supervisor.
  const model = start(
    "ssh.exe",
    buildWslFixtureSshArgs(
      fixture,
      [
        `echo $$ > ${shellQuote(`${remoteRoot}/model.pid`)}`,
        `exec env CODEX_SSH_TERMINAL_KEY=${shellQuote(modelKey)} python3 ${shellQuote(`${remoteRoot}/model.py`)} ${modelPort} ${shellQuote(modelKey)}`,
      ].join("; "),
    ),
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const server = start(
    "ssh.exe",
    buildWslFixtureSshArgs(
      fixture,
      [
        `echo $$ > ${shellQuote(`${remoteRoot}/app.pid`)}`,
        `exec env HOME=${shellQuote(`${remoteRoot}/home`)} CODEX_HOME=${shellQuote(`${remoteRoot}/home`)} CODEX_SSH_TERMINAL_KEY=${shellQuote(modelKey)} ${shellQuote(remoteCodex)} app-server --listen ${shellQuote(`ws://127.0.0.1:${appPort}`)} --ws-auth capability-token --ws-token-sha256 ${shellQuote(tokenHash)}`,
      ].join("; "),
    ),
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  const tunnel = start("ssh.exe", tunnelArgs(), { stdio: ["ignore", "ignore", "pipe"] });
  const base = `http://127.0.0.1:${localPort}`;
  try {
    await until(async () => {
      try {
        const response = await fetch(`${base}/readyz`, { signal: AbortSignal.timeout(500) });
        return response.ok;
      } catch {
        return false;
      }
    }, "SSH-forwarded app-server ready", 30_000);
  } catch (error) {
    const diagnostics = runWsl(
      [
        `python3 -c 'import socket,sys\nfor p in (${appPort},${modelPort}):\n s=socket.socket(); s.settimeout(0.5)\n try: s.connect(("127.0.0.1",p)); print(p,"open")\n except Exception as e: print(p,"closed",e)\n finally: s.close()'`,
      ].join("; "),
      20_000,
    );
    throw new Error(
      [
        error.message,
        `tunnel stderr: ${tunnel.stderr}`,
        `server stdout: ${server.stdout}`,
        `server stderr: ${server.stderr}`,
        `model stderr: ${model.stderr}`,
        diagnostics,
      ].join("\n"),
    );
  }
  assert.equal(tunnel.child.exitCode, null, tunnel.stderr);

  const rpc = new RpcClient(`ws://127.0.0.1:${localPort}`);
  await rpc.connect();
  const initialize = await rpc.request("initialize", {
    clientInfo: { name: "codex_hub", title: "codex-hub", version: "0.1.0" },
    capabilities: { experimentalApi: true, requiredHumanApproval: true },
  });
  rpc.notify("initialized", {});
  assert.match(String(initialize.userAgent), /0\.172\.0/);

  const { thread } = await rpc.request("thread/start", {
    cwd: `${remoteRoot}/workspace`,
    sandbox: "read-only",
    approvalPolicy: "never",
  });
  const { turn } = await rpc.request("turn/start", {
    threadId: thread.id,
    input: textInput("Smoke: seed SSH terminal thread"),
  });
  try {
    await rpc.waitFor("turn/completed", (params) => params.threadId === thread.id
      && params.turn?.id === turn.id, 30_000);
  } catch (error) {
    throw new Error(
      [
        error.message,
        `server stdout: ${server.stdout}`,
        `server stderr: ${server.stderr}`,
        `model stdout: ${model.stdout}`,
        `model stderr: ${model.stderr}`,
        `events: ${JSON.stringify(rpc.events.slice(-8))}`,
      ].join("\n"),
    );
  }

  const prereq = await import("../server/dist/codexTerminalPrereq.js");
  const gatewayVersion = prereq.probeGatewayCodexVersion(codex);
  const remoteVersion = prereq.codexVersionFromUserAgent(initialize.userAgent);
  assert.equal(gatewayVersion.ok, true, gatewayVersion.error);
  assert.equal(gatewayVersion.version, remoteVersion, "Gateway and SSH Codex versions differ");
  const spawnDir = prereq.createSshTerminalSpawnDir();
  assert.deepEqual(await fs.readdir(spawnDir), []);

  const env = { ...process.env, TERM: "xterm-256color", CODEX_PTY_REMOTE_TOKEN: token };
  delete env.CODEX_HOME;
  let output = "";
  const terminal = pty.spawn(
    codex,
    [
      "resume",
      "--remote",
      `ws://127.0.0.1:${localPort}`,
      "--remote-auth-token-env",
      "CODEX_PTY_REMOTE_TOKEN",
      thread.id,
    ],
    {
      name: "xterm-256color",
      cols: 100,
      rows: 30,
      cwd: spawnDir,
      env,
      ...(process.platform === "win32" ? { useConpty: true } : {}),
    },
  );
  terminal.onData((data) => {
    output = (output + data).slice(-128_000);
  });
  await until(() => output.includes("for shortcuts"), "native Codex TUI attached", 30_000);
  terminal.kill();
  prereq.removeSshTerminalSpawnDir(spawnDir);
  rpc.close();

  // Public evidence only: no token, remote home, or prompt text is printed.
  process.stdout.write(
    JSON.stringify({
      ok: true,
      topology: "ssh-local-forward+gateway-tui",
      gatewayVersion: gatewayVersion.version,
      remoteVersion,
      threadId: thread.id,
      tuiAttached: true,
    }) + "\n",
  );
}

try {
  await main();
} catch (error) {
  if (!aborted) process.stderr.write(`${error.stack ?? error.message}\n`);
  aborted = true;
  throw error;
} finally {
  await cleanup();
}
