import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { observeCodexNotification } from "../server/dist/codexProtocolObserver.js";

const rawCodex = process.argv[2] ?? process.env.CODEX_BIN;
const codex = rawCodex?.replace(/\^/g, "").replace(/^["']|["']$/g, "");
if (!codex) {
  console.error("Usage: node scripts/smoke-codex-local-turn-observer.mjs <codex.exe>");
  process.exit(2);
}
const root = await mkdtemp(join(tmpdir(), "codex-turn-observer-"));
const home = join(root, "home"); const cwd = join(root, "workspace");
const token = randomBytes(32).toString("hex"); let child; let stderr = "";
const port = await new Promise((resolve, reject) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); }); s.on("error", reject); });
const model = http.createServer(async (req, res) => {
  if (req.method !== "POST" || req.url !== "/v1/responses") { res.writeHead(404).end(); return; }
  for await (const _chunk of req) {}
  const response = { id: "resp_observer", object: "response", status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 } };
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { ...response, status: "in_progress" } })}\n\nevent: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\n`);
});
try {
  await Promise.all([mkdir(home), mkdir(cwd)]);
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  const modelPort = model.address().port;
  await writeFile(join(home, "config.toml"), `model = "gpt-5.2"\nmodel_provider = "observer"\ncheck_for_update_on_startup = false\n[model_providers.observer]\nname = "observer"\nbase_url = "http://127.0.0.1:${modelPort}/v1"\nenv_key = "OBSERVER_KEY"\nwire_api = "responses"\n`);
  const env = { ...process.env, CODEX_HOME: home, OBSERVER_KEY: token };
  for (const k of Object.keys(env)) if (/^(OPENAI_API_KEY|CODEX_API_KEY|CODEX_ACCESS_TOKEN|HTTPS?_PROXY|ALL_PROXY)$/i.test(k)) delete env[k];
  child = spawn(codex, ["app-server", "--listen", `ws://127.0.0.1:${port}`, "--ws-auth", "capability-token", "--ws-token-sha256", createHash("sha256").update(token).digest("hex")], { cwd, env, windowsHide: true });
  const spawnError = new Promise((_, reject) => child.once("error", reject));
  child.stderr.on("data", d => { stderr = (stderr + d).slice(-4000); });
  const readyDeadline = Date.now() + 15000;
  let ready = false;
  while (Date.now() < readyDeadline) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/readyz`)).ok) {
        ready = true;
        break;
      }
    } catch {}
    await Promise.race([
      new Promise(r => setTimeout(r, 100)),
      spawnError,
    ]);
  }
  if (!ready) throw new Error("Codex app-server did not become ready");
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { Authorization: `Bearer ${token}` } }); const msgs = []; ws.on("message", d => msgs.push(JSON.parse(d)));
  await once(ws, "open"); let id = 0; const rpc = async (method, params) => { const rid = ++id; ws.send(JSON.stringify({ id: rid, method, params })); const end = Date.now() + 20000; while (Date.now() < end) { const m = msgs.find(x => x.id === rid); if (m) { if (m.error) throw Error(`${method}: ${m.error.message}`); return m.result; } await new Promise(r => setTimeout(r, 50)); } throw Error(`Timed out: ${method}`); };
  await rpc("initialize", { clientInfo: { name: "turn-observer", version: "0.1.0" }, capabilities: { experimentalApi: true } }); ws.send(JSON.stringify({ method: "initialized", params: {} }));
  const t = await rpc("thread/start", { cwd, sandbox: "workspace-write", approvalPolicy: "never" });
  await rpc("turn/start", { threadId: t.thread.id, input: [{ type: "text", text: "observer synthetic turn", text_elements: [] }] });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && !msgs.some((message) => message.method === "turn/completed")) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  ws.close();
  child.kill();
  const notifications = msgs.filter((message) => typeof message.method === "string");
  const methods = notifications.map((message) => message.method);
  const required = ["turn/started", "turn/completed"];
  const missing = required.filter((method) => !methods.includes(method));
  const observed = notifications
    .map((notification) => observeCodexNotification(notification, 1_700_000_000_000))
    .filter(Boolean);
  const observedMethods = observed.map((event) => event.method);
  const observedMissing = required.filter((method) => !observedMethods.includes(method));
  const itemEvents = observedMethods.filter((method) => /item\/(started|completed)/.test(method));
  const observedKeys = new Set([
    "protocol", "kind", "method", "threadId", "turnId", "itemId", "status",
    "itemType", "errorCode", "error", "at",
  ]);
  const bounded = observed.every((event) => Object.keys(event).every((key) => observedKeys.has(key)));
  const absolutePathLeak = JSON.stringify(observed).includes(root);
  const result = {
    ok: missing.length === 0 && observedMissing.length === 0 && bounded && !absolutePathLeak,
    required,
    missing,
    observedMissing,
    itemEvents,
    itemEventsComplete: itemEvents.length > 0,
    syntheticModel: true,
    externalModel: false,
    shell: false,
    approval: false,
    absolutePathLeak,
  };
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
} catch (e) { console.error(`Turn observer failed closed: ${e.message}`); if (stderr) console.error(stderr); process.exitCode = 1; }
finally {
  if (child && child.exitCode === null) {
    child.kill();
    await Promise.race([
      once(child, "close"),
      new Promise(resolve => setTimeout(resolve, 2000)),
    ]);
  }
  await new Promise(r => model.close(r));
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
