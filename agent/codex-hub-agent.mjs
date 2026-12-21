#!/usr/bin/env node
// codex-hub-agent: exposes Codex daemons on this machine, or SSH-reachable
// ones when this machine is the aggregator, to a hub.
//
// For every configured alias it keeps one private app-server running on the
// target (`--listen ws://127.0.0.1:<port>`), forwards that port to this machine
// with `ssh -L`, and multiplexes JSON-RPC frames over a single hub WebSocket.
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import zlib from "node:zlib";
import { pathToFileURL } from "node:url";

const HOME = os.homedir();
const STATE_DIR = process.env.CODEX_HUB_AGENT_DIR || path.join(HOME, ".codex-hub-agent");
const CONFIG_PATH = path.join(STATE_DIR, "config.json");
const LOG_PATH = path.join(STATE_DIR, "agent.log");
const REMOTE_BIN = process.env.CODEX_HUB_AGENT_CODEX || "codex";
const AGY_BIN = process.env.CODEX_HUB_AGENT_AGY || "/usr/local/bin/agy";
const SSH_CONFIG = process.env.CODEX_HUB_AGENT_SSH_CONFIG?.trim() || "";
const DEFAULT_HUB = "https://codex.hmilab.site";
const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AGENT_RUNTIME_PENDING_LIMIT = 256;
const AGENT_SERVER_REQUEST_LIMIT = 512;

function localRuntimePlatform() {
  return process.platform === "win32" ? "win32" : "posix";
}

function sshArgs(options) {
  return [...(SSH_CONFIG ? ["-F", SSH_CONFIG] : []), ...options];
}

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(" ")}`;
  process.stdout.write(`${line}\n`);
  try {
    fs.appendFileSync(LOG_PATH, `${line}\n`);
  } catch {
    /* logging must never break the agent */
  }
}

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    throw new Error(`missing ${CONFIG_PATH}; run install-agent.ps1 first`);
  }
  const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  const hubUrl = String(raw.hubUrl || DEFAULT_HUB).replace(/\/+$/, "");
  const token = String(raw.token || "").trim();
  if (!token) throw new Error("config.token is required");
  let hosts = Array.isArray(raw.hosts) ? raw.hosts.map(String) : [];
  if (!hosts.length && raw.autoDiscover) hosts = discoverHosts();
  if (!hosts.length) throw new Error("config.hosts is empty and autoDiscover found nothing");
  return {
    hubUrl,
    token,
    hosts,
    basePort: Number(raw.basePort || 9100),
    labels: raw.labels || {},
    hubSshAlias: String(raw.hubSshAlias || "").trim(),
    hubRelayPort: Number(raw.hubRelayPort || 18060),
    hubPort: Number(raw.hubPort || 8060),
    agyHosts: Array.isArray(raw.agyHosts)
      ? raw.agyHosts.map(String)
      : hosts.includes("zgca")
        ? ["zgca"]
        : [],
  };
}

function discoverHosts() {
  const configPath = path.join(HOME, ".ssh", "config");
  if (!fs.existsSync(configPath)) return [];
  const aliases = [];
  for (const line of fs.readFileSync(configPath, "utf8").split(/\r?\n/)) {
    const match = /^\s*Host\s+(.+)$/i.exec(line);
    if (!match) continue;
    for (const alias of match[1].split(/\s+/)) {
      if (alias && !alias.includes("*") && !alias.includes("?")) aliases.push(alias);
    }
  }
  return aliases;
}

function sshRun(alias, command, timeoutMs = 30_000, input = null) {
  const result = spawnSync(
    "ssh",
    sshArgs(["-T", "-C", "-o", "BatchMode=yes", "-o", "ConnectTimeout=12", "--", alias, command]),
    { timeout: timeoutMs, encoding: "utf8", input, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
  );
  return {
    ok: result.status === 0,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
    code: result.status,
  };
}

/** Async variant: a tail must never block the agent's event loop. */
function sshRunAsync(alias, command, timeoutMs = 20_000) {
  return new Promise((resolve) => {
    const child = spawn(
      "ssh",
      sshArgs(["-T", "-C", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--", alias, command]),
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, stdout, stderr });
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ ok: false, stdout, stderr });
    });
  });
}

/** Run a fixed, embedded script remotely; stdin carries the script itself. */
function sshScriptAsync(alias, script, args = [], timeoutMs = 30_000) {
  return new Promise((resolve) => {
    const safeArgs = args.map((value) => String(value).replace(/[^A-Za-z0-9_.:\/-]/g, ""));
    const child = spawn(
      "ssh",
      sshArgs(["-T", "-C", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--", alias,
        `python3 - ${safeArgs.join(" ")}`]),
      { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      if (stdout.length < 3_000_000) stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 100_000) stderr += String(chunk);
    });
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, stdout, stderr });
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ ok: false, stdout, stderr });
    });
    child.stdin.end(script);
  });
}

const REMOTE_ENV = `PATH=$HOME/.local/bin:$PATH`;

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function ensureRemoteServer(alias, port) {
  const ready = sshRun(
    alias,
    `${REMOTE_ENV}; curl -s -o /dev/null -w '%{http_code}' --max-time 4 http://127.0.0.1:${port}/readyz`,
    20_000,
  );
  if (ready.ok && ready.stdout.trim() === "200") return true;
  const started = sshRun(
    alias,
    `${REMOTE_ENV}; nohup ${REMOTE_BIN} app-server --listen ws://127.0.0.1:${port} ` +
      `</dev/null >/tmp/codex-hub-agent-${port}.log 2>&1 & sleep 2; ` +
      `curl -s -o /dev/null -w '%{http_code}' --max-time 4 http://127.0.0.1:${port}/readyz`,
    60_000,
  );
  return started.ok && started.stdout.trim() === "200";
}

const localServers = new Map();
let nextWsForwardPort = 12000;

async function waitForLocalPort(port, timeoutMs = 8000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      await new Promise((resolve, reject) => {
        const socket = net.connect(port, "127.0.0.1");
        socket.once("connect", () => {
          socket.destroy();
          resolve();
        });
        socket.once("error", (error) => {
          socket.destroy();
          reject(error);
        });
        socket.setTimeout(400, () => {
          socket.destroy();
          reject(new Error("connect timeout"));
        });
      });
      return true;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  return false;
}

async function localReady(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/readyz`, {
      signal: AbortSignal.timeout(3000),
    });
    return response.status === 200;
  } catch {
    return false;
  }
}

/** Start an app-server on this workstation; the desktop app keeps its own. */
function resolveLocalCodexBin() {
  const explicit = process.env.CODEX_HUB_AGENT_CODEX;
  if (explicit) return explicit;
  if (process.platform !== "win32") {
    // Services and systemd user units usually miss ~/.local/bin, which is
    // where the standalone Codex CLI installs itself.
    const candidates = [
      path.join(HOME, ".local", "bin", "codex"),
      path.join(HOME, ".codex", "packages", "standalone", "current", "bin", "codex"),
      "/usr/local/bin/codex",
      "/usr/bin/codex",
    ];
    for (const candidate of candidates) {
      try {
        if (fs.existsSync(candidate)) return candidate;
      } catch {
        /* keep looking */
      }
    }
    return "codex";
  }
  const roots = [process.env.ProgramFiles, "C:\\Program Files"].filter(Boolean);
  for (const root of roots) {
    try {
      const entries = fs
        .readdirSync(path.join(root, "WindowsApps"))
        .filter((name) => /^OpenAI\.Codex_/.test(name))
        .sort()
        .reverse();
      for (const name of entries) {
        const candidate = path.join(root, "WindowsApps", name, "app", "resources", "codex.exe");
        if (fs.existsSync(candidate)) return candidate;
      }
    } catch {
      /* keep looking */
    }
  }
  return "codex";
}

async function ensureLocalServer(port) {
  if (await localReady(port)) return true;
  let child = localServers.get(port);
  if (!child || child.exitCode !== null) {
    const bin = resolveLocalCodexBin();
    child = spawn(bin, ["app-server", "--listen", `ws://127.0.0.1:${port}`], {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
      env: { ...process.env, CODEX_HOME: process.env.CODEX_HOME || path.join(HOME, ".codex") },
    });
    localServers.set(port, child);
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < 4000) stderr += String(chunk);
    });
    child.on("exit", (code) => {
      if (localServers.get(port) === child) localServers.delete(port);
      log(`local app-server exited (${code ?? "signal"}) ${stderr.slice(-300)}`);
    });
    child.on("error", (error) => {
      if (localServers.get(port) === child) localServers.delete(port);
      log(`local app-server failed to start: ${error.message}`);
    });
  }
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (await localReady(port)) return true;
    await new Promise((resolve) => setTimeout(resolve, 800));
  }
  log(`local app-server on ${port} is not ready`);
  return false;
}

function resolvePowerShell() {
  const explicit = process.env.CODEX_HUB_AGENT_PWSH;
  if (explicit) return explicit;
  if (process.platform !== "win32") return "/bin/sh";
  const roots = [process.env.ProgramFiles, "C:\\Program Files"].filter(Boolean);
  for (const root of roots) {
    try {
      const entries = fs
        .readdirSync(path.join(root, "WindowsApps"))
        .filter((name) => /^OpenAI\.CodexPrimaryRuntime\./.test(name))
        .sort()
        .reverse();
      for (const name of entries) {
        const candidate = path.join(
          root,
          "WindowsApps",
          name,
          "dependencies",
          "native",
          "powershell",
          "pwsh.exe",
        );
        if (fs.existsSync(candidate)) return candidate;
      }
    } catch {
      /* keep looking */
    }
  }
  return process.env.SystemRoot
    ? path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : "powershell.exe";
}

function commandDelay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function processGroupExists(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function waitForCondition(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await commandDelay(25);
  }
  return predicate();
}

const DEFAULT_TASKKILL_TIMEOUT_MS = 5_000;
const DEFAULT_TERMINATION_GRACE_MS = 750;

function runTaskkillTree(
  pid,
  timeoutMs = DEFAULT_TASKKILL_TIMEOUT_MS,
  spawnImpl = spawn,
) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const killer = spawnImpl("taskkill", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    const timer = setTimeout(() => {
      try {
        killer.kill();
      } catch {
        /* ignore */
      }
      finish({ ok: false, timedOut: true });
    }, Math.max(1, timeoutMs));
    killer.once("error", () => finish({ ok: false, timedOut: false }));
    killer.once("close", (code) =>
      finish({ ok: code === 0, timedOut: false }),
    );
  });
}

async function terminateChildTree(
  child,
  options = {},
) {
  const graceMs = options.graceMs ?? DEFAULT_TERMINATION_GRACE_MS;
  const taskkillTimeoutMs =
    options.taskkillTimeoutMs ?? DEFAULT_TASKKILL_TIMEOUT_MS;
  const taskkill =
    options.taskkillImpl ??
    ((pid) => runTaskkillTree(pid, taskkillTimeoutMs, options.spawnImpl));
  const pid = child.pid;
  if (!pid) return;
  const closed = new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once("close", resolve);
  });
  if (process.platform === "win32") {
    const result = await taskkill(pid);
    if (!result?.ok) {
      throw new Error(
        result?.timedOut
          ? "taskkill timed out"
          : result?.reason || "taskkill failed",
      );
    }
    await Promise.race([closed, commandDelay(Math.max(graceMs, 1_000))]);
    if (processExists(pid)) {
      throw new Error("failed to terminate Windows process tree");
    }
    return;
  }

  const signalGroup = (signal) => {
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        /* the process group already exited */
      }
    }
  };
  signalGroup("SIGTERM");
  await Promise.race([closed, commandDelay(graceMs)]);
  if (processGroupExists(pid)) {
    signalGroup("SIGKILL");
  }
  const groupGone = await waitForCondition(() => !processGroupExists(pid), 3_000);
  await Promise.race([closed, commandDelay(250)]);
  if (!groupGone || (child.exitCode === null && child.signalCode === null)) {
    throw new Error("failed to terminate POSIX process group");
  }
}

async function runLocalCommand(
  command,
  cwd,
  signal = null,
  terminationOptions = {},
) {
  const started = Date.now();
  const windows = process.platform === "win32";
  const wrapped =
    windows ? `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ${command}` : command;
  const child = spawn(
    windows ? resolvePowerShell() : "/bin/sh",
    windows ? ["-NoProfile", "-Command", wrapped] : ["-c", command],
    {
      cwd: cwd || HOME,
      windowsHide: true,
      detached: !windows,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk) => {
    if (stdout.length < 400_000) stdout += String(chunk);
  });
  child.stderr?.on("data", (chunk) => {
    if (stderr.length < 200_000) stderr += String(chunk);
  });
  const exit = await new Promise((resolve) => {
    let settled = false;
    let cancelling = null;
    let timer;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onCancel);
      resolve(value);
    };
    const cancel = async (message) => {
      if (cancelling) return;
      cancelling = message;
      clearTimeout(timer);
      try {
        await terminateChildTree(child, terminationOptions);
        finish({
          exitCode: -1,
          error: message,
          cancelled: true,
          terminated: true,
          reason: message,
        });
      } catch {
        finish({
          exitCode: -1,
          error: `${message}; process-tree termination failed`,
          cancelled: true,
          terminated: false,
          reason: "process-tree termination failed",
        });
      }
    };
    const onCancel = () => void cancel("command cancelled");
    timer = setTimeout(() => void cancel("command timed out"), 120_000);
    child.on("close", (code) => {
      if (!cancelling) finish({ exitCode: code ?? -1 });
    });
    child.on("error", (error) => {
      if (!cancelling) finish({ exitCode: -1, error: error.message });
    });
    if (signal?.aborted) onCancel();
    else signal?.addEventListener("abort", onCancel, { once: true });
  });
  return {
    ok: exit.exitCode === 0,
    exitCode: exit.exitCode,
    stdout,
    stderr: exit.error ? `${stderr}${stderr ? "\n" : ""}${exit.error}` : stderr,
    durationMs: Date.now() - started,
    cancelled: exit.cancelled === true,
    terminated: exit.terminated === true,
    reason: exit.reason ?? null,
    processHandle: child.pid ?? null,
  };
}

/**
 * Owns every timer and retry sleep in one place. Stopping is synchronous for
 * timers and resolves pending sleeps, so a shutdown cannot restart work behind
 * the caller's back.
 */
class LifecycleController {
  constructor() {
    this.stopped = false;
    this.reason = null;
    this.intervals = new Set();
    this.timeouts = new Set();
    this.sleepers = new Set();
  }

  start() {
    this.stopped = false;
    this.reason = null;
  }

  interval(fn, ms) {
    if (this.stopped) return null;
    const timer = setInterval(() => {
      if (!this.stopped) fn();
    }, ms);
    this.intervals.add(timer);
    return timer;
  }

  timeout(fn, ms) {
    if (this.stopped) return null;
    const timer = setTimeout(() => {
      this.timeouts.delete(timer);
      if (!this.stopped) fn();
    }, ms);
    this.timeouts.add(timer);
    return timer;
  }

  sleep(ms) {
    if (this.stopped) return Promise.resolve(false);
    return new Promise((resolve) => {
      const entry = { resolve };
      entry.timer = setTimeout(() => {
        this.timeouts.delete(entry.timer);
        this.sleepers.delete(entry);
        resolve(true);
      }, ms);
      this.timeouts.add(entry.timer);
      this.sleepers.add(entry);
    });
  }

  stop(reason) {
    if (this.stopped) return false;
    this.stopped = true;
    this.reason = reason;
    for (const timer of this.intervals) clearInterval(timer);
    for (const timer of this.timeouts) clearTimeout(timer);
    this.intervals.clear();
    this.timeouts.clear();
    for (const entry of this.sleepers) entry.resolve(false);
    this.sleepers.clear();
    return true;
  }

  get activeTimerCount() {
    return this.intervals.size + this.timeouts.size;
  }
}

function stopLocalServers() {
  for (const child of localServers.values()) {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  }
  localServers.clear();
}

const SERVICE_PROXY_SCRIPT = `
import sys, json, base64, http.client, ssl
spec = json.loads(base64.b64decode(sys.argv[1]).decode("utf-8"))
port = int(spec["port"])
path = spec.get("path") or "/"
body = base64.b64decode(spec["body"]) if spec.get("body") else None
headers = {str(k): str(v) for k, v in (spec.get("headers") or {}).items()}
headers["Host"] = "localhost:%d" % port
headers["Accept-Encoding"] = "identity"
headers["Connection"] = "close"
if spec.get("scheme") == "https":
    conn = http.client.HTTPSConnection(
        "127.0.0.1", port, timeout=25, context=ssl._create_unverified_context()
    )
else:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=25)
conn.request(spec.get("method") or "GET", path, body=body, headers=headers)
response = conn.getresponse()
data = response.read()
print(json.dumps({
    "status": response.status,
    "headers": [[str(k), str(v)] for k, v in response.getheaders()],
    "body": base64.b64encode(data).decode("ascii"),
}))
`;

async function localServiceRequest(spec) {
  const headers = {};
  for (const [key, value] of Object.entries(spec.headers ?? {})) {
    const name = String(key).toLowerCase();
    if (
      name === "connection" ||
      name === "keep-alive" ||
      name === "transfer-encoding" ||
      name === "upgrade" ||
      name === "host"
    ) {
      continue;
    }
    headers[name] = String(value);
  }
  headers["accept-encoding"] = "identity";
  const url = `http://127.0.0.1:${Number(spec.port)}${
    String(spec.path || "/").startsWith("/") ? String(spec.path || "/") : `/${String(spec.path || "/")}`
  }`;
  const body = spec.body ? Buffer.from(String(spec.body), "base64") : undefined;
  let response;
  try {
    response = await fetch(url, {
      method: spec.method || "GET",
      headers,
      body,
      signal: AbortSignal.timeout(25_000),
    });
  } catch (error) {
    log(
      `local service failed: ${error.message} ${String(spec.method ?? "GET")} ${url} ` +
        `body=${body ? body.length : 0} headers=${JSON.stringify(headers)}`,
    );
    throw error;
  }
  const data = Buffer.from(await response.arrayBuffer());
  return {
    status: response.status,
    headers: [...response.headers.entries()],
    body: data.toString("base64"),
  };
}

class HostRuntime {
  constructor(alias, remotePort, localPort, handlers, local = false) {
    this.alias = alias;
    this.remotePort = remotePort;
    this.localPort = localPort;
    this.local = local;
    this.endpointPort = local ? remotePort : localPort;
    this.handlers = handlers;
    this.forward = null;
    this.socket = null;
    this.pending = new Map();
    this.serverRequests = new Map();
    this.tails = new Map();
    this.tailCache = new Map();
    this.wsTunnels = new Map();
    this.wsForwards = new Map();
    this.nextId = 1;
    this.state = "starting";
    this.version = null;
    this.codexHome = null;
    this.platform = local ? localRuntimePlatform() : null;
    this.error = null;
    this.lifecycle = new LifecycleController();
  }

  async start() {
    if (this.lifecycle.stopped) throw new Error(`host ${this.alias} is stopping`);
    this.lifecycle.start();
    this.stopTransport("host restarting");
    if (this.local) {
      if (!(await ensureLocalServer(this.remotePort))) {
        throw new Error(`cannot start local app-server on ${this.remotePort}`);
      }
    } else {
      if (!ensureRemoteServer(this.alias, this.remotePort)) {
        throw new Error(`cannot start app-server on ${this.alias}:${this.remotePort}`);
      }
      this.forward = spawn(
        "ssh",
        sshArgs([
          "-N",
          "-C",
          "-o",
          "BatchMode=yes",
          "-o",
          "ExitOnForwardFailure=yes",
          "-o",
          "ServerAliveInterval=20",
          "-o",
          "ServerAliveCountMax=3",
          "-L",
          `${this.localPort}:127.0.0.1:${this.remotePort}`,
          this.alias,
        ]),
        { stdio: "ignore", windowsHide: true },
      );
      this.forward.on("exit", () => {
        if (this.state === "online") this.setState("offline", "ssh forward exited");
      });
      if (!(await this.lifecycle.sleep(1200))) {
        throw new Error(`host ${this.alias} is stopping`);
      }
    }
    await this.connectSocket();
  }

  async connectSocket() {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      if (this.lifecycle.stopped) throw new Error(`host ${this.alias} is stopping`);
      try {
        const socket = new WebSocket(`ws://127.0.0.1:${this.endpointPort}`);
        await new Promise((resolve, reject) => {
          socket.addEventListener("open", resolve, { once: true });
          socket.addEventListener("error", () => reject(new Error("ws error")), { once: true });
        });
        this.socket = socket;
        socket.addEventListener("message", (event) => {
          if (this.socket === socket) this.onMessage(String(event.data));
        });
        socket.addEventListener("close", () => {
          if (this.socket !== socket) return;
          this.socket = null;
          this.settlePendingRequests("app-server connection closed");
          this.invalidateServerRequests();
          if (this.state === "online") this.setState("offline", "app-server connection closed");
        });
        const init = await this.request("initialize", {
          clientInfo: { name: "codex_hub_agent", title: this.alias, version: "0.1.0" },
          capabilities: { experimentalApi: true },
        });
        this.version = init?.userAgent ?? null;
        this.codexHome = init?.codexHome ?? null;
        socket.send(JSON.stringify({ method: "initialized", params: {} }));
        this.setState("online", null);
        return;
      } catch (error) {
        this.error = error.message;
        const socket = this.socket;
        this.socket = null;
        this.settlePendingRequests("app-server connection failed");
        this.invalidateServerRequests();
        socket?.close();
        if (!(await this.lifecycle.sleep(700))) {
          throw new Error(`host ${this.alias} is stopping`);
        }
      }
    }
    throw new Error(`cannot connect to ${this.alias} through the forward`);
  }

  setState(state, error) {
    if (this.state === state && this.error === error) return;
    this.state = state;
    this.error = error;
    this.handlers.onHostState(this.alias, state, error);
    log(`host ${this.alias} -> ${state}${error ? ` (${error})` : ""}`);
  }

  request(method, params = {}, timeoutMs = 60_000) {
    if (this.lifecycle.stopped) return Promise.reject(new Error(`host ${this.alias} is stopping`));
    if (!this.socket) return Promise.reject(new Error("host is not connected"));
    if (this.pending.size >= AGENT_RUNTIME_PENDING_LIMIT) {
      return Promise.reject(new Error(`too many pending requests on ${this.alias}`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(new Error(`${method} timed out on ${this.alias}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  onMessage(raw) {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof message.method === "string") {
      if (message.id !== undefined) {
        const { method } = message;
        const params = message.params ?? {};
        for (const [id, request] of this.serverRequests) {
          if (request.nativeId === message.id) this.invalidateServerRequest(id, request);
        }
        const id = randomUUID();
        if (this.serverRequests.size >= AGENT_SERVER_REQUEST_LIMIT) {
          const oldestId = this.serverRequests.keys().next().value;
          const oldest = oldestId === undefined ? null : this.serverRequests.get(oldestId);
          if (oldestId !== undefined && oldest) {
            this.invalidateServerRequest(oldestId, oldest);
          }
        }
        this.serverRequests.set(id, { nativeId: message.id, threadId: params.threadId });
        this.handlers.onServerRequest(this.alias, id, method, params);
      } else if (message.method === "serverRequest/resolved") {
        const { requestId, threadId } = message.params ?? {};
        for (const [id, request] of this.serverRequests) {
          if (request.nativeId === requestId && request.threadId === threadId) {
            this.invalidateServerRequest(id, request);
          }
        }
      } else {
        this.handlers.onNotification(this.alias, message.method, message.params ?? {});
      }
      return;
    }
    const entry = this.pending.get(Number(message.id));
    if (!entry) return;
    this.pending.delete(Number(message.id));
    if (message.error) entry.reject(new Error(message.error.message || "rpc error"));
    else entry.resolve(message.result);
  }

  respond(id, result) {
    const request = this.serverRequests.get(id);
    if (!request || this.lifecycle.stopped || this.socket?.readyState !== WebSocket.OPEN) return;
    this.serverRequests.delete(id);
    const error = result && typeof result === "object" && "error" in result ? result.error : null;
    const nativeId = request.nativeId;
    this.socket.send(JSON.stringify(error ? { id: nativeId, error } : { id: nativeId, result: result ?? null }));
  }

  invalidateServerRequest(id, request) {
    this.serverRequests.delete(id);
    this.handlers.onNotification(this.alias, "serverRequest/resolved", {
      requestId: id, threadId: request.threadId,
    });
  }

  invalidateServerRequests() {
    for (const [id, request] of this.serverRequests) this.invalidateServerRequest(id, request);
  }

  settlePendingRequests(reason) {
    const error = new Error(reason);
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
  }

  async tail(filePath, bytes) {
    const cached = this.tailCache.get(filePath);
    if (cached && Date.now() - cached.at < 8000) return cached.text;
    if (this.local) {
      try {
        const handle = fs.openSync(filePath, "r");
        const size = fs.fstatSync(handle).size;
        const length = Math.min(size, bytes);
        const buffer = Buffer.alloc(length);
        fs.readSync(handle, buffer, 0, length, size - length);
        fs.closeSync(handle);
        const text = buffer.toString("utf8");
        if (text) this.tailCache.set(filePath, { at: Date.now(), text });
        return text;
      } catch {
        return "";
      }
    }
    const quoted = `'${String(filePath).replace(/'/g, `'\\''`)}'`;
    const result = await sshRunAsync(this.alias, `tail -c ${bytes} ${quoted}`, 15_000);
    const text = result.ok ? result.stdout : "";
    if (text) this.tailCache.set(filePath, { at: Date.now(), text });
    return text;
  }

  /** Read from the start of the N-th last turn to EOF (no shell on Windows). */
  async window(filePath, turns) {
    const marker = '"type":"task_started"';
    if (this.local) {
      try {
        const whole = fs.readFileSync(filePath, "utf8");
        let searchFrom = whole.length;
        let boundary = -1;
        for (let found = 0; found < turns; found += 1) {
          const previous = whole.lastIndexOf(marker, searchFrom - 1);
          if (previous < 0) break;
          boundary = previous;
          searchFrom = previous;
        }
        if (boundary >= 0) {
          const lineStart = whole.lastIndexOf("\n", boundary) + 1;
          return whole.slice(lineStart);
        }
        return whole.slice(-2 * 1024 * 1024);
      } catch {
        return "";
      }
    }
    const script =
      `o=$(grep -b '"type":"task_started"' -- "${filePath}" | tail -n ${turns} | head -n 1 | cut -d: -f1); ` +
      `if [ -n "$o" ]; then tail -c +$((o+1)) -- "${filePath}"; else tail -c 2097152 -- "${filePath}"; fi | tail -c 12582912`;
    const result = await sshRunAsync(this.alias, script, 30_000);
    return result.ok ? result.stdout : "";
  }

  stop(reason = "host stopping") {
    this.lifecycle.stop(reason);
    this.settlePendingRequests(reason);
    this.stopTransport(reason);
    this.tailCache.clear();
  }

  async service(spec) {
    if (this.local) return localServiceRequest(spec);
    const script = Buffer.from(SERVICE_PROXY_SCRIPT, "utf8").toString("base64");
    const encoded = Buffer.from(JSON.stringify(spec ?? {}), "utf8").toString("base64");
    const result = await sshRunAsync(
      this.alias,
      `printf %s '${script}' | base64 -d | python3 - '${encoded}'`,
      40_000,
    );
    if (!result.ok) throw new Error(result.stderr.trim() || "remote service request failed");
    return JSON.parse(result.stdout);
  }

  async queueThread(threadId, text) {
    if (!threadId || !String(text ?? "").trim()) {
      return { ok: false, stdout: "", stderr: "message is empty" };
    }
    const codexHome = this.codexHome || process.env.CODEX_HOME || path.join(HOME, ".codex");
    if (this.local) {
      const result = spawnSync(
        resolveLocalCodexBin(),
        ["queue", "--thread", threadId, "--message", String(text), "--resume"],
        {
          timeout: 95_000,
          encoding: "utf8",
          windowsHide: true,
          env: { ...process.env, CODEX_HOME: codexHome },
        },
      );
      return {
        ok: result.status === 0,
        stdout: result.stdout || "",
        stderr: result.stderr || "",
        code: result.status,
      };
    }
    return sshRunAsync(
      this.alias,
      `CODEX_HOME=${shellQuote(codexHome)} ${REMOTE_ENV} ${REMOTE_BIN} queue ` +
        `--thread ${shellQuote(threadId)} --message ${shellQuote(String(text))} --resume`,
      95_000,
    );
  }

  sendServiceSocket(frame) {
    this.handlers.onServiceSocket(frame);
  }

  closeWsTunnel(id, code = 1000, reason = "") {
    const tunnel = this.wsTunnels.get(id);
    if (!tunnel) return;
    this.wsTunnels.delete(id);
    try {
      tunnel.socket.close(code, reason);
    } catch {
      /* already closed */
    }
  }

  wsSend(frame) {
    const tunnel = this.wsTunnels.get(String(frame.id ?? ""));
    if (!tunnel) return;
    const data = Buffer.from(String(frame.data ?? ""), "base64");
    try {
      tunnel.socket.send(frame.binary ? data : data.toString("utf8"));
    } catch {
      /* the close event reports the failure */
    }
  }

  wsClose(frame) {
    this.closeWsTunnel(String(frame.id ?? ""), 1000, String(frame.reason ?? ""));
  }

  async wsOpen(frame) {
    const id = String(frame.id ?? "");
    if (!id || this.wsTunnels.has(id)) return;
    const port = Number(frame.port);
    const path = String(frame.path || "/");
    const protocols = Array.isArray(frame.protocols)
      ? frame.protocols.map(String).filter(Boolean)
      : [];
    let localPort = port;
    try {
      if (!this.local) {
        const cached = this.wsForwards.get(port);
        if (cached && cached.process.exitCode === null) {
          localPort = cached.port;
        } else {
          localPort = nextWsForwardPort++;
          if (nextWsForwardPort > 16000) nextWsForwardPort = 12000;
          const forward = spawn(
            "ssh",
            sshArgs([
              "-N",
              "-C",
              "-o",
              "BatchMode=yes",
              "-o",
              "ExitOnForwardFailure=yes",
              "-o",
              "ServerAliveInterval=20",
              "-L",
              `${localPort}:127.0.0.1:${port}`,
              this.alias,
            ]),
            { stdio: "ignore", windowsHide: true },
          );
          this.wsForwards.set(port, { port: localPort, process: forward });
          forward.on("exit", () => {
            const current = this.wsForwards.get(port);
            if (current?.process === forward) this.wsForwards.delete(port);
          });
          await new Promise((resolve) => setTimeout(resolve, 400));
          if (forward.exitCode !== null) throw new Error("ssh forward failed");
        }
      }
      if (!(await waitForLocalPort(localPort))) {
        throw new Error(`service port ${localPort} did not open`);
      }
      const url = `${frame.scheme === "https" ? "wss" : "ws"}://127.0.0.1:${localPort}${path}`;
      const socket = protocols.length
        ? new WebSocket(url, protocols)
        : new WebSocket(url);
      socket.binaryType = "arraybuffer";
      this.wsTunnels.set(id, { socket });
      const timeout = setTimeout(() => {
        if (!this.wsTunnels.has(id)) return;
        this.sendServiceSocket({
          t: "svcws",
          id,
          op: "error",
          message: "websocket did not open",
        });
        this.closeWsTunnel(id);
      }, 12_000);
      socket.addEventListener("open", () => {
        clearTimeout(timeout);
        this.sendServiceSocket({ t: "svcws", id, op: "open" });
      });
      socket.addEventListener("message", (event) => {
        const data = event.data;
        if (typeof data === "string") {
          this.sendServiceSocket({
            t: "svcws",
            id,
            op: "message",
            data: Buffer.from(data, "utf8").toString("base64"),
            binary: false,
          });
        } else {
          this.sendServiceSocket({
            t: "svcws",
            id,
            op: "message",
            data: Buffer.from(data).toString("base64"),
            binary: true,
          });
        }
      });
      socket.addEventListener("close", (event) => {
        clearTimeout(timeout);
        if (!this.wsTunnels.delete(id)) return;
        this.sendServiceSocket({
          t: "svcws",
          id,
          op: "close",
          code: event.code,
          reason: event.reason || "",
        });
      });
      socket.addEventListener("error", () => {
        clearTimeout(timeout);
        if (!this.wsTunnels.delete(id)) return;
        this.sendServiceSocket({
          t: "svcws",
          id,
          op: "error",
          message: "websocket connection failed",
        });
      });
    } catch (error) {
      this.sendServiceSocket({ t: "svcws", id, op: "error", message: error.message });
    }
  }

  stopTransport(reason = "host stopping") {
    this.settlePendingRequests(reason);
    for (const id of [...this.wsTunnels.keys()]) this.closeWsTunnel(id, 1000, "host stopping");
    for (const entry of this.wsForwards.values()) {
      try {
        entry.process.kill();
      } catch {
        /* ignore */
      }
    }
    this.wsForwards.clear();
    try {
      this.socket?.close();
    } catch {
      /* ignore */
    }
    this.socket = null;
    this.invalidateServerRequests();
    try {
      this.forward?.kill();
    } catch {
      /* ignore */
    }
    this.forward = null;
  }
}

const AGY_ROOT = "/root/.gemini/antigravity-cli";

const AGY_LIST_SCRIPT = `
import datetime, json, os, sys

root = "/root/.gemini/antigravity-cli"
meta_path = os.path.join(root, "cache", "conversation_metadata.json")
try:
    with open(meta_path, encoding="utf8") as handle:
        metadata = json.load(handle)
except Exception:
    metadata = {}

def iso_ms(value):
    if not value or value.startswith("0001-01-01"):
        return 0
    try:
        parsed = datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))
        return int(parsed.timestamp() * 1000)
    except Exception:
        return 0

def clean(value):
    if not isinstance(value, str):
        return ""
    return "".join(ch for ch in value if ch >= " " or ch in "\\n\\t").strip()

def swarm_summary(cid):
    swarm_dir = os.path.join(root, "brain", cid, ".system_generated", "swarm")
    if not os.path.isdir(swarm_dir):
        return None
    title = None
    active = waiting = stopped = killed = total = head_seq = plan_done = plan_total = 0
    updated_at = 0
    try:
        mp = os.path.join(swarm_dir, "members.json")
        if os.path.isfile(mp):
            updated_at = max(updated_at, int(os.path.getmtime(mp) * 1000))
            with open(mp, "rb") as fh:
                mobj = json.loads(fh.read(262144).decode("utf8", "replace"))
            if isinstance(mobj, dict):
                if isinstance(mobj.get("title"), str):
                    title = clean(mobj.get("title"))[:160] or None
                raw_members = mobj.get("members") or {}
                entries = raw_members.values() if isinstance(raw_members, dict) else (raw_members if isinstance(raw_members, list) else [])
                for m in entries:
                    if not isinstance(m, dict):
                        continue
                    total += 1
                    phase = str(m.get("phase") or m.get("desired_state") or "").upper()
                    wake = str(m.get("wake_mode") or "").lower()
                    if m.get("killed") is True or phase == "KILLED":
                        killed += 1
                    elif phase == "STOPPED":
                        stopped += 1
                    elif phase in ("WAITING", "IDLE") or wake in ("mentions", "all", "any", "waiting"):
                        waiting += 1
                    elif phase == "RUNNING":
                        active += 1
        bp = os.path.join(swarm_dir, "board.jsonl")
        if os.path.isfile(bp):
            updated_at = max(updated_at, int(os.path.getmtime(bp) * 1000))
            size = os.path.getsize(bp)
            with open(bp, "rb") as fh:
                if size > 16384:
                    fh.seek(size - 16384)
                for line in reversed(fh.read(16384).decode("utf8", "replace").splitlines()):
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        rec = json.loads(line)
                        if isinstance(rec, dict) and isinstance(rec.get("seq"), int):
                            head_seq = rec["seq"]
                            break
                    except Exception:
                        continue
        pp = os.path.join(swarm_dir, "plan.json")
        if os.path.isfile(pp):
            updated_at = max(updated_at, int(os.path.getmtime(pp) * 1000))
            with open(pp, "rb") as fh:
                pobj = json.loads(fh.read(131072).decode("utf8", "replace"))
            if isinstance(pobj, dict):
                if isinstance(pobj.get("steps"), list):
                    plan_total = len(pobj["steps"])
                    plan_done = sum(1 for s in pobj["steps"] if isinstance(s, dict) and s.get("status") == "done")
                elif isinstance(pobj.get("tasks"), dict):
                    plan_total = len(pobj["tasks"])
    except Exception:
        return None
    if total == 0 and head_seq == 0 and plan_total == 0 and not os.path.isfile(os.path.join(swarm_dir, "swarm.json")):
        return None
    return {
        "hasSwarm": True,
        "title": title,
        "activeCount": active,
        "waitingCount": waiting,
        "stoppedCount": stopped,
        "killedCount": killed,
        "totalMembers": total,
        "boardHeadSeq": head_seq,
        "planDone": plan_done,
        "planTotal": plan_total,
        "updatedAt": updated_at or None,
    }

rows = []
for conversation_id, entry in (metadata.get("conversations") or {}).items():
    summary = entry.get("summary") or {}
    db_path = os.path.join(root, "conversations", conversation_id + ".db")
    try:
        db_mtime = int(os.path.getmtime(db_path) * 1000)
    except Exception:
        db_mtime = 0
    updated = max(iso_ms(entry.get("last_modified_time")), iso_ms(summary.get("UpdatedAt")), db_mtime)
    workspaces = []
    for uri in summary.get("WorkspaceURIs") or []:
        if isinstance(uri, str) and uri.startswith("file://"):
            workspaces.append(uri[7:])
    preview = clean(summary.get("Preview"))
    title = clean(summary.get("Title"))
    if not title:
        title = preview.splitlines()[0].strip()[:120] if preview else ""
    rows.append({
        "id": conversation_id,
        "title": title or "Untitled AGY conversation",
        "preview": preview[:400],
        "workspace": workspaces[0] if workspaces else None,
        "workspaces": workspaces[:4],
        "updatedAt": updated,
        "numSteps": summary.get("NumSteps") or 0,
        "internal": bool(entry.get("is_internal") or summary.get("Internal")),
        "archived": bool(summary.get("Archived") or entry.get("archived")),
        "projectId": summary.get("ProjectID") or None,
        "dbBytes": os.path.getsize(db_path) if os.path.exists(db_path) else 0,
        "swarmSummary": swarm_summary(conversation_id),
    })

rows.sort(key=lambda row: row.get("updatedAt") or 0, reverse=True)
print(json.dumps({"conversations": rows}))
`;

const AGY_HISTORY_SCRIPT = `
import codecs, json, re, sqlite3, subprocess, sys

conversation_id = sys.argv[1]
limit = min(max(int(sys.argv[2]) if len(sys.argv) > 2 else 300, 1), 600)
db_path = "/root/.gemini/antigravity-cli/conversations/" + conversation_id + ".db"

def add(parent, key, value):
    if key in parent:
        if not isinstance(parent[key], list):
            parent[key] = [parent[key]]
        parent[key].append(value)
    else:
        parent[key] = value

def parse_tree(text):
    root = {}
    stack = [(-1, root)]
    for line in text.splitlines():
        match = re.match(r"^(\\s*)(\\d+): (.*)$", line)
        if not match:
            match = re.match(r"^(\\s*)(\\d+) \\{$", line)
            if match:
                match = (match.group(1), match.group(2), "{")
        if not match:
            continue
        if isinstance(match, tuple):
            indent = len(match[0])
            key = int(match[1])
            value = match[2]
        else:
            indent = len(match.group(1))
            key = int(match.group(2))
            value = match.group(3)
        while stack and stack[-1][0] >= indent:
            stack.pop()
        parent = stack[-1][1]
        if value == "{":
            node = {}
            add(parent, key, node)
            stack.append((indent, node))
        elif value.startswith('"'):
            raw = value[1:-1]
            try:
                decoded = codecs.escape_decode(raw.encode("utf8"))[0].decode("utf8", "replace")
            except Exception:
                decoded = raw
            add(parent, key, decoded)
        elif value in ("true", "false"):
            add(parent, key, value == "true")
        else:
            try:
                add(parent, key, int(value, 0))
            except Exception:
                try:
                    add(parent, key, float(value))
                except Exception:
                    add(parent, key, value)
    return root

def first(value, index=0):
    if isinstance(value, list):
        return value[index] if index < len(value) else None
    if index == 0:
        return value
    return None

def as_list(value):
    if value is None:
        return []
    return value if isinstance(value, list) else [value]

def text(value):
    value = first(value)
    return value if isinstance(value, str) else ""

def timestamp(meta):
    node = first(meta) if isinstance(meta, dict) else None
    if not isinstance(node, dict):
        return None
    clock = first(node.get(1))
    if not isinstance(clock, dict):
        return None
    seconds = first(clock.get(1))
    nanos = first(clock.get(2)) or 0
    if not isinstance(seconds, (int, float)):
        return None
    return int(seconds * 1000 + nanos / 1_000_000)

def clip(value, size=60_000):
    if not value:
        return ""
    return value if len(value) <= size else value[:size] + "\\n... truncated"

def item(item_id, kind, body, raw):
    return {"id": item_id, "type": kind, "text": body, "media": [], "raw": raw}

try:
    connection = sqlite3.connect(db_path, timeout=5)
    rows = connection.execute(
        "select idx, step_type, step_payload from steps order by idx desc limit ?", (limit,)
    ).fetchall()
except Exception as error:
    print(json.dumps({"error": str(error), "items": []}))
    sys.exit(0)

turns = []
for idx, step_type, payload in reversed(rows):
    if step_type not in (14, 15, 17, 132):
        continue
    if not payload:
        continue
    decoded = subprocess.run(["protoc", "--decode_raw"], input=payload, capture_output=True)
    if decoded.returncode != 0:
        continue
    try:
        root = parse_tree(decoded.stdout.decode("utf8", "replace"))
    except Exception:
        continue
    meta = first(root.get(5))
    at = timestamp(meta)

    if step_type == 14:
        message = first(root.get(19))
        if not isinstance(message, dict):
            continue
        body = text(message.get(2))
        if not body:
            rendered = first(message.get(3))
            if isinstance(rendered, dict):
                body = text(rendered.get(1))
        if not body:
            continue
        turns.append({
            "id": "agy-turn-" + str(idx),
            "status": "completed",
            "startedAt": at,
            "completedAt": at,
            "items": [item(
                "agy-step-" + str(idx) + "-user",
                "userMessage",
                body,
                {"type": "userMessage", "text": body},
            )],
        })
        continue

    if not turns:
        turns.append({
            "id": "agy-turn-" + str(idx),
            "status": "completed",
            "startedAt": at,
            "completedAt": at,
            "items": [],
        })
    turn = turns[-1]
    if at:
        turn["completedAt"] = at

    if step_type == 15:
        output = first(root.get(20))
        if not isinstance(output, dict):
            continue
        reasoning = text(output.get(3))
        if reasoning:
            turn["items"].append(item(
                "agy-step-" + str(idx) + "-reasoning",
                "reasoning",
                reasoning,
                {"type": "reasoning", "text": reasoning},
            ))
        calls = as_list(output.get(7))
        for call_index, call in enumerate(calls[:12]):
            if not isinstance(call, dict):
                continue
            name = text(call.get(2)) or "tool"
            raw_args = text(call.get(3))
            try:
                arguments = json.loads(raw_args) if raw_args else {}
            except Exception:
                arguments = {}
            summary = arguments.get("toolSummary") or arguments.get("CommandLine") or raw_args
            turn["items"].append(item(
                "agy-step-" + str(idx) + "-tool-" + str(call_index),
                "mcpToolCall",
                name + (" \u00b7 " + str(summary)[:160] if summary else ""),
                {"tool": name, "arguments": arguments, "callId": text(call.get(1))},
            ))
        body = text(output.get(1)) or text(output.get(8))
        if body:
            turn["items"].append(item(
                "agy-step-" + str(idx) + "-agent",
                "agentMessage",
                body,
                {"type": "agentMessage", "text": body},
            ))
        continue

    if step_type == 132:
        result = first(root.get(140))
        if not isinstance(result, dict):
            continue
        fields = {}
        for entry in as_list(result.get(1)):
            entry = first(entry)
            if isinstance(entry, dict):
                fields[text(entry.get(1))] = text(entry.get(2))
        command = fields.get("CommandLine") or fields.get("command") or fields.get("Path") or ""
        output = text(first(result.get(2)).get(1) if isinstance(first(result.get(2)), dict) else None)
        if not command and not output:
            continue
        turn["items"].append(item(
            "agy-step-" + str(idx) + "-result",
            "commandExecution",
            command or "tool output",
            {"command": command, "aggregatedOutput": clip(output), "source": "agy"},
        ))
        continue

    if step_type == 17:
        failure = first(root.get(24))
        if isinstance(failure, dict):
            body = text(failure.get(1)) or text(failure.get(2))
            if body:
                turn["items"].append(item(
                    "agy-step-" + str(idx) + "-error", "error", clip(body, 8000), failure
                ))

for turn in turns:
    turn["items"] = [
        entry for entry in turn["items"]
        if entry.get("text") or entry.get("type") == "agentMessage"
    ]

print(json.dumps({"turns": turns[-200:], "warning": None}))
`;

const AGY_SWARM_SCRIPT = `
import json, os, re, sys

cid = sys.argv[1] if len(sys.argv) > 1 else ""
if not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", cid, re.I):
    print(json.dumps({"error": "invalid conversation id"}))
    sys.exit(0)
since_seq = max(int(sys.argv[2]) if len(sys.argv) > 2 else 0, 0)
limit = min(max(int(sys.argv[3]) if len(sys.argv) > 3 else 50, 1), 100)
include_plan = (sys.argv[4] if len(sys.argv) > 4 else "1") != "0"

root = os.environ.get("CODEX_HUB_AGY_APP_DATA_DIR") or "/root/.gemini/antigravity-cli"
brain_root = os.path.realpath(os.path.join(root, "brain"))
swarm_dir = os.path.realpath(os.path.join(brain_root, cid.lower(), ".system_generated", "swarm"))
if not (swarm_dir.startswith(brain_root + os.sep) and os.path.isdir(swarm_dir)):
    print(json.dumps({"exists": False}))
    sys.exit(0)

def read_bounded(name, max_bytes):
    target = os.path.realpath(os.path.join(swarm_dir, name))
    if not (target.startswith(brain_root + os.sep) and os.path.isfile(target)):
        return None, None, False
    size = os.path.getsize(target)
    mtime = int(os.path.getmtime(target) * 1000)
    with open(target, "rb") as fh:
        data = fh.read(max_bytes)
    return data.decode("utf8", "replace"), mtime, size > max_bytes

swarm_text, swarm_mtime, swarm_trunc = read_bounded("swarm.json", 65536)
members_text, members_mtime, members_trunc = read_bounded("members.json", 524288)
plan_text, plan_mtime, plan_trunc = read_bounded("plan.json", 262144) if include_plan else (None, None, False)

board_path = os.path.realpath(os.path.join(swarm_dir, "board.jsonl"))
board_exists = board_path.startswith(brain_root + os.sep) and os.path.isfile(board_path)
if not (swarm_text is not None or members_text is not None or plan_text is not None or board_exists):
    print(json.dumps({"exists": False}))
    sys.exit(0)

board_mtime = None
board_trunc = False
records = []
if board_exists:
    size = os.path.getsize(board_path)
    board_mtime = int(os.path.getmtime(board_path) * 1000)
    max_tail = 524288
    board_trunc = size > max_tail
    with open(board_path, "rb") as fh:
        if board_trunc:
            fh.seek(size - max_tail)
        text = fh.read(max_tail).decode("utf8", "replace")
    if board_trunc:
        nl = text.find("\\n")
        text = text[nl + 1:] if nl >= 0 else ""
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rec = json.loads(line)
            if isinstance(rec, dict) and isinstance(rec.get("seq"), int):
                records.append(rec)
        except Exception:
            continue

records.sort(key=lambda r: r.get("seq", 0))
head_seq = records[-1]["seq"] if records else 0
member_activity = {}
briefs = {}
mention_re = re.compile(r"(?:^|\\s)@([a-zA-Z0-9][a-zA-Z0-9_-]{0,31})")
for rec in records:
    agent = str(rec.get("agent") or "unknown")
    member_activity[agent] = {"lastSeq": rec["seq"], "lastActiveAt": rec.get("time") or rec.get("timestamp")}
    if rec.get("kind") == "brief" and isinstance(rec.get("text"), str):
        m = mention_re.search(rec["text"])
        if m and m.group(1) not in briefs:
            briefs[m.group(1)] = rec["text"][:280]

matching = [r for r in records if r["seq"] > since_seq] if since_seq > 0 else records
has_more = (since_seq == 0 and board_trunc) or len(matching) > limit
window = matching[-limit:] if since_seq == 0 else matching[:limit]
out_lines = []
for rec in window:
    text_val = rec.get("text") if isinstance(rec.get("text"), str) else ""
    clipped = len(text_val) > 2200
    out_lines.append({
        "seq": rec.get("seq"),
        "agent": rec.get("agent"),
        "kind": rec.get("kind"),
        "text": text_val[:2200] if clipped else text_val,
        "truncated": clipped,
        "time": rec.get("time"),
        "timestamp": rec.get("timestamp"),
    })

warnings = []
if swarm_trunc:
    warnings.append("swarm.json exceeded size cap")
if members_trunc:
    warnings.append("members.json exceeded size cap")
if plan_trunc:
    warnings.append("plan.json exceeded size cap")

print(json.dumps({
    "exists": True,
    "swarmJson": swarm_text,
    "membersJson": members_text,
    "planJson": plan_text,
    "boardLines": out_lines,
    "memberActivity": member_activity,
    "briefs": briefs,
    "headSeq": head_seq,
    "hasMore": has_more,
    "truncatedBoardRead": board_trunc,
    "mtimes": {"swarm": swarm_mtime, "members": members_mtime, "plan": plan_mtime, "board": board_mtime},
    "warnings": warnings,
}))
`;

class AgyRuntime {
  constructor(alias, enabled, handlers) {
    this.alias = alias;
    this.enabled = enabled;
    this.handlers = handlers;
    this.processes = new Map();
    this.listCache = null;
    this.listAt = 0;
  }

  async list() {
    if (this.listCache && Date.now() - this.listAt < 15_000) return this.listCache;
    const result = await sshScriptAsync(this.alias, AGY_LIST_SCRIPT, [], 25_000);
    if (!result.ok) throw new Error(result.stderr.trim() || "cannot read AGY conversations");
    let parsed;
    try {
      parsed = JSON.parse(result.stdout.trim());
    } catch {
      throw new Error("AGY metadata is not readable");
    }
    const conversations = Array.isArray(parsed.conversations) ? parsed.conversations : [];
    for (const row of conversations) {
      const live = this.processes.get(String(row.id));
      row.running = Boolean(live?.running);
    }
    this.listCache = { conversations };
    this.listAt = Date.now();
    return this.listCache;
  }

  async history(conversationId, limit = 300) {
    if (!CONVERSATION_ID.test(conversationId)) throw new Error("invalid conversation id");
    const result = await sshScriptAsync(
      this.alias,
      AGY_HISTORY_SCRIPT,
      [conversationId, String(limit)],
      45_000,
    );
    if (!result.ok) throw new Error(result.stderr.trim() || "cannot read AGY history");
    let parsed;
    try {
      parsed = JSON.parse(result.stdout.trim());
    } catch {
      throw new Error("AGY history is not readable");
    }
    if (parsed.error) throw new Error(parsed.error);
    return { turns: Array.isArray(parsed.turns) ? parsed.turns : [], warning: parsed.warning ?? null };
  }

  async swarm(conversationId, options = {}) {
    if (!CONVERSATION_ID.test(conversationId)) throw new Error("invalid conversation id");
    const sinceSeq = Math.max(0, Math.floor(Number(options.sinceSeq ?? 0) || 0));
    const limit = Math.min(Math.max(1, Math.floor(Number(options.limit ?? 50) || 50)), 100);
    const includePlan = options.includePlan !== false ? "1" : "0";
    const result = await sshScriptAsync(
      this.alias,
      AGY_SWARM_SCRIPT,
      [conversationId, String(sinceSeq), String(limit), includePlan],
      15_000,
    );
    if (!result.ok) throw new Error(result.stderr.trim() || "cannot read AGY swarm state");
    let parsed;
    try {
      parsed = JSON.parse(result.stdout.trim());
    } catch {
      throw new Error("AGY swarm state is not readable");
    }
    if (parsed.error) throw new Error(parsed.error);
    return parsed;
  }

  async start(conversationId, cwd) {
    if (!CONVERSATION_ID.test(conversationId)) throw new Error("invalid conversation id");
    const existing = this.processes.get(conversationId);
    if (existing?.running) return { started: true, reused: true, cwd: existing.cwd };

    const directory =
      typeof cwd === "string" && /^\/[A-Za-z0-9._:\/-]{1,300}$/.test(cwd)
        ? cwd.replace(/'/g, "")
        : "$HOME";
    const remote =
      `cd '${directory}' 2>/dev/null || cd "$HOME"; ` +
      `echo $$ > /tmp/codex-hub-agy-${conversationId}.pid; ` +
      `exec ${AGY_BIN} --conversation ${conversationId}` +
      ` --input-format stream-json --output-format stream-json`;
    const child = spawn(
      "ssh",
      ["-T", "-C", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--", this.alias, remote],
      { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    );
    const entry = { child, running: true, cwd: directory, startedAt: Date.now(), stdoutBuffer: "" };
    this.processes.set(conversationId, entry);

    const emit = (event) =>
      this.handlers.onAgyEvent(this.alias, conversationId, event);

    entry.child.stdout.setEncoding("utf8");
    entry.child.stdout.on("data", (chunk) => {
      entry.stdoutBuffer += String(chunk);
      let boundary = entry.stdoutBuffer.indexOf("\n");
      while (boundary >= 0) {
        const line = entry.stdoutBuffer.slice(0, boundary).trim();
        entry.stdoutBuffer = entry.stdoutBuffer.slice(boundary + 1);
        boundary = entry.stdoutBuffer.indexOf("\n");
        if (!line) continue;
        try {
          emit(JSON.parse(line));
        } catch {
          /* agy occasionally writes a non-JSON progress line */
        }
      }
      if (entry.stdoutBuffer.length > 1_000_000) entry.stdoutBuffer = "";
    });
    entry.child.stderr.setEncoding("utf8");
    let stderr = "";
    entry.child.stderr.on("data", (chunk) => {
      if (stderr.length < 8000) stderr += String(chunk);
    });
    entry.child.on("close", (code, signal) => {
      entry.running = false;
      if (this.processes.get(conversationId) === entry) this.processes.delete(conversationId);
      emit({
        event: "exit",
        exit: { code: code ?? null, signal: signal ?? null, stderr: stderr.slice(-4000) },
      });
    });
    entry.child.on("error", (error) => {
      entry.running = false;
      if (this.processes.get(conversationId) === entry) this.processes.delete(conversationId);
      emit({ event: "exit", exit: { error: error.message } });
    });
    return { started: true, reused: false, cwd: directory };
  }

  async send(conversationId, content) {
    if (!CONVERSATION_ID.test(conversationId)) throw new Error("invalid conversation id");
    const entry = this.processes.get(conversationId);
    if (!entry?.running) throw new Error("AGY stream is not running");
    if (!content || content.length > 20_000) throw new Error("message is empty or too long");
    entry.child.stdin.write(
      JSON.stringify({ event: "user", message: { content } }) + "\n",
      "utf8",
    );
    return { ok: true };
  }

  async interrupt(conversationId) {
    if (!CONVERSATION_ID.test(conversationId)) throw new Error("invalid conversation id");
    const entry = this.processes.get(conversationId);
    const pidPath = `/tmp/codex-hub-agy-${conversationId}.pid`;
    const script =
      `p=${pidPath}; if [ -f "$p" ]; then pid=$(cat "$p"); ` +
      `if [ -n "$pid" ] && [ -r "/proc/$pid/cmdline" ] && ` +
      `tr '\\0' ' ' < "/proc/$pid/cmdline" | grep -q "agy --conversation ${conversationId}"; ` +
      `then kill -TERM "$pid" 2>/dev/null; fi; rm -f "$p"; fi`;
    await sshRunAsync(this.alias, script, 10_000);
    if (!entry) return { ok: false, detail: "AGY stream is not running" };
    entry.running = false;
    this.processes.delete(conversationId);
    try {
      entry.child.kill();
    } catch {
      /* ignore */
    }
    return { ok: true };
  }

  stopAll() {
    for (const [conversationId, entry] of this.processes) {
      entry.running = false;
      this.processes.delete(conversationId);
      try {
        entry.child.kill();
      } catch {
        /* ignore */
      }
    }
  }
}

class Agent {
  constructor(config) {
    this.config = config;
    this.hubBase = config.hubUrl;
    this.relay = null;
    this.hosts = new Map();
    this.events = [];
    this.polling = 0;
    this.flushing = 0;
    this.lastHelloAt = 0;
    this.lastPollError = 0;
    this.hostIds = new Map();
    this.lifecycle = new LifecycleController();
    this.fetchControllers = new Set();
    this.activeExecs = new Map();
    this.stopping = false;
    this.relayStarting = false;
    this.instanceId =
      process.env.CODEX_HUB_AGENT_INSTANCE_ID?.trim() || randomUUID();
  }

  async start() {
    this.lifecycle.start();
    this.stopping = false;
    log(`agent starting for ${this.config.hosts.join(", ")} -> ${this.config.hubUrl}`);
    await this.startHubRelay();
    await this.connectHosts();
    this.lastHelloAt = 0;
    this.startLoops();
    this.monitorOnce();
    this.lifecycle.interval(() => this.monitorOnce(), 60_000);
    if (this.config.hubSshAlias) {
      this.lifecycle.interval(() => {
        if (!this.relay && !this.relayStarting) void this.startHubRelay();
      }, 20_000);
    }
  }

  async connectHosts() {
    if (this.stopping) return;
    const handlers = {
      onHostState: (alias, state, error) => this.send({ t: "host", alias, state, error }),
      onServiceSocket: (frame) => this.send(frame),
      onNotification: (alias, method, params) => {
        const hostId = this.hostIds.get(alias);
        if (hostId) this.send({ t: "notify", hostId, method, params });
      },
      onServerRequest: (alias, id, method, params) => {
        const hostId = this.hostIds.get(alias);
        if (hostId) this.send({ t: "srvReq", hostId, id, method, params, requestScope: "connection" });
      },
      onAgyEvent: (alias, conversationId, event) => {
        const hostId = this.hostIds.get(alias);
        if (hostId) this.send({ t: "agyEvent", hostId, conversationId, event });
      },
    };
    const starts = [];
    this.config.hosts.forEach((alias, index) => {
      const remotePort = this.config.basePort + index;
      const runtime = new HostRuntime(
        alias,
        remotePort,
        remotePort + 1000,
        handlers,
        alias.toLowerCase() === "local",
      );
      runtime.label =
        this.config.labels[alias] || (alias.toLowerCase() === "local" ? "This machine" : alias);
      if (this.config.agyHosts.includes(alias)) {
        runtime.agy = new AgyRuntime(alias, true, handlers);
      }
      this.hosts.set(alias, runtime);
      starts.push(
        runtime
          .start()
          .catch((error) => {
            runtime.setState("offline", error.message);
            log(`host ${alias} failed: ${error.message}`);
          }),
      );
    });
    await Promise.all(starts);
  }

  monitorOnce() {
    if (this.stopping) return;
    if (this.config.hubSshAlias && !this.relay) void this.startHubRelay();
    for (const runtime of this.hosts.values()) {
      if (runtime.state === "online") continue;
      runtime
        .start()
        .catch((error) => runtime.setState("offline", error.message));
    }
  }

  async startHubRelay() {
    if (this.stopping || this.relayStarting) return;
    const alias = this.config.hubSshAlias;
    if (!alias) {
      this.hubBase = this.config.hubUrl;
      return;
    }
    this.relayStarting = true;
    const port = this.config.hubRelayPort;
    const remotePort = this.config.hubPort;
    this.stopHubRelay();
    this.hubBase = `http://127.0.0.1:${port}`;
    const relay = spawn(
      "ssh",
      sshArgs([
        "-N",
        "-o",
        "BatchMode=yes",
        "-o",
        "ExitOnForwardFailure=yes",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=3",
        "-L",
        `127.0.0.1:${port}:127.0.0.1:${remotePort}`,
        alias,
      ]),
      { stdio: "ignore", windowsHide: true },
    );
    this.relay = relay;
    relay.on("exit", (code) => {
      log(`hub relay exited (${code ?? "signal"})`);
      if (this.relay === relay) this.relay = null;
    });
    try {
      if (!(await this.lifecycle.sleep(1200))) return;
      const response = await this.fetchWithTimeout(`${this.hubBase}/api/health`, {}, 6_000);
      log(
        `hub relay ${response.ok ? "ready" : `status ${response.status}`} via ${alias} ` +
          `(${this.hubBase} -> 127.0.0.1:${remotePort})`,
      );
    } catch (error) {
      log(`hub relay not ready: ${error.message}`);
    } finally {
      this.relayStarting = false;
    }
  }

  stopHubRelay() {
    try {
      this.relay?.kill();
    } catch {
      /* ignore */
    }
    this.relay = null;
  }

  send(frame) {
    if (this.stopping) return;
    if (this.events.length > 500) this.events.shift();
    this.events.push(frame);
  }

  hello() {
    this.lastHelloAt = Date.now();
    this.send({
      t: "hello",
      instanceId: this.instanceId,
      hosts: [...this.hosts.values()].map((runtime) => ({
        alias: runtime.alias,
        label: runtime.label,
        codexHome: runtime.codexHome,
        version: runtime.version,
        platform: runtime.platform,
        state: runtime.state,
        error: runtime.error,
        providers: runtime.agy?.enabled ? ["codex", "agy"] : ["codex"],
        requestScope: "connection",
      })),
    });
  }

  async flush() {
    if (this.stopping || this.flushing >= 2 || !this.events.length) return;
    this.flushing += 1;
    const frames = this.events.splice(0, 100);
    try {
      const raw = Buffer.from(JSON.stringify({ frames }), "utf8");
      const gzipped = raw.length > 16_000;
      const response = await this.fetchWithTimeout(`${this.hubBase}/api/agent/events`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.config.token}`,
          "x-sovrel-agent-instance": this.instanceId,
          "content-type": "application/json",
          ...(gzipped ? { "content-encoding": "gzip" } : {}),
        },
        body: gzipped ? zlib.gzipSync(raw) : raw,
      }, 30_000);
      if (!response.ok) {
        const text = await response.text();
        log(`events rejected ${response.status}: ${text.slice(0, 200)}`);
        if (!this.stopping) this.events.unshift(...frames);
      }
    } catch (error) {
      log(`events failed: ${error.message}`);
      if (!this.stopping) this.events.unshift(...frames);
    } finally {
      this.flushing -= 1;
    }
  }

  async poll() {
    // A stalled Cloudflare POST must not hold every queued command until it
    // times out. The hub drains its queue atomically, so a second poll returns
    // other frames rather than duplicating work.
    if (this.stopping || this.polling >= 2) return;
    this.polling += 1;
    const startedAt = Date.now();
    try {
      const response = await this.fetchWithTimeout(`${this.hubBase}/api/agent/poll`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.config.token}`,
          "x-sovrel-agent-instance": this.instanceId,
        },
      }, 15_000);
      if (response.ok) {
        const body = await response.json();
        if (!this.stopping) {
          for (const frame of body.frames ?? []) this.onHubFrame(frame);
          if (body.needHello === true || Date.now() - this.lastHelloAt > 30_000) this.hello();
        }
        if (!this.lastPollOk || Date.now() - this.lastPollOk > 60_000) {
          this.lastPollOk = Date.now();
          log(`hub poll ok, ${body.frames?.length ?? 0} frames`);
        }
      }
    } catch (error) {
      if (!this.lastPollError || Date.now() - this.lastPollError > 30_000) {
        log(`poll failed: ${error.message}`);
        this.lastPollError = Date.now();
      }
    } finally {
      this.polling -= 1;
      const elapsed = Date.now() - startedAt;
      if (elapsed > 2500 && (!this.lastSlowPoll || Date.now() - this.lastSlowPoll > 10_000)) {
        this.lastSlowPoll = Date.now();
        log(`slow poll ${elapsed}ms`);
      }
    }
  }

  startLoops() {
    // Independent timers: a slow event POST must not delay new commands, and a
    // slow poll must not stack outbound events.
    this.poll();
    this.flush();
    this.lifecycle.interval(() => void this.poll(), 250);
    this.lifecycle.interval(() => void this.flush(), 250);
  }

  onHubFrame(frame) {
    if (this.stopping) return;
    const type = String(frame.t ?? "");
    if (type === "welcome") {
      this.send({
        t: "hello",
        instanceId: this.instanceId,
        hosts: [...this.hosts.values()].map((runtime) => ({
          alias: runtime.alias,
          label: runtime.label,
          codexHome: runtime.codexHome,
          version: runtime.version,
          platform: runtime.platform,
          state: runtime.state,
          error: runtime.error,
          providers: runtime.agy?.enabled ? ["codex", "agy"] : ["codex"],
        })),
      });
      return;
    }
    if (type === "ping") {
      this.send({ t: "pong", at: frame.at });
      return;
    }
    if (type === "ready") {
      const ids = Array.isArray(frame.hosts) ? frame.hosts.map(String) : [];
      [...this.hosts.keys()].forEach((alias, index) => this.hostIds.set(alias, ids[index] ?? ""));
      for (const runtime of this.hosts.values()) {
        this.send({
          t: "host",
          alias: runtime.alias,
          state: runtime.state,
          error: runtime.error,
        });
      }
      return;
    }
    if (type === "rpc") {
      const hostId = String(frame.hostId ?? "");
      const alias = this.aliasFor(hostId);
      const runtime = alias ? this.hosts.get(alias) : null;
      if (!runtime) {
        this.send({
          t: "rpcResult",
          hostId,
          id: frame.id,
          error: { message: "host is not connected to this agent" },
        });
        return;
      }
      const startedAt = Date.now();
      runtime
        .request(String(frame.method), frame.params ?? {}, Number(frame.timeoutMs || 60_000))
        .then((result) => {
          const ms = Date.now() - startedAt;
          if (ms > 1000) log(`rpc ${alias} ${frame.method} ${ms}ms id=${frame.id}`);
          this.send({ t: "rpcResult", hostId, id: frame.id, result });
        })
        .catch((error) =>
          this.send({ t: "rpcResult", hostId, id: frame.id, error: { message: error.message } }),
        );
      return;
    }
    if (type === "srvResp") {
      const hostId = String(frame.hostId ?? "");
      const alias = this.aliasFor(hostId);
      const runtime = alias ? this.hosts.get(alias) : null;
      runtime?.respond(frame.id, frame.result);
      return;
    }
    if (type === "tail") {
      const hostId = String(frame.hostId ?? "");
      const alias = this.aliasFor(hostId);
      const runtime = alias ? this.hosts.get(alias) : null;
      const startedAt = Date.now();
      const pending = runtime
        ? runtime.tail(String(frame.path ?? ""), Number(frame.bytes || 0))
        : Promise.resolve("");
      pending.then((text) => {
        const ms = Date.now() - startedAt;
        if (ms > 1000) log(`tail ${alias} ${ms}ms bytes=${text.length}`);
        this.send({ t: "tailResult", id: frame.id, text });
      });
      return;
    }
    if (type === "window") {
      const hostId = String(frame.hostId ?? "");
      const alias = this.aliasFor(hostId);
      const runtime = alias ? this.hosts.get(alias) : null;
      const startedAt = Date.now();
      const pending = runtime
        ? runtime.window(String(frame.path ?? ""), Number(frame.turns || 3))
        : Promise.resolve("");
      pending.then((text) => {
        const ms = Date.now() - startedAt;
        if (ms > 1000) log(`window ${alias} ${ms}ms bytes=${text.length}`);
        this.send({ t: "windowResult", id: frame.id, text });
      });
      return;
    }
    if (type === "agy") {
      const hostId = String(frame.hostId ?? "");
      const alias = this.aliasFor(hostId);
      const runtime = alias ? this.hosts.get(alias) : null;
      const agy = runtime?.agy;
      const id = frame.id;
      if (!agy?.enabled) {
        this.send({
          t: "agyResult",
          hostId,
          id,
          error: { message: "AGY is not enabled for this host" },
        });
        return;
      }
      const op = String(frame.op ?? "");
      const conversationId = String(frame.conversationId ?? "");
      const startedAt = Date.now();
      const run = async () => {
        if (op === "list") return await agy.list();
        if (op === "history") {
          return await agy.history(conversationId, Number(frame.limit || 300));
        }
        if (op === "swarm") {
          return await agy.swarm(conversationId, {
            sinceSeq: frame.sinceSeq,
            limit: frame.limit,
            includePlan: frame.includePlan,
          });
        }
        if (op === "start") {
          return await agy.start(conversationId, String(frame.cwd ?? ""));
        }
        if (op === "send") return await agy.send(conversationId, String(frame.text ?? ""));
        if (op === "interrupt") return await agy.interrupt(conversationId);
        if (op === "stop") {
          await agy.interrupt(conversationId);
          return { ok: true };
        }
        throw new Error(`unknown agy operation: ${op}`);
      };
      run()
        .then((result) => {
          const ms = Date.now() - startedAt;
          if (ms > 1000) log(`agy ${alias} ${op} ${ms}ms`);
          if (op === "history") {
            const turns = Array.isArray(result?.turns) ? result.turns : [];
            log(
              `agy history ${alias} ${conversationId.slice(0, 8)} turns=${turns.length} ` +
                `items=${turns.reduce((total, turn) => total + (turn.items?.length ?? 0), 0)}`,
            );
          }
          this.send({ t: "agyResult", hostId, id, result });
        })
        .catch((error) =>
          this.send({ t: "agyResult", hostId, id, error: { message: error.message } }),
        );
      return;
    }
    if (type === "execCancel") {
      const key = String(frame.id ?? "");
      const hostId = String(frame.hostId ?? "");
      const active = this.activeExecs.get(key);
      if (active && active.hostId === hostId) {
        active.cancelRequested = true;
        active.controller.abort();
      } else {
        this.send({
          t: "execCancelAck",
          hostId,
          id: frame.id,
          terminated: false,
          reason: "exec_not_active",
          processHandle: null,
        });
      }
      return;
    }
    if (type === "exec") {
      const hostId = String(frame.hostId ?? "");
      const alias = this.aliasFor(hostId);
      const runtime = alias ? this.hosts.get(alias) : null;
      if (!runtime || !runtime.local) {
        this.send({
          t: "execResult",
          id: frame.id,
          error: "local exec is only available on this machine",
        });
        return;
      }
      const key = String(frame.id ?? "");
      const controller = new AbortController();
      this.activeExecs.set(key, { hostId, controller, cancelRequested: false });
      runLocalCommand(String(frame.command ?? ""), String(frame.cwd ?? ""), controller.signal)
        .then((result) => {
          const active = this.activeExecs.get(key);
          if (active?.cancelRequested) {
            const terminated =
              result.terminated === true ||
              (!result.cancelled && Number(result.exitCode) >= 0);
            this.send({
              t: "execCancelAck",
              hostId,
              id: frame.id,
              terminated,
              reason: terminated
                ? result.reason || "terminated"
                : result.reason || result.stderr || "termination_unconfirmed",
              processHandle: result.processHandle ?? null,
            });
          } else {
            this.send({ t: "execResult", id: frame.id, result });
          }
        })
        .catch((error) => {
          const active = this.activeExecs.get(key);
          if (active?.cancelRequested) {
            this.send({
              t: "execCancelAck",
              hostId,
              id: frame.id,
              terminated: false,
              reason: error.message || "termination_unconfirmed",
              processHandle: null,
            });
          } else {
            this.send({ t: "execResult", id: frame.id, error: error.message });
          }
        })
        .finally(() => this.activeExecs.delete(key));
      return;
    }
    if (type === "service") {
      const hostId = String(frame.hostId ?? "");
      const alias = this.aliasFor(hostId);
      const runtime = alias ? this.hosts.get(alias) : null;
      if (!runtime) {
        this.send({ t: "serviceResult", id: frame.id, error: { message: "host is not connected" } });
        return;
      }
      runtime
        .service(frame.spec ?? {})
        .then((result) => this.send({ t: "serviceResult", id: frame.id, result }))
        .catch((error) =>
          this.send({ t: "serviceResult", id: frame.id, error: { message: error.message } }),
        );
      return;
    }
    if (type === "svcws") {
      const hostId = String(frame.hostId ?? "");
      const alias = this.aliasFor(hostId);
      const runtime = alias ? this.hosts.get(alias) : null;
      if (!runtime) {
        this.send({
          t: "svcws",
          id: frame.id,
          op: "error",
          message: "host is not connected",
        });
        return;
      }
      if (frame.op === "open") void runtime.wsOpen(frame);
      else if (frame.op === "send") runtime.wsSend(frame);
      else if (frame.op === "close") runtime.wsClose(frame);
      return;
    }
    if (type === "queue") {
      const hostId = String(frame.hostId ?? "");
      const alias = this.aliasFor(hostId);
      const runtime = alias ? this.hosts.get(alias) : null;
      if (!runtime) {
        this.send({
          t: "queueResult",
          id: frame.id,
          hostId,
          result: { ok: false, stderr: "host is not connected" },
        });
        return;
      }
      runtime
        .queueThread(String(frame.threadId ?? ""), String(frame.text ?? ""))
        .then((result) => this.send({ t: "queueResult", id: frame.id, hostId, result }))
        .catch((error) =>
          this.send({
            t: "queueResult",
            id: frame.id,
            hostId,
            result: { ok: false, stderr: error.message },
          }),
        );
      return;
    }
  }

  aliasFor(hostId) {
    for (const [alias, id] of this.hostIds) {
      if (id === hostId) return alias;
    }
    return null;
  }

  async fetchWithTimeout(url, options, timeoutMs) {
    if (this.stopping) throw new Error("agent is stopping");
    const controller = new AbortController();
    this.fetchControllers.add(controller);
    try {
      return await fetch(url, {
        ...options,
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]),
      });
    } finally {
      this.fetchControllers.delete(controller);
    }
  }

  async stop(reason = "shutdown", timeoutMs = 5_000) {
    if (this.stopping) return;
    this.stopping = true;
    this.lifecycle.stop(reason);
    for (const controller of this.fetchControllers) {
      try {
        controller.abort();
      } catch {
        /* ignore */
      }
    }
    this.fetchControllers.clear();
    for (const active of this.activeExecs.values()) {
      try {
        active.controller.abort();
      } catch {
        /* ignore */
      }
    }
    this.activeExecs.clear();
    await this.notifyDisconnect(reason);
    this.stopHubRelay();
    for (const runtime of this.hosts.values()) {
      runtime.stop(reason);
      runtime.agy?.stopAll();
    }
    stopLocalServers();
    this.events.length = 0;
    const deadline = Date.now() + timeoutMs;
    while ((this.polling > 0 || this.flushing > 0) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    log(`agent stopped (${reason}) timers=${this.lifecycle.activeTimerCount}`);
  }

  async notifyDisconnect(reason) {
    // An HTTP-poll Agent has no socket close event. This explicit frame is the
    // bounded disconnect signal that lets the Hub settle pending RPCs now
    // instead of waiting for the heartbeat timeout.
    try {
      await fetch(`${this.hubBase}/api/agent/events`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.config.token}`,
          "x-sovrel-agent-instance": this.instanceId,
          "content-type": "application/json",
        },
        body: JSON.stringify({ frames: [{ t: "bye", reason, at: Date.now() }] }),
        signal: AbortSignal.timeout(2_500),
      });
    } catch (error) {
      log(`disconnect frame failed: ${error.message}`);
    }
  }
}

async function main() {
  const config = loadConfig();
  const agent = new Agent(config);
  await agent.start();

  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      void agent.stop(signal).finally(() => process.exit(0));
    });
  }
  if (process.env.CODEX_HUB_AGENT_STDIN_CONTROL === "shutdown") {
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      if (String(chunk).split(/\r?\n/).some((line) => line.trim() === "shutdown")) {
        void agent.stop("stdin").finally(() => process.exit(0));
      }
    });
  }
}

export {
  Agent,
  HostRuntime,
  LifecycleController,
  runLocalCommand,
  runTaskkillTree,
  terminateChildTree,
};

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  await main();
}
