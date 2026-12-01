import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";

import {
  startWslSshdFixture,
  stopWslSshdFixture,
} from "./fixtures/ssh-service/wsl-sshd-fixture.mjs";

const repo = path.resolve(import.meta.dirname, "..");
const root = await fs.mkdtemp(path.join(os.tmpdir(), "aiaw-claude-ssh-smoke-"));
const dataDir = path.join(root, "hub-data");
const nativeId = "ssh-smoke-session";
const children = [];
let hub;
let hubOutput = "";
let cookie = "";
let terminalOutput = "";
const frames = [];
let fixture;
let remoteRoot = "";

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function runWsl(script, { distro, user }) {
  const encoded = Buffer.from(script).toString("base64");
  try {
    return execFileSync("wsl.exe", [
      "-d", distro,
      ...(user ? ["-u", user] : []),
      "--", "bash", "-c",
      `printf '%s' ${encoded} | base64 -d | bash`,
    ], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      timeout: 30_000,
    }).replaceAll("\u0000", "").trim();
  } catch (error) {
    throw new Error(`WSL command failed: ${error?.stderr || error?.message || "unknown"}`);
  }
}

function fixtureSshArgs(state, script, tty = false) {
  return [
    "-F", state.emptySshConfigPath,
    tty ? "-tt" : "-T",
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
    "--", `${state.sshUser}@127.0.0.1`, "sh", "-c", shellQuote(script),
  ];
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function waitFor(read, label, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    if (hub?.exitCode !== null) throw new Error(`Gateway exited during ${label}:\n${hubOutput}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${label}; output=${JSON.stringify(terminalOutput)} frames=${JSON.stringify(frames)}`);
}

async function call(base, route, options = {}) {
  const response = await fetch(`${base}${route}`, {
    ...options,
    headers: {
      ...(options.body ? { "content-type": "application/json" } : {}),
      ...(cookie ? { cookie } : {}),
      ...(options.headers ?? {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const setCookie = response.headers.getSetCookie?.().find((value) => value.startsWith("ch_session="));
  if (setCookie) cookie = setCookie.split(";")[0];
  const text = await response.text();
  let body = text;
  try {
    body = JSON.parse(text);
  } catch {
    // Keep plain text for diagnostics.
  }
  assert.ok(response.ok, `${options.method ?? "GET"} ${route}: ${response.status} ${JSON.stringify(body)}`);
  return body;
}

function terminalUrl(base, hostId, sessionId, terminalId) {
  const url = new URL(`/api/hosts/${hostId}/sessions/${encodeURIComponent(sessionId)}/terminal/socket`, base);
  url.searchParams.set("terminalId", terminalId);
  url.protocol = "ws:";
  return url;
}

async function attach(base, hostId, sessionId, terminalId) {
  const socket = new WebSocket(terminalUrl(base, hostId, sessionId, terminalId), { headers: { cookie } });
  socket.on("message", (data) => {
    const frame = JSON.parse(data.toString());
    frames.push(frame);
    if (frame.type === "output") terminalOutput = (terminalOutput + frame.data).slice(-64_000);
  });
  await once(socket, "open");
  await waitFor(() => frames.some((frame) => frame.type === "ready" && frame.terminalId === terminalId), "terminal ready");
  return socket;
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  child.kill();
  await Promise.race([once(child, "close"), new Promise((resolve) => setTimeout(resolve, 2_000))]);
}

function remoteProcessLines() {
  return runWsl("ps -eo pid=,args=", { distro: fixture.distro, user: fixture.sshUser })
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.includes(`${remoteRoot}/bin/claude-fixture`) && line.includes(`--resume ${nativeId}`));
}

async function waitForRemoteExit(label) {
  await waitFor(
    () => remoteProcessLines().length === 0,
    label,
    10_000,
  );
}

function localSshClientPids(port) {
  const output = execFileSync("powershell.exe", [
    "-NoProfile",
    "-Command",
    "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'ssh.exe' -or $_.Name -eq 'ssh' } | ForEach-Object { \"$($_.ProcessId)`t$($_.CommandLine)\" }",
  ], { encoding: "utf8", windowsHide: true });
  // Remote command lines contain embedded newlines; split only before a new
  // "<pid>\t" record instead of on every newline.
  const lines = output
    .split(/\r?\n(?=\d+\t)/)
    .map((line) => line.trim())
    .filter(Boolean);
  const pids = lines
    .filter((line) => line.includes(`-p ${port}`)
      && line.includes("--resume")
      && line.includes(nativeId)
      && line.includes("aiaw-claude-pty-"))
    .map((line) => Number(line.slice(0, line.search(/\s/))));
  if (pids.length === 0) {
    console.error(`No Gateway ssh client matched port ${port}; ssh processes: ${JSON.stringify(lines)}`);
  }
  return pids;
}

try {
  await fs.mkdir(dataDir, { recursive: true });
  fixture = await startWslSshdFixture({
    runId: randomBytes(8).toString("hex"),
    allowTcpForwarding: false,
  });
  remoteRoot = `/tmp/aiaw-claude-ssh-pty-${randomBytes(8).toString("hex")}`;
  const remoteBin = `${remoteRoot}/bin/claude-fixture`;
  const remoteWorkspace = `${remoteRoot}/workspace`;
  const remoteClaudeHome = `${remoteRoot}/claude-home`;
  const transcriptPath = `${remoteClaudeHome}/projects/fixture-project/${nativeId}.jsonl`;

  const fixtureScript = `#!/usr/bin/env python3
import json, os, sys, time

args = sys.argv[1:]
native = args[1] if len(args) == 2 and args[0] == "--resume" else ""
config = os.environ.get("CLAUDE_CONFIG_DIR") or ""
if not native or not config:
    sys.stderr.write("fixture requires --resume <nativeId> and CLAUDE_CONFIG_DIR\\n")
    sys.exit(2)
cwd = os.getcwd()
project = os.path.join(config, "projects", "fixture-project")
os.makedirs(project, exist_ok=True, mode=0o700)
transcript = os.path.join(project, native + ".jsonl")
if not os.path.exists(transcript):
    with open(transcript, "w", encoding="utf-8") as out:
        out.write(json.dumps({"type": "user", "uuid": "fixture-seed", "timestamp": "2026-12-02T00:00:00.000Z", "cwd": cwd, "message": {"role": "user", "content": [{"type": "text", "text": "seed"}]}}) + "\\n")
with open(os.path.join(config, "pty.pid"), "w", encoding="utf-8") as out:
    out.write(str(os.getpid()))
with open(os.path.join(config, "pty.cwd"), "w", encoding="utf-8") as out:
    out.write(cwd)
leaked = [key for key in ("ANTHROPIC_API_KEY", "CODEX_HUB_SECRET", "CODEX_HUB_CLAUDE_BIN") if os.environ.get(key)]
with open(os.path.join(config, "pty.env"), "w", encoding="utf-8") as out:
    out.write("\\n".join(leaked))
print("CLAUDE_FIXTURE_READY " + native, flush=True)
for line in sys.stdin:
    prompt = line.strip()
    if not prompt:
        continue
    now = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime())
    with open(transcript, "a", encoding="utf-8") as out:
        out.write(json.dumps({"type": "user", "uuid": "fixture-user-" + str(time.time()), "timestamp": now, "cwd": cwd, "message": {"role": "user", "content": [{"type": "text", "text": prompt}]}}) + "\\n")
        out.write(json.dumps({"type": "assistant", "uuid": "fixture-assistant-" + str(time.time()), "timestamp": now, "cwd": cwd, "message": {"role": "assistant", "content": [{"type": "text", "text": "fixture:" + prompt}]}}) + "\\n")
    print("CLAUDE_FIXTURE_REPLY fixture:" + prompt, flush=True)
`;

  const transcript = JSON.stringify({
    type: "user",
    uuid: "fixture-seed",
    timestamp: "2026-12-02T00:00:00.000Z",
    cwd: remoteWorkspace,
    message: { role: "user", content: [{ type: "text", text: "seed" }] },
  }) + "\n";

  const setup = [
    "set -euo pipefail",
    `root=${shellQuote(remoteRoot)}`,
    `case "$root" in /tmp/aiaw-claude-ssh-pty-[a-f0-9]*) ;; *) echo "unsafe fixture root" >&2; exit 64 ;; esac`,
    'test ! -e "$root" || { echo "fixture root exists" >&2; exit 65; }',
    'install -d -m 0700 "$root" "$root/workspace" "$root/claude-home/projects/fixture-project" "$root/bin"',
    `printf '%s' ${shellQuote(Buffer.from(fixtureScript).toString("base64"))} | base64 -d > "$root/bin/claude-fixture"`,
    'chmod 700 "$root/bin/claude-fixture"',
    `mkdir -p ${shellQuote(path.posix.dirname(transcriptPath))}`,
    `printf '%s' ${shellQuote(Buffer.from(transcript).toString("base64"))} | base64 -d > ${shellQuote(transcriptPath)}`,
    "chmod 600 " + shellQuote(transcriptPath),
  ].join("; ");
  runWsl(setup, { distro: fixture.distro, user: fixture.sshUser });

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    PORT: String(port),
    HOST: "127.0.0.1",
    CODEX_HUB_DATA: dataDir,
    CODEX_HUB_WEB: path.join(repo, "web", "dist"),
    CODEX_HUB_ALLOW_INITIAL_SETUP: "1",
    HOME: root,
    USERPROFILE: root,
    XDG_CONFIG_HOME: root,
    ANTHROPIC_API_KEY: "must-not-reach-pty",
    CODEX_HUB_SECRET: "must-not-reach-pty",
    CODEX_HUB_CLAUDE_BIN: "",
  };
  for (const key of Object.keys(env)) {
    if (/^(OPENAI_API_KEY|CODEX_API_KEY|CODEX_ACCESS_TOKEN|HTTPS?_PROXY|ALL_PROXY)$/i.test(key)) delete env[key];
  }
  hub = spawn(process.execPath, ["server/dist/index.js"], {
    cwd: repo,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  children.push(hub);
  hub.stdout.on("data", (chunk) => { hubOutput = (hubOutput + chunk.toString()).slice(-8_000); });
  hub.stderr.on("data", (chunk) => { hubOutput = (hubOutput + chunk.toString()).slice(-8_000); });
  await waitFor(async () => {
    try {
      const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(500) });
      return response.ok;
    } catch {
      return false;
    }
  }, "Gateway health");

  await call(base, "/api/auth/setup", {
    method: "POST",
    body: { username: "claude-ssh-smoke", password: "fixture-password-123" },
  });
  const { host } = await call(base, "/api/hosts", {
    method: "POST",
    body: {
      name: "isolated SSH Claude fixture",
      kind: "ssh",
      sshTarget: `${fixture.sshUser}@127.0.0.1`,
      sshPort: fixture.port,
      sshKeyPath: fixture.privateKeyPath,
      sshKnownHostsPath: fixture.knownHostsPath,
      claudeHome: remoteClaudeHome,
      claudeBin: remoteBin,
    },
  });

  const descriptor = async () => call(base, `/api/providers/claude-code?hostId=${host.id}`);
  assert.equal((await descriptor()).capabilities.terminal, "supported");
  assert.deepEqual((await descriptor()).nativeInput, { slash: "native-pty", mention: "native-pty" });
  await call(base, `/api/hosts/${host.id}`, { method: "PATCH", body: { claudeBin: null } });
  assert.equal((await descriptor()).capabilities.terminal, "unsupported");
  await call(base, `/api/hosts/${host.id}`, { method: "PATCH", body: { claudeBin: remoteBin } });
  assert.equal((await descriptor()).capabilities.terminal, "supported");

  const { workspace } = await call(base, "/api/workspaces", {
    method: "POST",
    body: { hostId: host.id, cwd: remoteWorkspace, kind: "checkout" },
  });
  const verified = await call(base, `/api/workspaces/${workspace.id}/verify`, { method: "POST", body: {} });
  assert.equal(verified.verification?.state, "verified");

  const sessionId = `claude:${nativeId}`;
  const openTerminal = async () => call(
    base,
    `/api/hosts/${host.id}/sessions/${encodeURIComponent(sessionId)}/terminal`,
    { method: "POST", body: {} },
  );
  const first = await openTerminal();
  assert.equal(first.cwd, remoteWorkspace);
  let socket = await attach(base, host.id, sessionId, first.terminalId);
  await waitFor(() => terminalOutput.includes(`CLAUDE_FIXTURE_READY ${nativeId}`), "fixture ready output");

  const processLines = remoteProcessLines();
  assert.equal(processLines.length, 1, `expected one remote Claude process, got ${JSON.stringify(processLines)}`);
  assert.equal(runWsl(`cat ${shellQuote(`${remoteClaudeHome}/pty.cwd`)}`, {
    distro: fixture.distro,
    user: fixture.sshUser,
  }), remoteWorkspace);
  assert.equal(runWsl(`cat ${shellQuote(`${remoteClaudeHome}/pty.env`)}`, {
    distro: fixture.distro,
    user: fixture.sshUser,
  }), "");

  socket.send(JSON.stringify({ type: "input", id: "first", data: "first ssh smoke prompt\r" }));
  await waitFor(() => frames.some((frame) => frame.type === "input-ack" && frame.id === "first"), "first input acknowledgement");
  await waitFor(() => terminalOutput.includes("CLAUDE_FIXTURE_REPLY fixture:first ssh smoke prompt"), "first fixture reply");
  socket.close();
  await once(socket, "close");

  terminalOutput = "";
  frames.length = 0;
  const resumed = await openTerminal();
  assert.equal(resumed.cwd, remoteWorkspace);
  socket = await attach(base, host.id, sessionId, resumed.terminalId);
  await waitFor(() => terminalOutput.includes("CLAUDE_FIXTURE_READY"), "reconnected fixture ready");
  socket.send(JSON.stringify({ type: "input", id: "second", data: "second ssh smoke prompt\r" }));
  await waitFor(() => frames.some((frame) => frame.type === "input-ack" && frame.id === "second"), "second input acknowledgement");
  await waitFor(() => terminalOutput.includes("CLAUDE_FIXTURE_REPLY fixture:second ssh smoke prompt"), "second fixture reply");

  const transcriptRead = await call(base, `/api/hosts/${host.id}/sessions/${encodeURIComponent(sessionId)}?turns=10`);
  const transcriptJson = JSON.stringify(transcriptRead);
  assert.match(transcriptJson, /fixture:first ssh smoke prompt/);
  assert.match(transcriptJson, /fixture:second ssh smoke prompt/);

  // Abruptly close the Gateway-side ssh client: the remote process must be
  // reclaimed and the terminal must report an exit, not keep a phantom PTY.
  const pids = localSshClientPids(fixture.port);
  assert.equal(pids.length, 1, `expected one Gateway ssh client, got ${JSON.stringify(pids)}`);
  execFileSync("powershell.exe", ["-NoProfile", "-Command", `Stop-Process -Id ${pids[0]} -Force`], {
    windowsHide: true,
  });
  await waitFor(() => frames.some((frame) => frame.type === "exit"), "SSH disconnect exit frame");
  await waitForRemoteExit("SSH disconnect remote cleanup");
  socket.close();
  await once(socket, "close");

  terminalOutput = "";
  frames.length = 0;
  const relaunched = await openTerminal();
  socket = await attach(base, host.id, sessionId, relaunched.terminalId);
  await waitFor(() => terminalOutput.includes("CLAUDE_FIXTURE_READY"), "relaunched fixture ready");
  await waitFor(() => remoteProcessLines().length === 1, "relaunched remote Claude process");
  const relaunchedProcesses = remoteProcessLines();
  assert.equal(
    relaunchedProcesses.length,
    1,
    `expected one relaunched remote Claude process, got ${JSON.stringify(relaunchedProcesses)}`,
  );
  socket.close();
  await once(socket, "close");

  const stopped = await call(
    base,
    `/api/hosts/${host.id}/sessions/${encodeURIComponent(sessionId)}/terminal`,
    { method: "DELETE" },
  );
  assert.equal(stopped.ok, true);
  assert.ok(
    stopped.cleanup === "cleaned" || stopped.cleanup === "process_not_found",
    `DELETE did not confirm remote cleanup: ${JSON.stringify(stopped)}`,
  );
  await waitForRemoteExit("DELETE remote cleanup");

  // Close a terminal immediately after launch. DELETE must either confirm the
  // bounded cleanup handshake or report cleanup_unverified explicitly; it must
  // never return a bare ok while the remote process is still starting.
  terminalOutput = "";
  frames.length = 0;
  await openTerminal();
  const earlyResponse = await fetch(
    `${base}/api/hosts/${host.id}/sessions/${encodeURIComponent(sessionId)}/terminal`,
    { method: "DELETE", headers: { cookie } },
  );
  const earlyText = await earlyResponse.text();
  let earlyBody = earlyText;
  try {
    earlyBody = JSON.parse(earlyText);
  } catch {
    // Keep plain text for diagnostics.
  }
  if (earlyResponse.ok) {
    assert.equal(earlyBody.ok, true);
    assert.ok(
      earlyBody.cleanup === "cleaned" || earlyBody.cleanup === "process_not_found",
      `startup DELETE did not confirm cleanup: ${JSON.stringify(earlyBody)}`,
    );
  } else {
    assert.equal(earlyResponse.status, 409);
    assert.equal(earlyBody.code, "cleanup_unverified");
    assert.ok(
      earlyBody.cleanup?.status,
      `startup DELETE did not report a cleanup status: ${JSON.stringify(earlyBody)}`,
    );
  }
  await waitForRemoteExit("DELETE during startup cleanup");

  console.log(JSON.stringify({
    ok: true,
    smoke: "claude-ssh-terminal",
    gateway: true,
    authenticatedWebSocket: true,
    sshTty: true,
    resume: true,
    reconnect: true,
    disconnectCleanup: true,
    deleteCleanup: true,
    startupDeleteReported: true,
    transcriptWritten: true,
    gatewaySecretsReachedRemote: false,
    realClaude: false,
  }, null, 2));
} catch (error) {
  console.error(`Claude SSH terminal smoke failed: ${error instanceof Error ? error.message : String(error)}`);
  if (hubOutput) console.error(hubOutput);
  process.exitCode = 1;
} finally {
  for (const child of children) await stopChild(child);
  if (fixture) {
    try {
      await stopWslSshdFixture(fixture);
    } catch (error) {
      console.error(`Could not stop WSL sshd fixture: ${error.message}`);
    }
  }
  if (fixture && remoteRoot) {
    try {
      runWsl([
        "set -u",
        `root=${shellQuote(remoteRoot)}`,
        `case "$root" in /tmp/aiaw-claude-ssh-pty-[a-f0-9]*) ;; *) exit 64 ;; esac`,
        'test -d "$root" || exit 0',
        'pids=$(ps -eo pid=,args= | grep -F "$root/bin/claude-fixture" | awk \'{print $1}\' || true)',
        'for pid in $pids; do',
        '  case "$pid" in ""|*[!0-9]*) continue ;; esac',
        '  args=$(tr "\\0" " " < "/proc/$pid/cmdline" 2>/dev/null || true)',
        '  case "$args" in *"$root/bin/claude-fixture"*) kill -TERM "$pid" 2>/dev/null || true ;; esac',
        'done',
        'for _ in 1 2 3 4 5; do',
        '  ps -eo pid=,args= | grep -F "$root/bin/claude-fixture" >/dev/null 2>&1 || break',
        '  sleep 1',
        'done',
        'rm -rf -- "$root"',
      ].join("\n"), { distro: fixture.distro, user: fixture.sshUser });
    } catch (error) {
      console.error(`Could not remove remote Claude fixture: ${error.message}`);
    }
  }
  await fs.rm(root, { recursive: true, force: true }).catch(() => {});
}
