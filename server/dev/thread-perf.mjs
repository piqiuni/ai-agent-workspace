const url = process.argv[2] || "ws://127.0.0.1:19101";
const socket = new WebSocket(url);
const pending = new Map();
let nextId = 1;

socket.addEventListener("message", (event) => {
  const message = JSON.parse(String(event.data));
  if (message.method) return;
  const entry = pending.get(message.id);
  if (!entry) return;
  pending.delete(message.id);
  if (message.error) entry.reject(new Error(message.error.message));
  else entry.resolve(message.result);
});
await new Promise((resolve, reject) => {
  socket.addEventListener("open", resolve);
  socket.addEventListener("error", () => reject(new Error("cannot open")));
});
const request = (method, params = {}, timeoutMs = 180_000) => {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method} timed out`));
    }, timeoutMs);
    pending.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    socket.send(JSON.stringify({ id, method, params }));
  });
};

await request("initialize", {
  clientInfo: { name: "perf", title: "perf", version: "0.0.1" },
  capabilities: { experimentalApi: true },
});
socket.send(JSON.stringify({ method: "initialized", params: {} }));

const list = await request("thread/list", {
  limit: 3,
  sortKey: "updated_at",
  sortDirection: "desc",
  useStateDbOnly: false,
});
const thread = list.data[0];
console.log("thread", thread.id, thread.historyMode, thread.path, thread.status);

for (const [label, method, params] of [
  ["thread/read", "thread/read", { threadId: thread.id }],
  ["turns/summary", "thread/turns/list", { threadId: thread.id, limit: 3, sortDirection: "desc", itemsView: "summary" }],
  ["timeline", "thread/timeline/list", { threadId: thread.id, limit: 200 }],
]) {
  const started = Date.now();
  try {
    const result = await request(method, params);
    console.log(
      `${label}: ${Date.now() - started}ms keys=${Object.keys(result ?? {}).join(",")} ` +
        `data=${(result?.data ?? []).length} bytes=${JSON.stringify(result ?? {}).length}`,
    );
    if (label === "timeline") {
      const first = (result?.data ?? [])[0];
      console.log("timeline sample", JSON.stringify(first ?? {}).slice(0, 400));
    }
  } catch (error) {
    console.log(`${label}: ${Date.now() - started}ms FAILED ${error.message}`);
  }
}
socket.close();
