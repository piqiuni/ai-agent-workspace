import { spawn } from "node:child_process";

const alias = process.argv[2] || "ali";
const remotePort = Number(process.argv[3] || 8931);
const localPort = Number(process.argv[4] || 18931);

const forward = spawn(
  "ssh",
  ["-N", "-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes", "-L", `${localPort}:127.0.0.1:${remotePort}`, alias],
  { stdio: "ignore", windowsHide: true },
);
await new Promise((resolve) => setTimeout(resolve, 2500));

const socket = new WebSocket(`ws://127.0.0.1:${localPort}`);
const pending = new Map();
let nextId = 1;
let notifications = 0;
socket.addEventListener("message", (event) => {
  const message = JSON.parse(String(event.data));
  if (message.method) {
    notifications += 1;
    return;
  }
  const entry = pending.get(message.id);
  if (!entry) return;
  pending.delete(message.id);
  if (message.error) entry.reject(new Error(message.error.message));
  else entry.resolve(message.result);
});
await new Promise((resolve, reject) => {
  socket.addEventListener("open", resolve);
  socket.addEventListener("error", reject);
});
const request = (method, params = {}) => {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
};

const init = await request("initialize", {
  clientInfo: { name: "agent_probe", title: "probe", version: "0.0.1" },
  capabilities: { experimentalApi: true },
});
socket.send(JSON.stringify({ method: "initialized", params: {} }));
const list = await request("thread/list", {
  limit: 3,
  sortKey: "updated_at",
  sortDirection: "desc",
  useStateDbOnly: false,
});
console.log(
  JSON.stringify({
    alias,
    version: init?.userAgent,
    threads: (list.data ?? []).length,
    first: String((list.data ?? [])[0]?.preview ?? "").split("\n")[0].slice(0, 40),
    notifications,
  }),
);
socket.close();
forward.kill();
