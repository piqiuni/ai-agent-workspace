import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";

const distro = process.env.CODEX_SSH_SMOKE_WSL_DISTRO ?? "Ubuntu-24.04";
const sshdPath = "/usr/sbin/sshd";
const linuxCodexName = "codex-x86_64-unknown-linux-musl";
const modelKey = randomBytes(32).toString("hex");
const wsToken = randomBytes(32).toString("hex");
const approvalPrompt = "Smoke: request approval fixture";
const root = await mkdtemp(join(tmpdir(), "codex-ssh-approval-"));
const remoteRoot = `/tmp/codex-ssh-approval-${randomBytes(8).toString("hex")}`;
const localChildren = new Set();
const sockets = new Set();
const modelBodies = [];
const timeoutMs = 30_000;
let modelServer;
let modelPort;
let sshPort;
let appPort;
let remoteModelPort;
let appUrl;
let appTokenHash;
let remoteCodex;
let sshConfigPath;
let sshd;
let appServer;
let tunnel;
let observer;
let pty;
let resultProven = false;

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

async function until(read, label, timeout = timeoutMs, diagnostics) {
  const deadline = Date.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await delay(50);
  } while (Date.now() < deadline);
  const details = await diagnostics?.();
  throw new Error(`Timed out: ${label}${details ? `\n${details}` : ""}`);
}

async function freePort(host) {
  const server = net.createServer();
  server.listen(0, host);
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

function start(bin, args, options = {}) {
  const child = spawn(bin, args, { windowsHide: true, ...options });
  const process = { child, done: once(child, "close"), stdout: "", stderr: "" };
  process.done.catch((error) => { process.stderr += error.message; });
  child.stdout?.on("data", (data) => { process.stdout = (process.stdout + data.toString().replaceAll("\0", "")).slice(-8192); });
  child.stderr?.on("data", (data) => { process.stderr = (process.stderr + data.toString().replaceAll("\0", "")).slice(-8192); });
  localChildren.add(process);
  return process;
}

function assertRunning(process) {
  assert.equal(process.child.exitCode, null, process.stderr || process.stdout);
}

async function listen(server, host) {
  server.listen(0, host);
  await once(server, "listening");
  return server.address().port;
}

async function closeServer(server) {
  if (server?.listening) {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
}

async function connectObserver() {
  const socket = new WebSocket(appUrl, {
    handshakeTimeout: 5000,
    headers: { Authorization: `Bearer ${wsToken}` },
  });
  sockets.add(socket);
  const messages = [];
  socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
  await once(socket, "open");
  socket.on("error", () => {});
  let nextId = 0;
  async function rpc(method, params) {
    const id = ++nextId;
    socket.send(JSON.stringify({ id, method, params }));
    const message = await until(
      () => messages.find((entry) => entry.id === id && !entry.method),
      `observer ${method}`,
    );
    if (message.error) throw new Error(`observer ${method}: ${message.error.message}`);
    return message.result;
  }
  await rpc("initialize", {
    clientInfo: { name: "codex-ssh-approval-smoke", version: "0.1.0" },
    capabilities: { experimentalApi: true, requiredHumanApproval: true },
  });
  socket.send(JSON.stringify({ method: "initialized" }));
  return {
    socket,
    messages,
    rpc,
    respond(id, result) {
      socket.send(JSON.stringify({ id, result }));
    },
  };
}

const textInput = (text) => [{ type: "text", text, text_elements: [] }];

async function stopRemoteProcess(process, pidFile, expectedArg, user) {
  if (!process) return;
  try {
    process.child.kill();
  } catch {}
  await Promise.race([process.done.then(() => true), delay(1000, false)]).catch(() => {});
  try {
    runWsl([
      "set -eu",
      `pid_file=${shellQuote(pidFile)}`,
      'test -s "$pid_file" || exit 0',
      'pid=$(cat "$pid_file")',
      'test -r "/proc/$pid/cmdline" || exit 0',
      'args=$(tr "\\0" " " < "/proc/$pid/cmdline")',
      `case "$args" in *${shellQuote(expectedArg)}*) kill -TERM "$pid" ;; *) echo "Refusing to stop unexpected process $pid: $args" >&2; exit 1 ;; esac`,
    ].join("; "), user);
  } catch (error) {
    console.error(`Could not stop the isolated WSL process safely: ${error.message}`);
  }
  await Promise.race([process.done.then(() => true), delay(1000, false)]).catch(() => {});
}

async function cleanup() {
  for (const socket of sockets) socket.terminate();
  if (pty) pty.child.stdin.end();
  if (tunnel) tunnel.child.kill();
  await stopRemoteProcess(appServer, `${remoteRoot}/app.pid`, appUrl);
  await stopRemoteProcess(sshd, `${remoteRoot}/sshd.pid`, sshConfigPath, "root");
  await closeServer(modelServer);

  for (const { child, done } of [...localChildren].reverse()) {
    try {
      if (child.exitCode === null) {
        const exited = await Promise.race([done.then(() => true), delay(1500, false)]);
        if (!exited) child.kill();
      }
      await done;
    } catch {}
  }

  if (resultProven) {
    await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    try {
      runWsl(`case ${shellQuote(remoteRoot)} in /tmp/codex-ssh-approval-*) rm -rf -- ${shellQuote(remoteRoot)} ;; *) exit 2 ;; esac`);
    } catch (error) {
      console.error(`Could not remove the verified isolated WSL fixture: ${error.message}`);
    }
  } else {
    console.error(`Unresolved fixture preserved for inspection: ${root} and ${remoteRoot}`);
  }
}

try {
  const [codexArg, smokeArg, archiveArg] = process.argv.slice(2);
  assert.ok(codexArg && smokeArg && archiveArg,
    "Pass the Windows Codex executable, Rust smoke executable, and official Linux Codex tar.gz");
  const [codex, smoke, archive] = await Promise.all([
    realpath(codexArg),
    realpath(smokeArg),
    realpath(archiveArg),
  ]);
  assert.equal(archive.split(/[\\/]/).at(-1), `${linuxCodexName}.tar.gz`);

  const keyDir = join(root, "ssh");
  await mkdir(keyDir);
  const keyPath = join(keyDir, "id_ed25519");
  const knownHostsPath = join(keyDir, "known_hosts");
  execFileSync("ssh-keygen.exe", ["-q", "-t", "ed25519", "-N", "", "-C", "isolated-codex-ssh-smoke", "-f", keyPath]);
  const publicKey = (await readFile(`${keyPath}.pub`, "utf8")).trim();
  const archiveWsl = `/mnt/${archive[0].toLowerCase()}/${archive.slice(3).replaceAll("\\", "/")}`;
  const user = runWsl("id -un").trim().split(/\r?\n/).at(-1);

  const ports = runWsl("python3 -c 'import socket; ss=[]\nfor _ in range(3):\n s=socket.socket(); s.bind((\"127.0.0.1\",0)); ss.append(s)\nprint(\" \".join(str(s.getsockname()[1]) for s in ss))\n[s.close() for s in ss]'")
    .trim().split(/\s+/).map(Number);
  assert.equal(ports.length, 3);
  [sshPort, appPort, remoteModelPort] = ports;
  const localAppPort = await freePort("127.0.0.1");
  appUrl = `ws://127.0.0.1:${localAppPort}`;
  appTokenHash = createHash("sha256").update(wsToken).digest("hex");
  remoteCodex = `${remoteRoot}/bin/${linuxCodexName}`;
  sshConfigPath = `${remoteRoot}/sshd_config`;
  const modelConfig = `
model = "gpt-5.2"
model_provider = "ssh_fixture"
check_for_update_on_startup = false

[model_providers.ssh_fixture]
name = "SSH approval fixture"
base_url = "http://127.0.0.1:${remoteModelPort}/v1"
env_key = "CODEX_SSH_FIXTURE_KEY"
wire_api = "responses"
`;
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
AllowTcpForwarding yes
GatewayPorts no
AllowUsers ${user}
LogLevel VERBOSE
`;
  const setupScript = [
    "set -euo pipefail",
    `root=${shellQuote(remoteRoot)}`,
    'mkdir -p "$root/home" "$root/workspace" "$root/bin"',
    `tar -xzf ${shellQuote(archiveWsl)} -C "$root/bin"`,
    `chmod 700 "$root/bin"`,
    `printf '%s\\n' ${shellQuote(publicKey)} > "$root/authorized_keys"`,
    `printf '%s' ${shellQuote(Buffer.from(modelConfig).toString("base64"))} | base64 -d > "$root/home/config.toml"`,
    `printf '%s' ${shellQuote(Buffer.from(sshdConfig).toString("base64"))} | base64 -d > "$root/sshd_config"`,
    "chmod 600 \"$root/authorized_keys\" \"$root/home/config.toml\"",
    "ssh-keygen -q -t ed25519 -N '' -f \"$root/host_ed25519\"",
    `${sshdPath} -t -f "$root/sshd_config"`,
  ].join("; ");
  runWsl(setupScript);

  modelServer = http.createServer(async (req, res) => {
    if (req.url !== "/v1/responses" || req.method !== "POST") {
      res.writeHead(404).end();
      return;
    }
    if (req.headers.authorization !== `Bearer ${modelKey}`) {
      res.writeHead(401).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    modelBodies.push(body);
    const output = body.includes(approvalPrompt)
      ? [{
          type: "function_call",
          id: `fc_ssh_fixture_${modelBodies.length}`,
          call_id: `call_ssh_fixture_${modelBodies.length}`,
          name: "exec_command",
          arguments: JSON.stringify({
            cmd: "echo ssh-approval-executed > approval-executed.txt",
            sandbox_permissions: "require_escalated",
            justification: "Isolated SSH approval smoke fixture.",
          }),
        }]
      : [];
    const response = {
      id: `resp_ssh_fixture_${modelBodies.length}`,
      object: "response",
      status: "in_progress",
      output: [],
    };
    const events = [
      ["response.created", { type: "response.created", response }],
      ...output.flatMap((item, output_index) => [
        ["response.output_item.added", { type: "response.output_item.added", output_index, item }],
        ["response.output_item.done", { type: "response.output_item.done", output_index, item }],
      ]),
      ["response.completed", {
        type: "response.completed",
        response: {
          ...response,
          status: "completed",
          output,
          usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
        },
      }],
    ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const [type, event] of events) {
      res.write(`event: ${type}\ndata: ${JSON.stringify(event)}\n\n`);
    }
    res.end();
  });
  modelPort = await listen(modelServer, "127.0.0.1");

  runWsl("install -d -m 0755 /run/sshd", "root");
  sshd = start("wsl.exe", wslBashArgs(
    `echo $$ > ${shellQuote(`${remoteRoot}/sshd.pid`)}; exec ${sshdPath} -D -e -f ${shellQuote(sshConfigPath)}`,
    "root",
  ));
  await until(() => {
    assertRunning(sshd);
    try {
      return runWsl("ss -H -ltn").split(/\r?\n/).some((line) => line.includes(`:${sshPort}`));
    } catch {
      return false;
    }
  }, "temporary loopback sshd", timeoutMs, () => {
    let remote = "";
    try {
      remote = runWsl([
        `echo "Expected port: ${sshPort}"`,
        "ss -ltnp",
        `test -r ${shellQuote(`${remoteRoot}/sshd.pid`)} && cat ${shellQuote(`${remoteRoot}/sshd.pid`)}`,
        "ps -eo pid,args | grep '[s]shd' || true",
      ].join("; "));
    } catch (error) {
      remote = `WSL diagnostic failed: ${error.message}`;
    }
    return [
      `sshd exit code: ${sshd.child.exitCode}`,
      `sshd stdout: ${sshd.stdout}`,
      `sshd stderr: ${sshd.stderr}`,
      `WSL state:\n${remote}`,
    ].join("\n");
  });

  const linuxAppUrl = `ws://127.0.0.1:${appPort}`;
  appServer = start("wsl.exe", wslBashArgs(
    `echo $$ > ${shellQuote(`${remoteRoot}/app.pid`)}; exec env CODEX_HOME=${shellQuote(`${remoteRoot}/home`)} CODEX_SSH_FIXTURE_KEY=${shellQuote(modelKey)} ${shellQuote(remoteCodex)} app-server --listen ${shellQuote(linuxAppUrl)} --ws-auth capability-token --ws-token-sha256 ${shellQuote(appTokenHash)}`,
  ));
  await until(() => {
    assertRunning(appServer);
    try {
      return runWsl(
        `curl -sS -o /dev/null -w '%{http_code}' ${shellQuote(`http://127.0.0.1:${appPort}/readyz`)}`,
      ).trim() === "200";
    } catch {
      return false;
    }
  }, "isolated remote loopback app-server", timeoutMs, () => {
    let remote = "";
    try {
      remote = runWsl([
        `echo "Expected port: ${appPort}"`,
        "ss -ltnp",
        `curl -sS -o /dev/null -w 'readyz HTTP %{http_code}\\n' ${shellQuote(`http://127.0.0.1:${appPort}/readyz`)} || true`,
        "ps -eo pid,args | grep '[c]odex' || true",
      ].join("; "));
    } catch (error) {
      remote = `WSL diagnostic failed: ${error.message}`;
    }
    return [
      `app-server exit code: ${appServer.child.exitCode}`,
      `app-server stdout: ${appServer.stdout}`,
      `app-server stderr: ${appServer.stderr}`,
      `WSL state:\n${remote}`,
    ].join("\n");
  });

  tunnel = start("ssh.exe", [
    "-N", "-T",
    "-p", String(sshPort),
    "-i", keyPath,
    "-o", "IdentitiesOnly=yes",
    "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=no",
    "-o", `UserKnownHostsFile=${knownHostsPath}`,
    "-o", "ExitOnForwardFailure=yes",
    "-L", `127.0.0.1:${localAppPort}:127.0.0.1:${appPort}`,
    "-R", `127.0.0.1:${remoteModelPort}:127.0.0.1:${modelPort}`,
    `${user}@127.0.0.1`,
  ]);
  await until(async () => {
    assertRunning(tunnel);
    try {
      const response = await fetch(`http://127.0.0.1:${localAppPort}/readyz`, {
        signal: AbortSignal.timeout(500),
      });
      return response.ok;
    } catch {
      return false;
    }
  }, "SSH local-forward app-server readiness");

  observer = await connectObserver();
  const workspace = `${remoteRoot}/workspace`;
  const { thread } = await observer.rpc("thread/start", {
    cwd: workspace,
    sandbox: "workspace-write",
    approvalPolicy: "on-request",
  });
  const threadId = thread.id;
  const completed = (fromIndex, turnId) => observer.messages.slice(fromIndex).some((event) =>
    event.method === "turn/completed" && event.params.threadId === threadId
    && event.params.turn.id === turnId);
  const seedStart = observer.messages.length;
  const seed = await observer.rpc("turn/start", {
    threadId,
    input: textInput("Smoke: seed fixture session"),
  });
  await until(() => completed(seedStart, seed.turn.id), "remote seed turn");

  pty = start(smoke, [codex, "--shared-observed", appUrl, threadId], {
    cwd: root,
    env: { ...process.env, CODEX_SHARED_FIXTURE_WS_TOKEN: wsToken },
    stdio: ["pipe", "pipe", "pipe"],
  });
  await until(() => {
    assertRunning(pty);
    return pty.stdout.includes(`Fixture thread attached: ${threadId}`);
  }, "native TUI attached through SSH forwarding");

  const approvalStart = observer.messages.length;
  pty.child.stdin.write("approval\n");
  await until(() => modelBodies.some((body) => body.includes(approvalPrompt)), "synthetic approval response");
  const approval = await until(() => observer.messages.slice(approvalStart).find((message) =>
    message.method === "item/commandExecution/requestApproval"
    && message.params.threadId === threadId), "TUI command approval delivered to SSH observer");
  assert.ok(Array.isArray(approval.params.availableDecisions));
  assert.ok(
    approval.params.availableDecisions.includes("cancel"),
    `Provider did not advertise cancel; advertised: ${JSON.stringify(approval.params.availableDecisions)}`,
  );
  observer.respond(approval.id, { decision: "cancel" });

  await until(() => observer.messages.slice(approvalStart).some((message) =>
    message.method === "turn/completed" && message.params.threadId === threadId),
  "approval turn reaches a terminal event");
  const { thread: finalThread } = await observer.rpc("thread/read", { threadId });
  assert.equal(finalThread.status.type, "idle", "thread must be idle after the approval turn");
  const marker = `${workspace}/approval-executed.txt`;
  assert.equal(
    runWsl(`test ! -e ${shellQuote(marker)} && echo MARKER_ABSENT`).trim().split(/\r?\n/).at(-1),
    "MARKER_ABSENT",
    "synthetic command must not execute after cancellation",
  );

  pty.child.stdin.end();
  const [ptyCode] = await pty.done;
  assert.equal(ptyCode, 0, pty.stderr);
  await stopRemoteProcess(appServer, `${remoteRoot}/app.pid`, linuxAppUrl);
  appServer = undefined;
  assert.equal(
    runWsl(`test ! -e ${shellQuote(marker)} && echo MARKER_ABSENT`).trim().split(/\r?\n/).at(-1),
    "MARKER_ABSENT",
    "synthetic command marker must remain absent after app-server shutdown",
  );
  console.log(`SSH approval cancellation passed for thread ${threadId}; advertised decisions: ${approval.params.availableDecisions.join(", ")}.`);
  resultProven = true;
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await cleanup();
}
