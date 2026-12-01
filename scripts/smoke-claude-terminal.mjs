import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";

const repo = path.resolve(import.meta.dirname, "..");
const root = await fs.mkdtemp(path.join(os.tmpdir(), "aiaw-claude-terminal-smoke-"));
const dataDir = path.join(root, "hub-data");
const configDir = path.join(root, "claude-config");
const workspace = path.join(root, "workspace");
const nativeId = "smoke-session";
const fixture = path.join(repo, "scripts", "fixtures", "claude-cli-fixture.mjs");
const children = [];
let hub;
let hubOutput = "";
let cookie = "";
let terminalOutput = "";
const frames = [];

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

async function waitFor(read, label, timeout = 15_000) {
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

async function fixtureBinary() {
  const fixtureCopy = path.join(root, "claude-cli-fixture.mjs");
  await fs.copyFile(fixture, fixtureCopy);
  if (process.platform === "win32") {
    const wrapper = path.join(root, "claude-fixture.cmd");
    await fs.writeFile(wrapper, `@echo off\r\n"${process.execPath}" "${fixtureCopy}" %*\r\n`, "utf8");
    return wrapper;
  }
  const wrapper = path.join(root, "claude-fixture.sh");
  await fs.writeFile(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${fixtureCopy}" "$@"\n`, "utf8");
  await fs.chmod(wrapper, 0o700);
  return wrapper;
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  child.kill();
  await Promise.race([once(child, "close"), new Promise((resolve) => setTimeout(resolve, 2_000))]);
}

try {
  await Promise.all([
    fs.mkdir(dataDir, { recursive: true }),
    fs.mkdir(configDir, { recursive: true }),
    fs.mkdir(workspace, { recursive: true }),
  ]);
  const projectDir = path.join(configDir, "projects", "fixture-project");
  await fs.mkdir(projectDir, { recursive: true });
  await fs.writeFile(
    path.join(projectDir, `${nativeId}.jsonl`),
    `${JSON.stringify({
      type: "user",
      uuid: "seed-user",
      timestamp: "2026-11-30T00:00:00.000Z",
      cwd: workspace,
      message: { role: "user", content: [{ type: "text", text: "seed" }] },
    })}\n`,
  );

  const binary = await fixtureBinary();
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
    // Keep the descriptor dependent on the Host field so clearing it proves
    // the local-only capability really flips.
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
    body: { username: "claude-smoke", password: "fixture-password-123" },
  });
  const { host } = await call(base, "/api/hosts", {
    method: "POST",
    body: { name: "isolated Claude fixture", kind: "local", claudeHome: configDir, claudeBin: binary },
  });
  const claudeDescriptor = () =>
    call(base, `/api/providers/claude-code?hostId=${host.id}`);
  assert.equal((await claudeDescriptor()).capabilities.terminal, "supported");
  await call(base, `/api/hosts/${host.id}`, { method: "PATCH", body: { claudeBin: null } });
  assert.equal((await claudeDescriptor()).capabilities.terminal, "unsupported");
  await call(base, `/api/hosts/${host.id}`, { method: "PATCH", body: { claudeBin: binary } });
  assert.equal((await claudeDescriptor()).capabilities.terminal, "supported");
  const { workspace: workspaceRecord } = await call(base, "/api/workspaces", {
    method: "POST",
    body: { hostId: host.id, cwd: workspace, kind: "checkout" },
  });
  await call(base, `/api/workspaces/${workspaceRecord.id}/verify`, { method: "POST", body: {} });

  const sessionId = `claude:${nativeId}`;
  const attach = async (terminalId) => {
    const socket = new WebSocket(terminalUrl(base, host.id, sessionId, terminalId), { headers: { cookie } });
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString());
      frames.push(frame);
      if (frame.type === "output") terminalOutput = (terminalOutput + frame.data).slice(-64_000);
    });
    await once(socket, "open");
    await waitFor(() => frames.some((frame) => frame.type === "ready" && frame.terminalId === terminalId), "terminal ready");
    return socket;
  };
  let socket = await attach((await call(base, `/api/hosts/${host.id}/sessions/${encodeURIComponent(sessionId)}/terminal`, {
    method: "POST",
    body: {},
  })).terminalId);
  await waitFor(() => terminalOutput.includes(`CLAUDE_FIXTURE_READY ${nativeId}`), "fixture ready output");
  socket.send(JSON.stringify({ type: "input", id: "first", data: "first smoke prompt\r" }));
  await waitFor(() => frames.some((frame) => frame.type === "input-ack" && frame.id === "first"), "first input acknowledgement");
  await waitFor(() => terminalOutput.includes("CLAUDE_FIXTURE_REPLY fixture:first smoke prompt"), "first fixture reply");
  socket.close();
  await once(socket, "close");

  terminalOutput = "";
  frames.length = 0;
  const resumed = await call(base, `/api/hosts/${host.id}/sessions/${encodeURIComponent(sessionId)}/terminal`, {
    method: "POST",
    body: {},
  });
  socket = await attach(resumed.terminalId);
  await waitFor(() => terminalOutput.includes("CLAUDE_FIXTURE_READY"), "reconnected fixture ready");
  socket.send(JSON.stringify({ type: "input", id: "second", data: "second smoke prompt\r" }));
  await waitFor(() => frames.some((frame) => frame.type === "input-ack" && frame.id === "second"), "second input acknowledgement");
  await waitFor(() => terminalOutput.includes("CLAUDE_FIXTURE_REPLY fixture:second smoke prompt"), "second fixture reply");
  socket.close();
  await once(socket, "close");

  const transcript = await call(base, `/api/hosts/${host.id}/sessions/${encodeURIComponent(sessionId)}?turns=10`);
  const assistantText = JSON.stringify(transcript);
  assert.match(assistantText, /fixture:first smoke prompt/);
  assert.match(assistantText, /fixture:second smoke prompt/);
  await call(base, `/api/hosts/${host.id}/sessions/${encodeURIComponent(sessionId)}/terminal`, { method: "DELETE" });
  console.log(JSON.stringify({
    ok: true,
    smoke: "claude-terminal",
    gateway: true,
    authenticatedWebSocket: true,
    resume: true,
    reconnect: true,
    transcriptWritten: true,
    realClaude: false,
  }, null, 2));
} catch (error) {
  console.error(`Claude terminal smoke failed: ${error instanceof Error ? error.message : String(error)}`);
  if (hubOutput) console.error(hubOutput);
  process.exitCode = 1;
} finally {
  for (const child of children) await stopChild(child);
  await fs.rm(root, { recursive: true, force: true }).catch(() => {});
}
