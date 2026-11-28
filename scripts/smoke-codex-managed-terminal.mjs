import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import WebSocket from "ws";

const repo = path.resolve(import.meta.dirname, "..");
const codex = path.resolve(process.argv[2] ?? process.env.CODEX_BIN ?? "");
assert.ok(await fs.stat(codex).catch(() => null), "Pass the native Codex executable path");
const root = await fs.mkdtemp(path.join(os.tmpdir(), "workspace-managed-terminal-"));
const dataDir = path.join(root, "data");
const codexHome = path.join(root, "codex-home");
const workspace = path.join(root, "workspace");
await Promise.all([fs.mkdir(dataDir), fs.mkdir(codexHome), fs.mkdir(workspace)]);
const modelKey = crypto.randomBytes(32).toString("hex");
let modelRequests = 0;
let finishModelRequest;
const modelRequest = new Promise((resolve) => { finishModelRequest = resolve; });
const modelServer = http.createServer(async (request, response) => {
  if (request.method !== "POST" || request.url !== "/v1/responses") {
    response.writeHead(404).end();
    return;
  }
  if (request.headers.authorization !== `Bearer ${modelKey}`) {
    response.writeHead(401).end();
    return;
  }
  for await (const _chunk of request) {
    // Consume the synthetic request without retaining prompt contents.
  }
  modelRequests += 1;
  const result = {
    id: `resp_terminal_fixture_${modelRequests}`,
    object: "response",
    status: "completed",
    output: [],
    usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
  };
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end([
    "event: response.created",
    `data: ${JSON.stringify({ type: "response.created", response: { ...result, status: "in_progress", output: [] } })}`,
    "",
    "event: response.completed",
    `data: ${JSON.stringify({ type: "response.completed", response: result })}`,
    "",
    "",
  ].join("\n"));
  finishModelRequest();
});
modelServer.listen(0, "127.0.0.1");
await once(modelServer, "listening");
const modelPort = modelServer.address().port;
await fs.writeFile(path.join(codexHome, "config.toml"), `
model = "gpt-5.2"
model_provider = "terminal_fixture"
check_for_update_on_startup = false

[model_providers.terminal_fixture]
name = "Terminal fixture"
base_url = "http://127.0.0.1:${modelPort}/v1"
env_key = "CODEX_TERMINAL_FIXTURE_KEY"
wire_api = "responses"
`);

const reservation = http.createServer();
reservation.listen(0, "127.0.0.1");
await once(reservation, "listening");
const port = reservation.address().port;
await new Promise((resolve, reject) => reservation.close((error) => error ? reject(error) : resolve()));
const base = `http://127.0.0.1:${port}`;
const childEnv = { ...process.env };
childEnv.CODEX_TERMINAL_FIXTURE_KEY = modelKey;
for (const key of Object.keys(childEnv)) {
  if (/^(OPENAI_API_KEY|CODEX_API_KEY|CODEX_ACCESS_TOKEN|HTTPS?_PROXY|ALL_PROXY)$/i.test(key)) {
    delete childEnv[key];
  }
}
let child;
let childDone;
let serverOutput = "";
function startHub() {
  child = spawn(process.execPath, ["server/dist/index.js"], {
    cwd: repo,
    env: {
      ...childEnv,
      PORT: String(port),
      HOST: "127.0.0.1",
      CODEX_HUB_DATA: dataDir,
      CODEX_HUB_WEB: path.join(repo, "web", "dist"),
      CODEX_HUB_ALLOW_INITIAL_SETUP: "1",
      CODEX_HUB_CODEX_BIN: codex,
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  childDone = once(child, "close");
  child.stdout.on("data", (data) => { serverOutput = (serverOutput + data).slice(-16_384); });
  child.stderr.on("data", (data) => { serverOutput = (serverOutput + data).slice(-16_384); });
}

async function stopHub() {
  if (child.exitCode !== null) return;
  child.stdin.end("shutdown\n");
  const exited = await Promise.race([
    childDone.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 3_000)),
  ]);
  if (!exited) child.kill();
  await childDone;
}

let cookie = "";
let output = "";
let frames = [];

function readableTerminalOutput(value) {
  return value
    .replace(/\x1B\][^\x07]*(?:\x07|\x1B\\)/g, "")
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x08\x0B-\x1F\x7F]/g, "")
    .slice(-6_000);
}

function hasReadonlySessionStatus(value, sessionId) {
  const plain = readableTerminalOutput(value);
  return plain.includes(sessionId) && /Read\s*Only/i.test(plain);
}

startHub();

async function until(read, label, timeout = 25_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    if (child.exitCode !== null) throw new Error(`Hub exited during ${label}:\n${serverOutput}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const detail = output ? `\nRecent terminal output:\n${readableTerminalOutput(output)}` : "";
  throw new Error(`Timed out: ${label}${detail}`);
}

async function call(route, input) {
  const response = await fetch(`${base}${route}`, {
    ...input,
    headers: {
      ...(input?.body ? { "content-type": "application/json" } : {}),
      ...(cookie ? { cookie } : {}),
      ...input?.headers,
    },
    body: input?.body ? JSON.stringify(input.body) : undefined,
  });
  const setCookie = response.headers.getSetCookie?.().find((value) => value.startsWith("ch_session="));
  if (setCookie) cookie = setCookie.split(";")[0];
  const text = await response.text();
  let body = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* preserve text */
  }
  assert.ok(response.ok, `${input?.method ?? "GET"} ${route}: ${response.status} ${JSON.stringify(body)}`);
  return body;
}

let socket;
try {
  await until(async () => {
    try {
      const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(500) });
      return response.ok;
    } catch {
      return false;
    }
  }, "Hub health");

  await call("/api/auth/setup", {
    method: "POST",
    body: { username: "terminal-smoke", password: crypto.randomBytes(18).toString("hex") },
  });
  const { host } = await call("/api/hosts", {
    method: "POST",
    body: { name: "isolated local Codex", kind: "local", codexBin: codex, codexHome },
  });
  const { project } = await call("/api/projects", {
    method: "POST",
    body: { name: "Terminal smoke" },
  });
  const { workspace: workspaceRecord } = await call("/api/workspaces", {
    method: "POST",
    body: { projectId: project.id, hostId: host.id, cwd: workspace, kind: "checkout" },
  });
  const { session } = await call(`/api/hosts/${host.id}/sessions`, {
    method: "POST",
    body: { provider: "codex", workspaceId: workspaceRecord.id, permission: "readonly" },
  });
  const inputControlPath = `/api/hosts/${host.id}/sessions/${session.id}/input-control`;
  const prematureTerminal = await fetch(`${base}/api/hosts/${host.id}/sessions/${session.id}/terminal`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: "{}",
  });
  const prematureBody = await prematureTerminal.json();
  assert.equal(prematureTerminal.status, 409);
  assert.match(prematureBody.error, /first message in chat/i);
  assert.deepEqual(await call(inputControlPath), {
    managed: true,
    channel: "structured",
    state: "ready",
  });
  await call(`/api/hosts/${host.id}/sessions/${session.id}/messages`, {
    method: "POST",
    body: { text: "Synthetic seed turn for native PTY smoke", permission: "readonly" },
  });
  await until(() => modelRequests === 1, "loopback-only seed turn");
  await Promise.race([
    modelRequest,
    new Promise((_, reject) => setTimeout(() => reject(new Error("Synthetic model request did not finish")), 5_000)),
  ]);
  await new Promise((resolve) => setTimeout(resolve, 250));

  const { terminalId } = await call(`/api/hosts/${host.id}/sessions/${session.id}/terminal`, {
    method: "POST",
    body: {},
  });
  assert.deepEqual(await call(inputControlPath), {
    managed: true,
    channel: "pty",
    state: "ready",
  });

  const terminalUrl = new URL(
    `/api/hosts/${host.id}/sessions/${session.id}/terminal/socket?terminalId=${terminalId}`,
    base,
  );
  terminalUrl.protocol = "ws:";
  socket = new WebSocket(terminalUrl, { headers: { cookie } });
  frames = [];
  socket.on("message", (data) => {
    const frame = JSON.parse(data.toString());
    frames.push(frame);
    if (frame.type === "output") output = (output + frame.data).slice(-128_000);
  });
  await once(socket, "open");
  await until(() => frames.some((frame) => frame.type === "ready"), "terminal attachment");
  await until(() => output.includes("for shortcuts"), "native Codex TUI");
  const slashOutputStart = output.length;
  let inputId = crypto.randomUUID();
  socket.send(JSON.stringify({ type: "input", id: inputId, data: "/" }));
  await until(() => frames.some((frame) => frame.type === "input-ack" && frame.id === inputId), "slash input acknowledgement");
  await until(
    () => output.slice(slashOutputStart).includes("show current session configuration"),
    "native slash picker",
  );
  const statusOutputStart = output.length;
  inputId = crypto.randomUUID();
  socket.send(JSON.stringify({ type: "input", id: inputId, data: "status" }));
  await until(() => frames.some((frame) => frame.type === "input-ack" && frame.id === inputId), "status text acknowledgement");
  await until(
    () => output.slice(statusOutputStart).includes("› /status"),
    "native status command selection",
  );
  inputId = crypto.randomUUID();
  socket.send(JSON.stringify({ type: "input", id: inputId, data: "\r" }));
  await until(() => frames.some((frame) => frame.type === "input-ack" && frame.id === inputId), "status submit acknowledgement");
  await until(() => {
    return hasReadonlySessionStatus(output, session.id);
  }, "session status output");

  await stopHub();
  socket = null;
  startHub();
  await until(async () => {
    try {
      const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(500) });
      return response.ok;
    } catch {
      return false;
    }
  }, "Hub restart");
  assert.deepEqual(await call(inputControlPath), {
    managed: true,
    channel: "pty",
    state: "ready",
  });

  const resumedTerminal = await call(`/api/hosts/${host.id}/sessions/${session.id}/terminal`, {
    method: "POST",
    body: {},
  });
  assert.notEqual(resumedTerminal.terminalId, terminalId);
  output = "";
  frames = [];
  const resumedUrl = new URL(
    `/api/hosts/${host.id}/sessions/${session.id}/terminal/socket?terminalId=${resumedTerminal.terminalId}`,
    base,
  );
  resumedUrl.protocol = "ws:";
  socket = new WebSocket(resumedUrl, { headers: { cookie } });
  socket.on("message", (data) => {
    const frame = JSON.parse(data.toString());
    frames.push(frame);
    if (frame.type === "output") output = (output + frame.data).slice(-128_000);
  });
  await once(socket, "open");
  await until(() => frames.some((frame) => frame.type === "ready"), "terminal reattachment after Gateway restart");
  await until(() => output.includes("for shortcuts"), "resumed native Codex TUI");
  const resumedSlashStart = output.length;
  inputId = crypto.randomUUID();
  socket.send(JSON.stringify({ type: "input", id: inputId, data: "/" }));
  await until(() => frames.some((frame) => frame.type === "input-ack" && frame.id === inputId), "resumed slash input acknowledgement");
  await until(
    () => output.slice(resumedSlashStart).includes("show current session configuration"),
    "resumed native slash picker",
  );
  inputId = crypto.randomUUID();
  socket.send(JSON.stringify({ type: "input", id: inputId, data: "status" }));
  await until(() => frames.some((frame) => frame.type === "input-ack" && frame.id === inputId), "resumed status selection acknowledgement");
  await until(() => output.slice(resumedSlashStart).includes("› /status"), "resumed status command selection");
  inputId = crypto.randomUUID();
  socket.send(JSON.stringify({ type: "input", id: inputId, data: "\r" }));
  await until(() => frames.some((frame) => frame.type === "input-ack" && frame.id === inputId), "resumed status submit acknowledgement");
  await until(() => hasReadonlySessionStatus(output, session.id), "resumed session status output");

  const stopped = await call(`/api/hosts/${host.id}/sessions/${session.id}/terminal`, {
    method: "DELETE",
  });
  assert.equal(stopped.ok, true);
  assert.deepEqual(await call(inputControlPath), {
    managed: true,
    channel: "structured",
    state: "ready",
  });
  console.log("Managed Codex TUI survived a Gateway restart, resumed through authenticated PTY, and returned input control.");
} finally {
  socket?.close();
  const modelClosed = once(modelServer, "close");
  modelServer.close();
  modelServer.closeAllConnections();
  await modelClosed;
  if (child && child.exitCode === null) await stopHub();
  await childDone?.catch(() => {});
  const target = await fs.realpath(root);
  assert.equal(path.dirname(target), await fs.realpath(os.tmpdir()));
  assert.match(path.basename(target), /^workspace-managed-terminal-/);
  await fs.rm(target, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
}
