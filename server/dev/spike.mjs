// Protocol spike: start a private app-server over ws:// and exercise the
// read-only RPC surface used by the hub. Prints compact summaries.
import { spawn } from "node:child_process";

const PORT = Number(process.env.SPIKE_PORT || 8811);
const THREAD = process.argv[2] || "";
const MODE = process.argv[3] || "";

const child = spawn("codex", ["app-server", "--listen", `ws://127.0.0.1:${PORT}`], {
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: true,
});
child.stderr.on("data", (d) => process.stderr.write(`[stderr] ${d}`));

await new Promise((r) => setTimeout(r, 2500));

const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
let nextId = 1;
const pending = new Map();
const notifications = [];

ws.addEventListener("message", (event) => {
  const msg = JSON.parse(String(event.data));
  if (msg.method && msg.id !== undefined) return; // server request, ignored
  if (msg.method) {
    notifications.push(msg);
    return;
  }
  const entry = pending.get(msg.id);
  if (!entry) return;
  pending.delete(msg.id);
  if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
  else entry.resolve(msg.result);
});

await new Promise((resolve, reject) => {
  ws.addEventListener("open", resolve);
  ws.addEventListener("error", reject);
});

function request(method, params = {}, timeoutMs = 30000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method} timed out`));
    }, timeoutMs);
    pending.set(id, {
      resolve: (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      reject: (e) => {
        clearTimeout(timer);
        reject(e);
      },
    });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

const init = await request("initialize", {
  clientInfo: { name: "codex_hub_spike", title: "codex-hub spike", version: "0.0.1" },
  capabilities: { experimentalApi: true },
});
console.log("initialize ->", JSON.stringify(init).slice(0, 600));
ws.send(JSON.stringify({ method: "initialized", params: {} }));

const list = await request("thread/list", {
  limit: 8,
  sortKey: "updated_at",
  sortDirection: "desc",
  useStateDbOnly: false,
});
console.log("thread/list keys ->", Object.keys(list));
const threads = list.data || list.threads || list;
console.log("thread/list count ->", Array.isArray(threads) ? threads.length : "?");
if (Array.isArray(threads) && threads[0]) {
  console.log("thread sample ->", JSON.stringify(threads[0]).slice(0, 900));
}

const threadId = THREAD || (Array.isArray(threads) && threads[0]?.id) || "";
if (threadId) {
  try {
    const read = await request("thread/read", { threadId });
    console.log("thread/read keys ->", Object.keys(read));
    const thread = read.thread || read;
    console.log("thread/read ->", JSON.stringify(thread).slice(0, 900));
  } catch (error) {
    console.log("thread/read failed ->", error.message);
  }
  try {
    const turns = await request("thread/turns/list", {
      threadId,
      limit: 3,
      sortDirection: "desc",
      itemsView: "full",
    });
    console.log("turns/list keys ->", Object.keys(turns));
    const rows = turns.turns || turns.data || [];
    console.log("turns count ->", rows.length);
    if (rows[0]) console.log("turn sample ->", JSON.stringify(rows[0]).slice(0, 1500));
  } catch (error) {
    console.log("thread/turns/list failed ->", error.message);
  }
  if (MODE === "resume" || MODE === "control") {
    try {
      const resumed = await request("thread/resume", { threadId });
      console.log("thread/resume ok ->", JSON.stringify(resumed).slice(0, 400));
      const loaded = await request("thread/loaded/list", {});
      console.log("thread/loaded/list ->", JSON.stringify(loaded).slice(0, 400));
    } catch (error) {
      console.log("thread/resume failed ->", error.message);
    }
  }
}

console.log("notifications ->", notifications.slice(0, 5).map((n) => n.method).join(", "));
ws.close();
child.kill();
process.exit(0);
