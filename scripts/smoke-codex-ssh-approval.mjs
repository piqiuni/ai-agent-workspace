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
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const distro = process.env.CODEX_SSH_SMOKE_WSL_DISTRO ?? "Ubuntu-24.04";
const sshdPath = "/usr/sbin/sshd";
const linuxCodexName = "codex-x86_64-unknown-linux-musl";
const modelKey = randomBytes(32).toString("hex");
const wsToken = randomBytes(32).toString("hex");
const approvalPrompt = "Smoke: request approval fixture";
const fileApprovalPrompt = "Smoke: request file approval fixture";
const negativeApprovalPrompt = "Smoke: request approval from disconnected resolver";
const root = await mkdtemp(join(tmpdir(), "codex-ssh-approval-"));
let remoteHome;
let remoteRoot;
const localChildren = new Set();
const sockets = new Set();
const modelBodies = [];
const modelCatalogRequests = [];
const timeoutMs = 30_000;
let modelFixtureError;
let modelServer;
let modelPort;
let sshPort;
let appPort;
let remoteModelPort;
let appUrl;
let remoteAppUrl;
let appTokenHash;
let remoteCodex;
let remoteFixtureBin;
let sshConfigPath;
let sshd;
let appServer;
let tunnel;
let productModelTunnel;
let observer;
let pty;
let productGateway;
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

function stopGatewayForward(gatewayPid) {
  const script = `
$root = ${gatewayPid}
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
  $_.CommandLine -match '(?<!\\S)-L\\s+127\\.0\\.0\\.1:'
})
if ($target.Count -ne 1) { throw "Expected exactly one Gateway SSH forward, found $($target.Count)" }
Stop-Process -Id $target[0].ProcessId -Force
[Console]::Out.Write($target[0].ProcessId)
`;
  const output = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  }).trim();
  assert.match(output, /^\d+$/, "must identify exactly one isolated Gateway SSH forward");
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

function createSseQueue(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  const waiters = [];
  let carry = "";
  let closed = false;
  let streamError = null;

  const flush = () => {
    for (let index = waiters.length - 1; index >= 0; index -= 1) {
      const waiter = waiters[index];
      const eventIndex = events.findIndex(waiter.predicate);
      if (eventIndex < 0) continue;
      waiters.splice(index, 1);
      waiter.resolve(events.splice(eventIndex, 1)[0]);
    }
  };

  const pump = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        carry += decoder.decode(value, { stream: true });
        let boundaryMatch = carry.match(/\r?\n\r?\n/);
        while (boundaryMatch) {
          const boundary = boundaryMatch.index;
          const raw = carry.slice(0, boundary);
          carry = carry.slice(boundary + boundaryMatch[0].length);
          const event = {};
          for (const line of raw.split(/\r?\n/)) {
            const separator = line.indexOf(":");
            if (separator < 0) continue;
            const key = line.slice(0, separator);
            const valueText = line.slice(separator + 1).trimStart();
            if (key === "event") event.event = valueText;
            if (key === "id") event.id = valueText;
            if (key === "data") {
              try {
                event.data = JSON.parse(valueText);
              } catch {
                event.data = valueText;
              }
            }
          }
          events.push(event);
          flush();
          boundaryMatch = carry.match(/\r?\n\r?\n/);
        }
      }
    } catch (error) {
      streamError = error;
    } finally {
      closed = true;
      flush();
      for (const waiter of waiters.splice(0)) {
        waiter.reject(new Error(
          `SSE stream closed before the expected event${streamError ? `: ${streamError.message}` : ""}`,
        ));
      }
    }
  })();

  return {
    async waitFor(predicate, label, timeout = timeoutMs) {
      const existing = events.findIndex(predicate);
      if (existing >= 0) return events.splice(existing, 1)[0];
      if (closed) {
        throw new Error(
          `SSE stream closed before ${label}${streamError ? `: ${streamError.message}` : ""}`,
        );
      }
      return await new Promise((resolve, reject) => {
        const waiter = {
          predicate,
          resolve: (event) => {
            clearTimeout(timer);
            resolve(event);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        };
        const timer = setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          reject(new Error(`Timed out: ${label}`));
        }, timeout);
        waiters.push(waiter);
      });
    },
    async close() {
      try {
        await reader.cancel();
      } catch {}
      await pump.catch(() => {});
    },
  };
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

async function disconnectObserver({ socket }) {
  assert.equal(socket.readyState, WebSocket.OPEN, "observer must be connected before the induced disconnect");
  socket.terminate();
  await until(() => socket.readyState === WebSocket.CLOSED, "observer socket close", 5_000);
}

function replayedCommandApproval(messages, original) {
  return messages.find((message) =>
    message.id !== undefined
      && message.method === original.method
      && message.params?.threadId === original.params.threadId
      && message.params.turnId === original.params.turnId
      && message.params.itemId === original.params.itemId);
}

function cancelCommandApproval(client, approval) {
  const decisions = approval.params.availableDecisions;
  assert.ok(
    Array.isArray(decisions) && decisions.includes("cancel"),
    `Provider did not advertise cancel: ${JSON.stringify(decisions)}`,
  );
  client.respond(approval.id, { decision: "cancel" });
}

function summarizeModelRequest(body) {
  const request = JSON.parse(body);
  return {
    model: request.model,
    tools: request.tools?.map((tool) => tool.name ?? tool.type),
    inputTypes: Array.isArray(request.input)
      ? request.input.slice(-8).map((item) => item.type ?? item.role ?? "unknown")
      : typeof request.input,
  };
}

const textInput = (text) => [{ type: "text", text, text_elements: [] }];

const modelInfo = {
  slug: "gpt-5.2",
  display_name: "GPT-5.2",
  description: null,
  supported_reasoning_levels: [],
  shell_type: "unified_exec",
  visibility: "list",
  supported_in_api: true,
  priority: 1,
  availability_nux: null,
  upgrade: null,
  base_instructions: "You are a coding assistant.",
  model_messages: null,
  default_reasoning_summary: "auto",
  support_verbosity: false,
  default_verbosity: null,
  apply_patch_tool_type: "freeform",
  truncation_policy: { mode: "bytes", limit: 10_000 },
  supports_image_detail_original: false,
  context_window: null,
  auto_compact_token_limit: null,
  effective_context_window_percent: 95,
  experimental_supported_tools: [],
};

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
      'for _ in 1 2 3 4 5; do kill -0 "$pid" 2>/dev/null || break; sleep 1; done',
      'args=$(tr "\\0" " " < "/proc/$pid/cmdline" 2>/dev/null || true)',
      `case "$args" in *${shellQuote(expectedArg)}*) kill -KILL "$pid" 2>/dev/null || true ;; esac`,
    ].join("; "), user);
  } catch (error) {
    console.error(`Could not stop the isolated WSL process safely: ${error.message}`);
  }
  await Promise.race([process.done.then(() => true), delay(1000, false)]).catch(() => {});
}

async function cleanup() {
  if (productGateway?.child.exitCode === null) {
    if (!productGateway.child.stdin.writableEnded) productGateway.child.stdin.end("shutdown\n");
    const exited = await Promise.race([productGateway.done.then(() => true), delay(9000, false, { ref: false })]);
    if (!exited) productGateway.child.kill();
    await productGateway.done;
  }
  for (const socket of sockets) socket.terminate();
  if (pty) pty.child.stdin.end();
  if (tunnel) tunnel.child.kill();
  if (productModelTunnel) productModelTunnel.child.kill();
  await stopRemoteProcess(appServer, `${remoteRoot}/app.pid`, remoteAppUrl ?? appUrl);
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
      const remoteCache = `${remoteHome}/.cache`;
      runWsl([
        `root=${shellQuote(remoteRoot)}`,
        'parent=${root%/*}',
        'name=${root##*/}',
        `test "$parent" = ${shellQuote(remoteCache)} && [[ "$name" =~ ^codex-ssh-approval-[a-f0-9]{16}$ ]] && rm -rf -- "$root"`,
      ].join("; "));
    } catch (error) {
      console.error(`Could not remove the verified isolated WSL fixture: ${error.message}`);
    }
  } else {
    console.error(`Unresolved fixture preserved for inspection: ${root} and ${remoteRoot}`);
  }
}

try {
  const productOnly = process.env.CODEX_SSH_SMOKE_PRODUCT_ONLY === "1";
  const args = process.argv.slice(2);
  const [codexArg, smokeArg, archiveArg] = productOnly ? [null, null, args[0]] : args;
  assert.ok(archiveArg, "Pass the official Linux Codex tar.gz");
  assert.ok(productOnly || (codexArg && smokeArg),
    "Full mode also requires the Windows Codex executable and Rust smoke executable");
  const archive = await realpath(archiveArg);
  const [codex, smoke] = productOnly
    ? [null, null]
    : await Promise.all([realpath(codexArg), realpath(smokeArg)]);
  assert.equal(archive.split(/[\\/]/).at(-1), `${linuxCodexName}.tar.gz`);

  const keyDir = join(root, "ssh");
  await mkdir(keyDir);
  const keyPath = join(keyDir, "id_ed25519");
  const knownHostsPath = join(keyDir, "known_hosts");
  execFileSync("ssh-keygen.exe", ["-q", "-t", "ed25519", "-N", "", "-C", "isolated-codex-ssh-smoke", "-f", keyPath]);
  const publicKey = (await readFile(`${keyPath}.pub`, "utf8")).trim();
  const archiveWsl = `/mnt/${archive[0].toLowerCase()}/${archive.slice(3).replaceAll("\\", "/")}`;
  const user = runWsl("id -un").trim().split(/\r?\n/).at(-1);
  remoteHome = runWsl('printf "%s" "$HOME"').trim().split(/\r?\n/).at(-1);
  assert.ok(remoteHome?.startsWith("/"), `Expected an absolute WSL home, got ${JSON.stringify(remoteHome)}`);
  remoteRoot = `${remoteHome}/.cache/codex-ssh-approval-${randomBytes(8).toString("hex")}`;

  const ports = runWsl("python3 -c 'import socket; ss=[]\nfor _ in range(3):\n s=socket.socket(); s.bind((\"127.0.0.1\",0)); ss.append(s)\nprint(\" \".join(str(s.getsockname()[1]) for s in ss))\n[s.close() for s in ss]'")
    .trim().split(/\s+/).map(Number);
  assert.equal(ports.length, 3);
  [sshPort, appPort, remoteModelPort] = ports;
  const localAppPort = await freePort("127.0.0.1");
  appUrl = `ws://127.0.0.1:${localAppPort}`;
  appTokenHash = createHash("sha256").update(wsToken).digest("hex");
  remoteCodex = `${remoteRoot}/bin/${linuxCodexName}`;
  remoteFixtureBin = `${remoteRoot}/bin/codex-ssh-fixture`;
  sshConfigPath = `${remoteRoot}/sshd_config`;
  const modelConfig = ({ discoverCatalog = false } = {}) => {
    const featureConfig = discoverCatalog
      ? "[features]\napi_key_model_discovery = true\n\n"
      : "";
    const catalogUrlConfig = discoverCatalog
      ? `model_catalog_url = "http://127.0.0.1:${remoteModelPort}/v1/models"\n`
      : "";
    return `
model = "gpt-5.2"
model_provider = "ssh_fixture"
check_for_update_on_startup = false

${featureConfig}
[model_providers.ssh_fixture]
name = "SSH approval fixture"
base_url = "http://127.0.0.1:${remoteModelPort}/v1"
${catalogUrlConfig}env_key = "CODEX_SSH_FIXTURE_KEY"
wire_api = "responses"
`;
  };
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
    `printf '%s' ${shellQuote(Buffer.from([
      "#!/bin/sh",
      `export CODEX_SSH_FIXTURE_KEY=${shellQuote(modelKey)}`,
      `exec ${shellQuote(remoteCodex)} "$@"`,
      "",
    ].join("\n")).toString("base64"))} | base64 -d > ${shellQuote(remoteFixtureBin)}`,
    `chmod 700 ${shellQuote(remoteFixtureBin)}`,
    `printf '%s\\n' ${shellQuote(publicKey)} > "$root/authorized_keys"`,
    `printf '%s' ${shellQuote(Buffer.from(modelConfig()).toString("base64"))} | base64 -d > "$root/home/config.toml"`,
    `printf '%s' ${shellQuote(Buffer.from(sshdConfig).toString("base64"))} | base64 -d > "$root/sshd_config"`,
    "chmod 600 \"$root/authorized_keys\" \"$root/home/config.toml\"",
    "ssh-keygen -q -t ed25519 -N '' -f \"$root/host_ed25519\"",
    `${sshdPath} -t -f "$root/sshd_config"`,
  ].join("; ");
  runWsl(setupScript);

  modelServer = http.createServer(async (req, res) => {
    const requestUrl = new URL(req.url, "http://127.0.0.1");
    if (requestUrl.pathname === "/v1/models" && req.method === "GET") {
      const authorizationPresent = req.headers.authorization === `Bearer ${modelKey}`;
      modelCatalogRequests.push({
        url: req.url,
        authorizationPresent,
        responseStatus: authorizationPresent ? 200 : 401,
      });
      if (!authorizationPresent) {
        res.writeHead(401).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ models: [modelInfo] }));
      return;
    }
    if (req.headers.authorization !== `Bearer ${modelKey}`) {
      res.writeHead(401).end();
      return;
    }
    if (requestUrl.pathname !== "/v1/responses" || req.method !== "POST") {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    modelBodies.push(body);
    const request = JSON.parse(body);
    if (body.includes(fileApprovalPrompt)
      && !request.tools?.some((tool) => tool.name === "apply_patch")) {
      modelFixtureError = new Error(
        [
          "Codex did not register apply_patch for the file-approval request.",
          `Model: ${JSON.stringify(request.model)}`,
          `Tools: ${JSON.stringify(request.tools?.map((tool) => tool.name ?? tool.type) ?? [])}`,
          `Model catalog: ${JSON.stringify(modelCatalogRequests)}`,
          `App-server stderr: ${appServer?.stderr.slice(-3000) ?? ""}`,
        ].join("\n"),
      );
      res.writeHead(500, { "content-type": "application/json" })
        .end(JSON.stringify({ error: { message: modelFixtureError.message } }));
      return;
    }
    const output = body.includes(fileApprovalPrompt)
      ? [{
          type: "custom_tool_call",
          id: `fc_ssh_file_fixture_${modelBodies.length}`,
          call_id: `call_ssh_file_fixture_${modelBodies.length}`,
          name: "apply_patch",
          input: [
            "*** Begin Patch",
            "*** Add File: file-approval-executed.txt",
            "+Synthetic file approval smoke marker.",
            "*** End Patch",
          ].join("\n"),
        }]
      : (body.includes(approvalPrompt) || body.includes(negativeApprovalPrompt))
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
      ...output.flatMap((item, output_index) => {
        if (item.type !== "custom_tool_call") {
          return [
            ["response.output_item.added", { type: "response.output_item.added", output_index, item }],
            ["response.output_item.done", { type: "response.output_item.done", output_index, item }],
          ];
        }
        const inProgress = { ...item, input: "", status: "in_progress" };
        const completed = { ...item, status: "completed" };
        return [
          ["response.output_item.added", {
            type: "response.output_item.added",
            output_index,
            item: inProgress,
          }],
          ["response.custom_tool_call_input.delta", {
            type: "response.custom_tool_call_input.delta",
            output_index,
            item_id: item.id,
            call_id: item.call_id,
            delta: item.input,
          }],
          ["response.custom_tool_call_input.done", {
            type: "response.custom_tool_call_input.done",
            output_index,
            item_id: item.id,
            call_id: item.call_id,
            input: item.input,
          }],
          ["response.output_item.done", {
            type: "response.output_item.done",
            output_index,
            item: completed,
          }],
        ];
      }),
      ["response.completed", {
        type: "response.completed",
        response: {
          ...response,
          status: "completed",
          output: output.map((item) => item.type === "custom_tool_call"
            ? { ...item, status: "completed" }
            : item),
          usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
        },
      }],
    ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const [sequence_number, [type, event]] of events.entries()) {
      res.write(`event: ${type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`);
    }
    res.end();
  });
  modelPort = await listen(modelServer, "127.0.0.1");

  const startSshd = () => start("wsl.exe", wslBashArgs(
    `install -d -m 0755 /run/sshd; echo $$ > ${shellQuote(`${remoteRoot}/sshd.pid`)}; exec ${sshdPath} -D -e -f ${shellQuote(sshConfigPath)}`,
    "root",
  ));
  sshd = startSshd();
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

  const hostPublicKey = runWsl(`cat ${shellQuote(`${remoteRoot}/host_ed25519.pub`)}`)
    .split(/\r?\n/).find((line) => line.startsWith("ssh-ed25519 "));
  assert.ok(hostPublicKey);
  await writeFile(knownHostsPath, `[127.0.0.1]:${sshPort} ${hostPublicKey}\n`, { mode: 0o600 });
  productModelTunnel = start("ssh.exe", [
    "-N", "-T",
    "-p", String(sshPort),
    "-i", keyPath,
    "-o", "IdentitiesOnly=yes",
    "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=no",
    "-o", `UserKnownHostsFile=${knownHostsPath}`,
    "-o", "ExitOnForwardFailure=yes",
    "-R", `127.0.0.1:${remoteModelPort}:127.0.0.1:${modelPort}`,
    `${user}@127.0.0.1`,
  ]);
  await until(() => {
    assertRunning(productModelTunnel);
    try {
      return runWsl("ss -H -ltn").split(/\r?\n/)
        .some((line) => line.trim().split(/\s+/)[3] === `127.0.0.1:${remoteModelPort}`);
    } catch {
      return false;
    }
  }, "SSH remote-forward model fixture readiness");
  const gatewayPort = await freePort("127.0.0.1");
  const gatewayUrl = `http://127.0.0.1:${gatewayPort}`;
  productGateway = start(process.execPath, [
    fileURLToPath(new URL("../server/dist/index.js", import.meta.url)),
  ], {
    cwd: root,
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(gatewayPort),
      CODEX_HUB_DATA: join(root, "hub-data"),
      CODEX_HUB_ADMIN_USER: "",
      CODEX_HUB_ADMIN_PASSWORD: "",
      CODEX_HUB_SECRET: "",
      CODEX_HUB_ALLOW_INITIAL_SETUP: "1",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  await until(() => {
    assertRunning(productGateway);
    return productGateway.stdout.includes(`listening on ${gatewayUrl}`);
  }, "product Gateway startup");
  let gatewayCookie = "";
  async function gatewayRequest(path, body) {
    const response = await fetch(`${gatewayUrl}${path}`, {
      method: body ? "POST" : "GET",
      headers: { "content-type": "application/json", cookie: gatewayCookie },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const cookie = response.headers.getSetCookie().find((value) => value.startsWith("ch_session="));
    if (cookie) gatewayCookie = cookie.split(";")[0];
    const result = await response.json();
    assert.ok(response.ok, `${path}: ${response.status} ${JSON.stringify(result)}`);
    return result;
  }
  await gatewayRequest("/api/auth/setup", { username: "ssh-smoke", password: randomBytes(16).toString("hex") });
  const { host } = await gatewayRequest("/api/hosts", {
    name: "isolated SSH smoke",
    kind: "ssh",
    sshTarget: `${user}@127.0.0.1`,
    sshPort,
    sshKeyPath: keyPath,
    sshKnownHostsPath: knownHostsPath,
    codexSshTransport: "managed-websocket",
    codexHome: `${remoteRoot}/home`,
    codexBin: remoteFixtureBin,
  });
  const productWorkspace = `${remoteRoot}/workspace`;
  const { workspace } = await gatewayRequest("/api/workspaces", {
    hostId: host.id,
    cwd: productWorkspace,
    kind: "checkout",
  });
  const { verification } = await gatewayRequest(`/api/workspaces/${workspace.id}/verify`, {});
  assert.equal(
    verification.state,
    "verified",
    `SSH smoke workspace must be verified before session creation: ${JSON.stringify(verification)}`,
  );
  const sessionsPath = `/api/hosts/${host.id}/sessions`;
  const { sessionId } = await gatewayRequest(sessionsPath, {
    provider: "codex",
    workspaceId: workspace.id,
    permission: "workspace",
  });
  assert.ok(sessionId);
  const { session: productRead } = await gatewayRequest(`${sessionsPath}/${sessionId}`);
  assert.equal(productRead.id, sessionId);
  assert.equal(productRead.cwd, productWorkspace);
  const remoteRuntimes = () => runWsl("ps -eo pid=,args=").split(/\r?\n/)
    .filter((line) => line.trim().split(/\s+/)[1] === remoteCodex
      && line.includes(" app-server --listen ws://127.0.0.1:"));
  assert.equal(remoteRuntimes().length, 1, "one fixture app-server must be running");
  const remotePort = remoteRuntimes()[0].match(/--listen ws:\/\/127\.0\.0\.1:(\d+)/)?.[1];
  assert.ok(remotePort);
  console.log(`Gateway API created and read SSH thread ${sessionId}.`);

  const productStreamResponse = await fetch(`${gatewayUrl}${sessionsPath}/${sessionId}/stream`, {
    headers: { accept: "text/event-stream", cookie: gatewayCookie },
    signal: AbortSignal.timeout(timeoutMs),
  });
  assert.equal(productStreamResponse.status, 200);
  assert.ok(productStreamResponse.body);
  const productStream = createSseQueue(productStreamResponse.body);
  await productStream.waitFor(
    (event) => event.event === "request-state",
    "initial product request state",
  );
  const startedProductTurn = await gatewayRequest(`${sessionsPath}/${sessionId}/messages`, {
    text: approvalPrompt,
    permission: "workspace",
  });
  assert.equal(startedProductTurn.mode, "start");
  const productApprovalEvent = await productStream.waitFor(
    (event) => event.event === "request"
      && event.data?.method === "item/commandExecution/requestApproval",
    "product Gateway command approval",
  );
  const productApprovalId = productApprovalEvent.data?.id;
  assert.match(String(productApprovalId), /^[0-9a-f-]{36}$/i);
  assert.equal(modelBodies.some((body) => body.includes(approvalPrompt)), true);

  stopGatewayForward(productGateway.child.pid);
  await productStream.waitFor(
    (event) => event.event === "request-invalidated" && event.data?.id === productApprovalId,
    "product approval invalidation after SSH disconnect",
  );
  await productStream.close();
  await until(async () => {
    const { hosts } = await gatewayRequest("/api/hosts");
    return hosts.find((entry) => entry.id === host.id)?.status === "offline";
  }, "Gateway observes forwarded SSH disconnect");
  const staleApproval = await fetch(
    `${gatewayUrl}/api/hosts/${host.id}/sessions/${sessionId}/approvals/${productApprovalId}`,
    {
      method: "POST",
      headers: { "content-type": "application/json", cookie: gatewayCookie },
      body: JSON.stringify({ decision: "abort" }),
      signal: AbortSignal.timeout(timeoutMs),
    },
  );
  assert.equal(staleApproval.status, 404, "disconnected approval handle must be rejected");
  await until(() => remoteRuntimes().length === 0 && !runWsl("ss -H -ltn")
    .split(/\r?\n/).some((line) => line.trim().split(/\s+/)[3] === `127.0.0.1:${remotePort}`),
  "disconnected remote app-server released",
  timeoutMs,
  () => runWsl("ps -eo pid=,args= | grep '[c]odex' || true; ss -H -ltnp"),
  );

  const { models, warning: modelWarning } = await gatewayRequest(`/api/hosts/${host.id}/models`);
  assert.ok(models.length > 0, modelWarning || "reconnected Codex model list is empty");
  const { session: reconnectedSession, warning: sessionWarning } =
    await gatewayRequest(`${sessionsPath}/${sessionId}?fresh=1`);
  assert.ok(
    sessionWarning === null || sessionWarning === "transcript unavailable for this thread",
    sessionWarning || "fresh session read failed",
  );
  const { hosts: reconnectedHosts } = await gatewayRequest("/api/hosts");
  const reconnectedHost = reconnectedHosts.find((entry) => entry.id === host.id);
  assert.equal(
    reconnectedHost?.status,
    "online",
    `Host did not reconnect: ${JSON.stringify({ host: reconnectedHost, session: reconnectedSession })}`,
  );
  assert.equal(reconnectedSession.id, sessionId);
  assert.equal(reconnectedSession.cwd, productWorkspace);
  assert.equal(remoteRuntimes().length, 1, "reconnect should create exactly one app-server");
  const pendingAfterReconnect = await gatewayRequest(`/api/hosts/${host.id}/requests`);
  assert.deepEqual(pendingAfterReconnect.requests, [], "reconnect must not replay the disconnected approval");
  assert.equal(pendingAfterReconnect.connected, true);
  assert.equal(pendingAfterReconnect.hostStatus, "online");
  const reconnectStreamResponse = await fetch(`${gatewayUrl}${sessionsPath}/${sessionId}/stream`, {
    headers: { accept: "text/event-stream", cookie: gatewayCookie },
    signal: AbortSignal.timeout(timeoutMs),
  });
  assert.equal(reconnectStreamResponse.status, 200);
  assert.ok(reconnectStreamResponse.body);
  const reconnectStream = createSseQueue(reconnectStreamResponse.body);
  const reconnectState = await reconnectStream.waitFor(
    (event) => event.event === "request-state",
    "request state after SSH reconnect",
  );
  assert.deepEqual(reconnectState.data, { requests: [] });
  assert.equal(JSON.stringify(reconnectState).includes(String(productApprovalId)), false);
  await reconnectStream.close();
  console.log(`Gateway invalidated disconnected approval ${productApprovalId} without replay.`);
  console.log(`Gateway reconnected to SSH and read the same thread ${sessionId}.`);

  await stopRemoteProcess(sshd, `${remoteRoot}/sshd.pid`, sshConfigPath, "root");
  sshd = undefined;
  await until(async () => {
    const { hosts } = await gatewayRequest("/api/hosts");
    return hosts.find((entry) => entry.id === host.id)?.status === "offline";
  }, "Gateway observes SSH server outage");
  await until(() => remoteRuntimes().length === 0, "SSH server outage releases remote app-server");

  sshd = startSshd();
  await until(() => {
    assertRunning(sshd);
    try {
      return runWsl("ss -H -ltn").split(/\r?\n/).some((line) => line.includes(`:${sshPort}`));
    } catch {
      return false;
    }
  }, "temporary sshd recovery");
  const { models: recoveredModels, warning: recoveredModelWarning } =
    await gatewayRequest(`/api/hosts/${host.id}/models`);
  assert.ok(recoveredModels.length > 0, recoveredModelWarning || "recovered Codex model list is empty");
  const { session: recoveredSession, warning: recoveredSessionWarning } =
    await gatewayRequest(`${sessionsPath}/${sessionId}?fresh=1`);
  assert.ok(
    recoveredSessionWarning === null || recoveredSessionWarning === "transcript unavailable for this thread",
    recoveredSessionWarning || "fresh session read after sshd recovery failed",
  );
  const { hosts: recoveredHosts } = await gatewayRequest("/api/hosts");
  const recoveredHost = recoveredHosts.find((entry) => entry.id === host.id);
  assert.equal(
    recoveredHost?.status,
    "online",
    `Host did not recover after SSH server restart: ${JSON.stringify({ host: recoveredHost, session: recoveredSession })}`,
  );
  assert.equal(recoveredSession.id, sessionId);
  assert.equal(recoveredSession.cwd, productWorkspace);
  assert.equal(remoteRuntimes().length, 1, "SSH server recovery should create exactly one app-server");
  console.log(`Gateway recovered SSH server outage and read the same thread ${sessionId}.`);

  productGateway.child.stdin.end("shutdown\n");
  const [gatewayExit] = await Promise.race([
    productGateway.done,
    delay(9000, [null], { ref: false }),
  ]);
  assert.equal(gatewayExit, 0, productGateway.stderr || productGateway.stdout);
  await until(() => remoteRuntimes().length === 0 && !runWsl("ss -H -ltn")
    .split(/\r?\n/).some((line) => line.trim().split(/\s+/)[3] === `127.0.0.1:${remotePort}`),
  "product remote process and listener released");
  if (productModelTunnel) {
    productModelTunnel.child.kill();
    await productModelTunnel.done;
    productModelTunnel = undefined;
  }

  if (productOnly) {
    resultProven = true;
    console.log("Product HostConnection SSH observer and managed-runtime cleanup passed.");
  } else {
  remoteAppUrl = `ws://127.0.0.1:${appPort}`;
  runWsl(`printf '%s' ${shellQuote(Buffer.from(modelConfig({ discoverCatalog: true })).toString("base64"))} | base64 -d > ${shellQuote(`${remoteRoot}/home/config.toml`)}`);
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
  await until(() => {
    assertRunning(tunnel);
    try {
      return runWsl("ss -H -ltn").split(/\r?\n/)
        .some((line) => line.trim().split(/\s+/)[3] === `127.0.0.1:${remoteModelPort}`);
    } catch {
      return false;
    }
  }, "SSH remote-forward model catalog readiness");

  appServer = start("wsl.exe", wslBashArgs(
    `echo $$ > ${shellQuote(`${remoteRoot}/app.pid`)}; exec env CODEX_HOME=${shellQuote(`${remoteRoot}/home`)} CODEX_SSH_FIXTURE_KEY=${shellQuote(modelKey)} ${shellQuote(remoteCodex)} app-server --listen ${shellQuote(remoteAppUrl)} --ws-auth capability-token --ws-token-sha256 ${shellQuote(appTokenHash)}`,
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
    sandbox: "read-only",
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
  assert.ok(
    modelCatalogRequests.some((request) => request.authorizationPresent),
    `Codex did not load the authenticated fixture model catalog: ${JSON.stringify(modelCatalogRequests)}`,
  );
  assert.equal(
    JSON.parse(modelBodies.find((body) => body.includes(approvalPrompt))).model,
    "gpt-5.2",
    "the command approval turn must use the fixture model",
  );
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
  const [commandPtyCode] = await pty.done;
  assert.equal(commandPtyCode, 0, pty.stderr);
  pty = undefined;

  const { thread: fileThread } = await observer.rpc("thread/start", {
    cwd: workspace,
    sandbox: "read-only",
    approvalPolicy: "on-request",
  });
  const fileSeedStart = observer.messages.length;
  const fileSeed = await observer.rpc("turn/start", {
    threadId: fileThread.id,
    input: textInput("Smoke: seed file approval fixture"),
  });
  await until(() => observer.messages.slice(fileSeedStart).some((event) =>
    event.method === "turn/completed" && event.params.threadId === fileThread.id
    && event.params.turn.id === fileSeed.turn.id),
  "remote file approval seed turn");

  pty = start(smoke, [codex, "--shared-observed", appUrl, fileThread.id], {
    cwd: root,
    env: { ...process.env, CODEX_SHARED_FIXTURE_WS_TOKEN: wsToken },
    stdio: ["pipe", "pipe", "pipe"],
  });
  await until(() => {
    assertRunning(pty);
    return pty.stdout.includes(`Fixture thread attached: ${fileThread.id}`);
  }, "native TUI attached for file approval");

  const fileApprovalStart = observer.messages.length;
  const fileTurn = await observer.rpc("turn/start", {
    threadId: fileThread.id,
    input: textInput(fileApprovalPrompt),
  });
  await until(
    () => {
      if (modelFixtureError) throw modelFixtureError;
      return modelBodies.some((body) => body.includes(fileApprovalPrompt));
    },
    "synthetic file approval response",
    timeoutMs,
      () => JSON.stringify({
      modelRequestCount: modelBodies.length,
        lastModelRequest: modelBodies.length
          ? summarizeModelRequest(modelBodies.at(-1))
          : null,
      tuiExitCode: pty.child.exitCode,
        tuiStdoutTail: pty.stdout.slice(-1600),
        tuiStderrTail: pty.stderr.slice(-1200),
        observerTail: observer.messages.slice(fileApprovalStart)
          .filter((message) => !["thread/tokenUsage/updated", "account/rateLimits/updated"]
            .includes(message.method))
          .slice(-30)
          .map((message) => ({
        method: message.method,
        threadId: message.params?.threadId,
          turnId: message.params?.turn?.id,
          itemType: message.params?.item?.type,
          itemStatus: message.params?.item?.status,
          warning: message.params?.message,
          error: message.params?.error,
      })),
    }),
  );
  const fileApproval = await until(
    () => observer.messages.slice(fileApprovalStart).find((message) =>
      message.method === "item/fileChange/requestApproval"
      && message.params.threadId === fileThread.id),
    "file-change approval delivered to SSH observer",
    timeoutMs,
    () => JSON.stringify({
      turnId: fileTurn.turn.id,
      modelRequestCount: modelBodies.length,
      lastModelRequest: modelBodies.length
        ? summarizeModelRequest(modelBodies.at(-1))
        : null,
      tuiExitCode: pty.child.exitCode,
      tuiStdoutTail: pty.stdout.slice(-1600),
      tuiStderrTail: pty.stderr.slice(-1200),
      events: observer.messages.slice(fileApprovalStart)
        .filter((message) => !["thread/tokenUsage/updated", "account/rateLimits/updated"]
          .includes(message.method))
        .slice(-30)
        .map((message) => ({
        method: message.method,
        threadId: message.params?.threadId,
        turnId: message.params?.turn?.id,
        itemType: message.params?.item?.type,
        itemStatus: message.params?.item?.status,
        error: message.params?.error,
      })),
      fileMarkerExists: runWsl(
        `test -e ${shellQuote(`${workspace}/file-approval-executed.txt`)} && echo yes || echo no`,
      ).trim().endsWith("yes"),
    }),
  );
  for (const field of ["itemId", "turnId", "threadId", "startedAtMs"]) {
    assert.ok(fileApproval.params[field], `file-change approval must include ${field}`);
  }
  observer.respond(fileApproval.id, { decision: "cancel" });
  await until(() => observer.messages.slice(fileApprovalStart).some((message) =>
    message.method === "turn/completed" && message.params.threadId === fileThread.id
      && message.params.turn.id === fileTurn.turn.id),
  "file approval turn reaches a terminal event");
  const { thread: finalFileThread } = await observer.rpc("thread/read", { threadId: fileThread.id });
  assert.equal(finalFileThread.status.type, "idle", "file approval thread must return to idle");
  const fileMarker = `${workspace}/file-approval-executed.txt`;
  assert.equal(
    runWsl(`test ! -e ${shellQuote(fileMarker)} && echo MARKER_ABSENT`).trim().split(/\r?\n/).at(-1),
    "MARKER_ABSENT",
    "synthetic file change must not be applied after cancellation",
  );

  pty.child.stdin.end();
  const [ptyCode] = await pty.done;
  assert.equal(ptyCode, 0, pty.stderr);
  pty = undefined;

  const replayThread = await observer.rpc("thread/start", {
    cwd: workspace,
    sandbox: "read-only",
    approvalPolicy: "on-request",
  });
  const replaySeedStart = observer.messages.length;
  const replaySeed = await observer.rpc("turn/start", {
    threadId: replayThread.thread.id,
    input: textInput("Smoke: seed approval reconnect observation"),
  });
  await until(() => observer.messages.slice(replaySeedStart).some((event) =>
    event.method === "turn/completed"
      && event.params.threadId === replayThread.thread.id
      && event.params.turn.id === replaySeed.turn.id),
  "approval reconnect observation seed turn");

  pty = start(smoke, [codex, "--shared-observed", appUrl, replayThread.thread.id], {
    cwd: root,
    env: { ...process.env, CODEX_SHARED_FIXTURE_WS_TOKEN: wsToken },
    stdio: ["pipe", "pipe", "pipe"],
  });
  await until(() => {
    assertRunning(pty);
    return pty.stdout.includes(`Fixture thread attached: ${replayThread.thread.id}`);
  }, "native TUI attached for approval reconnect observation");

  const replayModelRequestCount = modelBodies.length;
  const replayRequestStart = observer.messages.length;
  pty.child.stdin.write("approval\n");
  await until(() => modelBodies.length > replayModelRequestCount
    && modelBodies.slice(replayModelRequestCount).some((body) => body.includes(approvalPrompt)),
  "synthetic approval reconnect observation response");
  const originalApproval = await until(() =>
    observer.messages.slice(replayRequestStart).find((message) =>
      message.id !== undefined
        && message.method === "item/commandExecution/requestApproval"
        && message.params.threadId === replayThread.thread.id),
  "initial approval request before observer reconnect");
  const runtimeBeforeObserverReconnect = remoteRuntimes()[0];
  assert.ok(runtimeBeforeObserverReconnect, "fixture app-server must remain running");
  assert.equal(remoteRuntimes().length, 1);

  await disconnectObserver(observer);
  observer = await connectObserver();

  assertRunning(appServer);
  assert.equal(remoteRuntimes().length, 1, "observer reconnect must not replace app-server");
  assert.equal(
    remoteRuntimes()[0],
    runtimeBeforeObserverReconnect,
    "observer reconnect must reach the same app-server process",
  );
  const replayResume = await observer.rpc("thread/resume", { threadId: replayThread.thread.id });
  assert.equal(replayResume.thread.id, replayThread.thread.id);
  const replayedApproval = await until(
    () => replayedCommandApproval(observer.messages, originalApproval),
    "pending command approval replayed to resumed observer",
    timeoutMs,
    () => JSON.stringify({
      observerTail: observer.messages
        .filter((message) => message.method)
        .slice(-25)
        .map((message) => ({
          id: message.id,
          method: message.method,
          threadId: message.params?.threadId,
        })),
      runtime: remoteRuntimes(),
    }),
  );
  // Compare the pinned provider payload, but reply only using the new socket's request ID.
  assert.deepEqual(
    replayedApproval.params,
    originalApproval.params,
    "replay must keep the original approval payload",
  );
  cancelCommandApproval(observer, replayedApproval);
  await until(
    () => observer.messages.some((message) =>
      message.method === "turn/completed"
        && message.params.threadId === replayThread.thread.id
        && message.params.turn?.id === originalApproval.params.turnId),
    "replayed approval turn reaches a terminal event",
  );
  const { thread: resolvedReplayThread } = await observer.rpc("thread/read", {
    threadId: replayThread.thread.id,
  });
  assert.equal(resolvedReplayThread.status.type, "idle", "replayed approval thread must return to idle");
  assert.equal(
    runWsl(`test ! -e ${shellQuote(marker)} && echo MARKER_ABSENT`).trim().split(/\r?\n/).at(-1),
    "MARKER_ABSENT",
    "synthetic command must not execute after replayed cancellation",
  );

  // Negative path: the first capable observer disconnects without deciding.
  // A second capable resolver resumes and resolves; a later resumed capable
  // client must not receive the already-resolved request again.
  const negativeObserver = await connectObserver();
  const negativeThread = await negativeObserver.rpc("thread/start", {
    cwd: workspace,
    sandbox: "read-only",
    approvalPolicy: "on-request",
  });
  const negativeSeedStart = negativeObserver.messages.length;
  const negativeSeed = await negativeObserver.rpc("turn/start", {
    threadId: negativeThread.thread.id,
    input: textInput("Smoke: seed disconnected resolver fixture"),
  });
  await until(() => negativeObserver.messages.slice(negativeSeedStart).some((event) =>
    event.method === "turn/completed"
      && event.params.threadId === negativeThread.thread.id
      && event.params.turn.id === negativeSeed.turn.id),
  "disconnected resolver seed turn");

  const negativeModelStart = modelBodies.length;
  const negativeTurn = await negativeObserver.rpc("turn/start", {
    threadId: negativeThread.thread.id,
    input: textInput(negativeApprovalPrompt),
  });
  await until(() => modelBodies.length > negativeModelStart
    && modelBodies.slice(negativeModelStart).some((body) => body.includes(negativeApprovalPrompt)),
  "disconnected resolver synthetic approval request");
  const negativeApproval = await until(
    () => negativeObserver.messages.find((message) =>
      message.id !== undefined
        && message.method === "item/commandExecution/requestApproval"
        && message.params?.threadId === negativeThread.thread.id
        && message.params.turnId === negativeTurn.turn.id),
    "first observer receives the pending approval before disconnecting",
  );
  await disconnectObserver(negativeObserver);

  const resolver = await connectObserver();
  const resolverResume = await resolver.rpc("thread/resume", { threadId: negativeThread.thread.id });
  assert.equal(resolverResume.thread.id, negativeThread.thread.id);
  const resolverReplay = await until(
    () => replayedCommandApproval(resolver.messages, negativeApproval),
    "approval replayed to the resolver after the first observer socket closed",
    timeoutMs,
    () => JSON.stringify({
      resolverTail: resolver.messages
        .filter((message) => message.method)
        .slice(-25)
        .map((message) => ({
          id: message.id,
          method: message.method,
          threadId: message.params?.threadId,
        })),
    }),
  );
  assert.deepEqual(resolverReplay.params, negativeApproval.params);
  cancelCommandApproval(resolver, resolverReplay);
  await until(() => resolver.messages.some((message) =>
    message.method === "turn/completed"
      && message.params.threadId === negativeThread.thread.id
      && message.params.turn?.id === negativeTurn.turn.id),
  "resolver-dispatched approval reaches a terminal event");
  const { thread: resolvedNegativeThread } = await resolver.rpc("thread/read", {
    threadId: negativeThread.thread.id,
  });
  assert.equal(resolvedNegativeThread.status.type, "idle");
  assert.equal(
    runWsl(`test ! -e ${shellQuote(marker)} && echo MARKER_ABSENT`).trim().split(/\r?\n/).at(-1),
    "MARKER_ABSENT",
    "synthetic command must not execute after resolver cancellation",
  );

  const lateObserver = await connectObserver();
  const lateResume = await lateObserver.rpc("thread/resume", { threadId: negativeThread.thread.id });
  assert.equal(lateResume.thread.id, negativeThread.thread.id);
  const lateObservationMs = 2_000;
  await delay(lateObservationMs);
  assert.equal(lateObserver.socket.readyState, WebSocket.OPEN, "late observer must remain connected while checking for replay");
  const lateReplays = lateObserver.messages.filter((message) =>
    message.method === "item/commandExecution/requestApproval"
      && message.params?.threadId === negativeThread.thread.id);
  assert.equal(
    lateReplays.length,
    0,
    `resolved approval was replayed to a later resumed capable client: ${JSON.stringify(
      lateReplays.map(({ id, params }) => ({ id, params })),
    )}`,
  );

  assert.equal(remoteRuntimes().length, 1);
  assert.equal(
    remoteRuntimes()[0],
    runtimeBeforeObserverReconnect,
    "the same app-server process must remain through replay and resolution",
  );
  console.log(JSON.stringify({
    observation: "same-runtime-approval-replay",
    appServerPid: runtimeBeforeObserverReconnect.trim().split(/\s+/)[0],
    observationWindowMs: lateObservationMs,
    positive: {
      threadId: replayThread.thread.id,
      originalNativeRequestId: originalApproval.id,
      replayedNativeRequestId: replayedApproval.id,
      availableDecisions: replayedApproval.params.availableDecisions,
      payloadReplayed: true,
      markerAbsent: true,
    },
    negative: {
      threadId: negativeThread.thread.id,
      originalNativeRequestId: negativeApproval.id,
      replayedNativeRequestId: resolverReplay.id,
      laterReplayCount: lateReplays.length,
      markerAbsent: true,
    },
    hubHandleBoundary:
      "not covered here; HostConnection fixtures and product stale-approval smoke cover Hub UUID invalidation",
  }));

  pty.child.stdin.end();
  pty = undefined;

  await stopRemoteProcess(appServer, `${remoteRoot}/app.pid`, remoteAppUrl);
  appServer = undefined;
  remoteAppUrl = undefined;
  assert.equal(
    runWsl(`test ! -e ${shellQuote(marker)} && echo MARKER_ABSENT`).trim().split(/\r?\n/).at(-1),
    "MARKER_ABSENT",
    "synthetic command marker must remain absent after app-server shutdown",
  );
  assert.equal(
    runWsl(`test ! -e ${shellQuote(fileMarker)} && echo MARKER_ABSENT`).trim().split(/\r?\n/).at(-1),
    "MARKER_ABSENT",
    "synthetic file change marker must remain absent after app-server shutdown",
  );
  console.log(`SSH command and file-change approval cancellation passed for thread ${threadId}; command decisions: ${approval.params.availableDecisions.join(", ")}; file decision: cancel.`);
  resultProven = true;
  }
} catch (error) {
  console.error(error);
  console.error(JSON.stringify({
    modelRequestCount: modelBodies.length,
    lastModelRequest: modelBodies.length ? summarizeModelRequest(modelBodies.at(-1)) : null,
    modelFixtureError: modelFixtureError?.message ?? null,
    gatewayStdoutTail: productGateway?.stdout?.slice(-2000) ?? "",
    gatewayStderrTail: productGateway?.stderr?.slice(-3000) ?? "",
  }));
  process.exitCode = 1;
} finally {
  await cleanup();
}
