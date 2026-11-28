import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";

const loopback = "127.0.0.1";
const timeoutMs = 20_000;

async function until(read, label, timeout = timeoutMs) {
  const deadline = Date.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await delay(50);
  } while (Date.now() < deadline);
  throw new Error(`Timed out: ${label}`);
}

async function listen(server) {
  server.listen(0, loopback);
  await once(server, "listening");
  return server.address().port;
}

async function closeServer(server) {
  if (server.listening) {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
}

const [codexArg, smokeArg] = process.argv.slice(2);
assert.ok(codexArg && smokeArg, "Pass the native Codex and Rust smoke executables");
const [codex, smoke] = await Promise.all([realpath(codexArg), realpath(smokeArg)]);
const root = await mkdtemp(join(tmpdir(), "workspace-codex-shared-"));
const cwd = join(root, "workspace");
const home = join(root, "home");
const token = randomBytes(32).toString("hex");
const modelKey = randomBytes(32).toString("hex");
const env = {
  ...process.env,
  CODEX_HOME: home,
  CODEX_SHARED_FIXTURE_KEY: modelKey,
  CODEX_SHARED_FIXTURE_WS_TOKEN: token,
};
for (const key of Object.keys(env)) {
  if (/^(OPENAI_API_KEY|CODEX_API_KEY|CODEX_ACCESS_TOKEN|HTTPS?_PROXY|ALL_PROXY)$/i.test(key)) {
    delete env[key];
  }
}
const children = new Set();
const sockets = new Set();
const modelBodies = [];
const structured = "Smoke: structured input while native PTY is connected";
const approvalPrompt = "Smoke: request approval fixture";
const modelGate = Promise.withResolvers();
const model = http.createServer(async (req, res) => {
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
  const id = `resp_fixture_${modelBodies.push(body)}`;
  if (body.includes(structured)) await modelGate.promise;
  const approvalWasAlreadyRequested = modelBodies
    .slice(0, -1)
    .some((previous) => previous.includes(approvalPrompt));
  const output = body.includes(approvalPrompt) && !approvalWasAlreadyRequested
    ? [{
        type: "function_call",
        id: `fc_fixture_${modelBodies.length}`,
        call_id: `call_fixture_${modelBodies.length}`,
        name: "exec_command",
        arguments: JSON.stringify({
          cmd: "echo smoke-approval-executed > approval-executed.txt",
          sandbox_permissions: "require_escalated",
          justification: "Offline approval visibility fixture.",
        }),
      }]
    : [];
  res.writeHead(200, { "content-type": "text/event-stream" });
  const response = { id, object: "response", status: "in_progress", output: [] };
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
  for (const [type, event] of events) {
    res.write(`event: ${type}\ndata: ${JSON.stringify(event)}\n\n`);
  }
  res.end();
});

function start(bin, args) {
  const child = spawn(bin, args, { cwd, env, windowsHide: true });
  const process = { child, done: once(child, "close"), stdout: "", stderr: "" };
  // Surface spawn/exit failures during polling; cleanup also waits for close.
  process.done.catch((error) => { process.stderr += error.message; });
  child.stdout.on("data", (data) => { process.stdout = (process.stdout + data).slice(-8192); });
  child.stderr.on("data", (data) => { process.stderr = (process.stderr + data).slice(-8192); });
  children.add(process);
  return process;
}

function running(process) {
  assert.equal(process.child.exitCode, null, process.stderr || process.stdout);
}

async function connect(url, name, { requiredHumanApproval = false } = {}) {
  const socket = new WebSocket(url, {
    handshakeTimeout: 5000,
    headers: { Authorization: `Bearer ${token}` },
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
      `${name} ${method}`,
    );
    if (message.error) throw new Error(`${name} ${method}: ${message.error.message}`);
    return message.result;
  }
  await rpc("initialize", {
    clientInfo: { name, version: "0.1.0" },
    capabilities: { experimentalApi: true, requiredHumanApproval },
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
const completed = (client, threadId, turnId) => client.messages.some((event) =>
  event.method === "turn/completed" && event.params.threadId === threadId
  && event.params.turn.status === "completed" && (!turnId || event.params.turn.id === turnId));

try {
  await Promise.all([mkdir(cwd), mkdir(home)]);
  const modelPort = await listen(model);
  await writeFile(join(home, "config.toml"), `
model = "gpt-5.2"
model_provider = "shared_fixture"
check_for_update_on_startup = false

[model_providers.shared_fixture]
name = "Shared session fixture"
base_url = "http://${loopback}:${modelPort}/v1"
env_key = "CODEX_SHARED_FIXTURE_KEY"
wire_api = "responses"
`);
  const reservation = http.createServer();
  const port = await listen(reservation);
  await closeServer(reservation);
  const url = `ws://${loopback}:${port}`;
  const backend = start(codex, [
    "app-server", "--listen", url,
    "--ws-auth", "capability-token",
    "--ws-token-sha256", createHash("sha256").update(token).digest("hex"),
  ]);
  backend.child.stdin.end();
  await until(async () => {
    running(backend);
    return fetch(`http://${loopback}:${port}/readyz`, { signal: AbortSignal.timeout(500) })
      .then((res) => res.ok, () => false);
  }, "isolated app-server");
  const first = await connect(url, "shared-fixture-first");
  const { thread } = await first.rpc("thread/start", {
    cwd,
    sandbox: "workspace-write",
    approvalPolicy: "on-request",
  });
  const threadId = thread.id;
  const submit = (client, text) => client.rpc("turn/start", { threadId, input: textInput(text) });
  const seed = await submit(first, "Smoke: seed fixture session");
  await until(() => completed(first, threadId, seed.turn.id), "fixture seed turn");

  const pty = start(smoke, [codex, "--shared", url, threadId]);
  await until(() => {
    running(pty);
    return pty.stdout.includes(`Fixture thread attached: ${threadId}`);
  }, "native PTY attached to fixture thread");
  const result = await submit(first, structured);
  await until(() => modelBodies.some((body) => body.includes(structured)), "structured turn with attached PTY");
  console.log("Structured input accepted while native PTY is attached to the same thread.");

  const queued = await first.rpc("thread/queue/add", {
    threadId, input: textInput("Smoke: queued input that must not run"), clientUserMessageId: "fixture-queued",
  });
  const closed = once(first.socket, "close");
  first.socket.terminate();
  await closed;
  const reconnected = await connect(url, "shared-fixture-reconnected", {
    requiredHumanApproval: true,
  });
  const resumed = await reconnected.rpc("thread/resume", { threadId });
  assert.equal(resumed.thread.id, threadId);
  const readThreadState = async () => {
    const { thread: current } = await reconnected.rpc("thread/read", { threadId });
    assert.equal(current.id, threadId);
    if (current.status.type === "active") assert.ok(Array.isArray(current.status.activeFlags));
    else assert.equal(current.status.type, "idle");
    return current.status;
  };
  const readStatus = async () => (await readThreadState()).type;
  const listQueue = () => reconnected.rpc("thread/queue/list", { threadId, limit: 1 });
  assert.equal(await readStatus(), "active");
  const nonempty = await listQueue();
  assert.equal(nonempty.data.length, 1);
  assert.equal(nonempty.data[0].id, queued.queuedSubmission.id);
  await reconnected.rpc("thread/queue/delete", { threadId, queuedSubmissionId: queued.queuedSubmission.id });
  assert.deepEqual(await listQueue(), { data: [], nextCursor: null });
  assert.equal(await readStatus(), "active");

  modelGate.resolve();
  await until(() => completed(reconnected, threadId, result.turn.id), "structured turn observed after reconnect");
  await until(async () => (await readStatus()) === "idle", "loaded thread status changes to idle");
  assert.deepEqual(await listQueue(), { data: [], nextCursor: null });
  assert.ok(!modelBodies.some((body) => body.includes("Smoke: queued input that must not run")));
  console.log("Reconnected client distinguished active/idle and nonempty/empty queue snapshots.");

  const since = reconnected.messages.length;
  pty.child.stdin.write("send\n");
  await until(() => {
    running(pty);
    return modelBodies.some((body) => body.includes("Smoke: native PTY input"));
  }, "native PTY input");
  await until(
    () => completed({ messages: reconnected.messages.slice(since) }, threadId),
    "native turn observed after reconnect",
  );
  console.log("Native PTY input accepted; reconnected structured client observed its completion.");

  pty.child.stdin.write("approval\n");
  await until(async () => {
    const status = await readThreadState();
    return status.type === "active" && status.activeFlags.includes("waitingOnApproval");
  }, "TUI-originated approval visible in observer thread state");
  await new Promise((resolve) => setTimeout(resolve, 500));
  const approvalRequest = reconnected.messages.find((message) =>
    message.method === "item/commandExecution/requestApproval"
    && message.params.threadId === threadId);
  assert.ok(approvalRequest, "A capable observer must receive the TUI command approval request");
  assert.equal(typeof approvalRequest.id, "number");
  assert.ok(
    approvalRequest.params.availableDecisions.includes("cancel"),
    "The observer must only answer with a decision advertised by the provider",
  );
  reconnected.respond(approvalRequest.id, { decision: "cancel" });
  await until(async () => {
    const status = await readThreadState();
    return status.type === "idle"
      || (status.type === "active" && !status.activeFlags.includes("waitingOnApproval"));
  }, "observer cancellation resolves TUI approval");
  await until(() => completed(reconnected, threadId), "TUI turn completes after approval cancellation");
  await assert.rejects(access(join(cwd, "approval-executed.txt")), { code: "ENOENT" });
  console.log("TUI approval request reached the capable observer; its cancellation was honored without command execution.");

  pty.child.stdin.end();
  const [code] = await pty.done;
  assert.equal(code, 0, pty.stderr);
} finally {
  modelGate.resolve();
  for (const socket of sockets) socket.terminate();
  for (const { child } of children) child.stdin.end();
  for (const { child, done } of [...children].reverse()) {
    try {
      if (child.exitCode === null) {
        const exited = await Promise.race([done.then(() => true), delay(2000, false)]);
        if (!exited) child.kill();
      }
      await done;
    } catch {
      child.kill();
    }
  }
  await closeServer(model);
  await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
}
