const base = process.env.SHOT_BASE || "https://codex.hmilab.site";
const pass = process.env.SHOT_PASS || "";

const login = await fetch(`${base}/api/auth/login`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ username: "admin", password: pass }),
});
const cookie = (login.headers.getSetCookie?.() ?? [])
  .find((entry) => entry.startsWith("ch_session="))
 ?.split(";")[0];
if (!cookie) throw new Error("login failed");

const hosts = await (await fetch(`${base}/api/hosts`, { headers: { cookie } })).json();
const host = hosts.hosts.find((entry) => entry.status === "online");
const sessions = await (
  await fetch(`${base}/api/hosts/${host.id}/sessions?limit=1`, { headers: { cookie } })
).json();
const sessionId = sessions.sessions[0].id;

const started = Date.now();
const stream = await fetch(`${base}/api/hosts/${host.id}/sessions/${sessionId}/stream`, {
  headers: { cookie },
});
const reader = stream.body.getReader();
const decoder = new TextDecoder();
let buffer = "";
const events = [];

while (Date.now() - started < 30_000) {
  const { value, done } = await reader.read();
  if (done) break;
  buffer += decoder.decode(value, { stream: true });
  for (const match of buffer.matchAll(/^event: (\w+)$/gm)) {
    events.push({ event: match[1], ms: Date.now() - started });
  }
  buffer = buffer.replace(/^event: \w+$/gm, "");
  if (events.length >= 3) break;
}
reader.cancel();
console.log(JSON.stringify({ host: host.name, session: sessionId, events, ms: Date.now() - started }));
