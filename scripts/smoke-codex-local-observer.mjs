import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";

const codexArg = process.argv[2] ?? process.env.CODEX_BIN ?? "";
if (!codexArg) {
  console.error("Usage: node scripts/smoke-codex-local-observer.mjs <codex-executable>");
  process.exit(2);
}

const root = await mkdtemp(join(tmpdir(), "codex-local-observer-"));
const home = join(root, "codex-home");
const workspace = join(root, "workspace");
const token = randomBytes(32).toString("hex");
const children = [];
let stderr = "";

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

async function until(read, label, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await delay(50);
  }
  throw new Error(`Timed out: ${label}`);
}

try {
  await Promise.all([mkdir(home), mkdir(workspace)]);
  const port = await freePort();
  const url = `ws://127.0.0.1:${port}`;
  const env = { ...process.env, CODEX_HOME: home };
  for (const key of Object.keys(env)) {
    if (/^(OPENAI_API_KEY|CODEX_API_KEY|CODEX_ACCESS_TOKEN|HTTPS?_PROXY|ALL_PROXY)$/i.test(key)) delete env[key];
  }
  const child = spawn(codexArg, [
    "app-server", "--listen", url,
    "--ws-auth", "capability-token",
    "--ws-token-sha256", createHash("sha256").update(token).digest("hex"),
  ], { cwd: workspace, env, windowsHide: true });
  children.push(child);
  let spawnError = null;
  child.once("error", (error) => { spawnError = error; });
  child.stderr.on("data", (data) => { stderr = (stderr + data.toString()).slice(-4000); });
  await until(async () => {
    if (spawnError) throw spawnError;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/readyz`, {
        signal: AbortSignal.timeout(500),
      });
      return response.ok;
    } catch {
      if (spawnError) throw spawnError;
      return false;
    }
  }, "isolated app-server");

  const socket = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
  const messages = [];
  socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
  await once(socket, "open");
  let id = 0;
  const rpc = async (method, params) => {
    const requestId = ++id;
    socket.send(JSON.stringify({ id: requestId, method, params }));
    const message = await until(() => messages.find((entry) => entry.id === requestId), method);
    if (message.error) throw new Error(`${method}: ${message.error.message}`);
    return message.result;
  };
  await rpc("initialize", {
    clientInfo: { name: "codex-local-observer", version: "0.1.0" },
    capabilities: { experimentalApi: true },
  });
  socket.send(JSON.stringify({ method: "initialized", params: {} }));
  const listed = await rpc("thread/list", {
    limit: 1,
    sortKey: "updated_at",
    sortDirection: "desc",
  });
  assert.ok(listed && typeof listed === "object");
  assert.ok(Array.isArray(listed.data));
  socket.close();
  await once(socket, "close");
  child.kill();
  await once(child, "close");
  console.log(JSON.stringify({
    ok: true,
    observer: "local-app-server",
    readOnly: true,
    initialized: true,
    threadList: true,
    model: false,
    shell: false,
    threadStart: false,
    turnStart: false,
    codexHome: home,
    workspace,
  }, null, 2));
} catch (error) {
  console.error(`Local Codex observer failed closed: ${error.message}`);
  if (stderr) console.error(stderr);
  process.exitCode = 1;
} finally {
  for (const child of children) {
    if (child.exitCode === null) child.kill();
  }
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
