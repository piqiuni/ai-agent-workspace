const url = process.argv[2] || "ws://127.0.0.1:18931";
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
socket.addEventListener("error", (event) => console.log("WS ERROR", event.message || event.type));

try {
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve);
    socket.addEventListener("error", () => reject(new Error("cannot open")));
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
      version: init?.userAgent,
      threads: (list.data ?? []).length,
      first: String((list.data ?? [])[0]?.preview ?? "").split("\n")[0].slice(0, 40),
    }),
  );
} catch (error) {
  console.log("FAILED", error.message);
}
socket.close();
