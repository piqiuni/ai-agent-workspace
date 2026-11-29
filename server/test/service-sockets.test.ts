import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WebSocket, WebSocketServer } from "ws";

const dataDir = path.join(os.tmpdir(), `codex-hub-service-sockets-${crypto.randomUUID()}`);
fs.mkdirSync(dataDir, { recursive: true });
process.env.CODEX_HUB_DATA = dataDir;

const { createUser, insertAgent, insertHost } = await import("../src/db.js");
const { createSessionToken } = await import("../src/auth.js");
const {
  agentTokenHash,
  handleAgentFrame,
  hostIdForAlias,
  registerAgentSocket,
} = await import("../src/agents.js");
const { createService } = await import("../src/services.js");
const { handleServiceUpgrade } = await import("../src/serviceSockets.js");

const user = createUser({
  id: crypto.randomUUID(),
  username: "service-sockets",
  passwordHash: "test-only",
  role: "admin",
});

insertHost(user.id, "local-service-host", {
  name: "local fixture",
  kind: "local",
  enabled: true,
});
insertHost(user.id, "disabled-service-host", {
  name: "disabled fixture",
  kind: "local",
  enabled: false,
});
insertHost(user.id, "ssh-service-host", {
  name: "ssh fixture",
  kind: "ssh",
  sshTarget: "fixture.invalid",
  enabled: true,
});

const sessionCookie = `ch_session=${createSessionToken(user.id)}`;

async function startUpstream() {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const address = server.address() as { port: number };
  const seen = { connections: 0, closed: 0, cookies: [] as string[], paths: [] as string[] };
  server.on("connection", (socket, request) => {
    seen.connections += 1;
    seen.paths.push(String(request.url ?? ""));
    if (request.headers.cookie) seen.cookies.push(String(request.headers.cookie));
    socket.on("message", (data, binary) => socket.send(data, { binary }));
    socket.on("close", () => {
      seen.closed += 1;
    });
  });
  return { server, port: address.port, seen };
}

async function startHub() {
  const server = http.createServer();
  server.on("upgrade", (request, socket, head) => handleServiceUpgrade(request, socket, head));
  server.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const address = server.address() as { port: number };
  return { server, port: address.port };
}

async function startAgentLink(token: string) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const address = server.address() as { port: number };
  const client = new WebSocket(`ws://127.0.0.1:${address.port}`);
  const socket = await new Promise<WebSocket>((resolve, reject) => {
    server.once("connection", resolve);
    client.once("error", reject);
  });
  const session = registerAgentSocket(socket, token);
  assert.ok(session);
  return { server, client, socket, session };
}

function connect(url: string, cookie?: string): WebSocket {
  return cookie ? new WebSocket(url, { headers: { cookie } }) : new WebSocket(url);
}

function nextMessage(socket: WebSocket) {
  return new Promise<{ data: Buffer | string; binary: boolean }>((resolve, reject) => {
    socket.once("message", (data, binary) => {
      const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      resolve({ data: binary ? buffer : buffer.toString("utf8"), binary: Boolean(binary) });
    });
    socket.once("error", reject);
  });
}

function nextClose(socket: WebSocket) {
  return new Promise<{ code: number; reason: string }>((resolve) => {
    socket.once("close", (code, reason) => resolve({ code, reason: String(reason) }));
  });
}

async function closePortal(
  browser: WebSocket,
  upstream: WebSocketServer,
  hub: http.Server,
): Promise<void> {
  if (browser.readyState === WebSocket.OPEN) {
    browser.close(1000, "test cleanup");
    await Promise.race([
      nextClose(browser),
      new Promise<void>((resolve) => setTimeout(resolve, 250)),
    ]);
  }
  browser.terminate();
  for (const client of upstream.clients) client.terminate();
  await new Promise<void>((resolve) => hub.close(() => resolve()));
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
}

async function waitFor(predicate: () => boolean, timeoutMs = 500): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return true;
}

async function waitForFrame(
  frames: Record<string, unknown>[],
  op: string,
): Promise<Record<string, unknown>> {
  const found = await waitFor(
    () => frames.some((frame) => frame.t === "svcws" && frame.op === op),
    1000,
  );
  assert.equal(found, true);
  return frames.find((frame) => frame.t === "svcws" && frame.op === op)!;
}

test("local Host tunnels buffered WebSocket messages without leaking browser cookies", async () => {
  const upstream = await startUpstream();
  const hub = await startHub();
  const service = createService(user.id, "local-service-host", upstream.port, "Local WS");
  const browser = connect(
    `ws://127.0.0.1:${hub.port}/svc/${service.id}/socket?room=1&token=app-value`,
    sessionCookie,
  );

  try {
    await new Promise<void>((resolve, reject) => {
      browser.once("open", () => resolve());
      browser.once("error", reject);
    });

    const textReply = nextMessage(browser);
    browser.send("hello");
    assert.deepEqual(await textReply, { data: "hello", binary: false });

    const binaryReply = nextMessage(browser);
    browser.send(Buffer.from([0, 1, 2, 255]));
    const echoed = await binaryReply;
    assert.equal(echoed.binary, true);
    assert.deepEqual(echoed.data, Buffer.from([0, 1, 2, 255]));

    assert.equal(upstream.seen.connections, 1);
    assert.deepEqual(upstream.seen.paths, [`/svc/${service.id}/socket?room=1&token=app-value`]);
    assert.deepEqual(upstream.seen.cookies, []);

    browser.close(1000, "done");
    await nextClose(browser);
    assert.equal(await waitFor(() => upstream.seen.closed === 1), true);

    const abrupt = connect(
      `ws://127.0.0.1:${hub.port}/svc/${service.id}/socket?room=1`,
      sessionCookie,
    );
    try {
      await new Promise<void>((resolve, reject) => {
        abrupt.once("open", () => resolve());
        abrupt.once("error", reject);
      });
      abrupt.terminate();
      assert.equal(await waitFor(() => upstream.seen.closed === 2), true);
    } finally {
      abrupt.terminate();
    }
  } finally {
    await closePortal(browser, upstream.server, hub.server);
  }
});

test("hostname tunnel strips the service token before dialing upstream", async () => {
  const upstream = await startUpstream();
  const hub = await startHub();
  const service = createService(user.id, "local-service-host", upstream.port, "Token WS");
  const browser = new WebSocket(
    `ws://127.0.0.1:${hub.port}/socket?room=2&token=${service.token}`,
    { headers: { host: `${service.hostLabel}.localhost` } },
  );

  try {
    await new Promise<void>((resolve, reject) => {
      browser.once("open", () => resolve());
      browser.once("error", reject);
    });

    const reply = nextMessage(browser);
    browser.send("hostname");
    assert.deepEqual(await reply, { data: "hostname", binary: false });
    assert.deepEqual(upstream.seen.paths, ["/socket?room=2"]);
    assert.deepEqual(upstream.seen.cookies, []);
  } finally {
    await closePortal(browser, upstream.server, hub.server);
  }
});

test("hostname tunnel preserves an app query token when the service cookie authenticates", async () => {
  const upstream = await startUpstream();
  const hub = await startHub();
  const service = createService(user.id, "local-service-host", upstream.port, "App Token WS");
  const browser = new WebSocket(
    `ws://127.0.0.1:${hub.port}/socket?room=3&token=app-value`,
    {
      headers: {
        host: `${service.hostLabel}.localhost`,
        cookie: `ch_service=${service.token}`,
      },
    },
  );

  try {
    await new Promise<void>((resolve, reject) => {
      browser.once("open", () => resolve());
      browser.once("error", reject);
    });

    const reply = nextMessage(browser);
    browser.send("app-token");
    assert.deepEqual(await reply, { data: "app-token", binary: false });
    assert.deepEqual(upstream.seen.paths, ["/socket?room=3&token=app-value"]);
    assert.deepEqual(upstream.seen.cookies, []);
  } finally {
    await closePortal(browser, upstream.server, hub.server);
  }
});

test("disabled Host closes before dialing the service port", async () => {
  const upstream = await startUpstream();
  const hub = await startHub();
  const service = createService(user.id, "disabled-service-host", upstream.port, "Disabled WS");
  const browser = connect(
    `ws://127.0.0.1:${hub.port}/svc/${service.id}/socket`,
    sessionCookie,
  );

  try {
    const close = await nextClose(browser);
    assert.equal(close.code, 1011);
    assert.match(close.reason, /host is disabled/);
    assert.equal(upstream.seen.connections, 0);
  } finally {
    await closePortal(browser, upstream.server, hub.server);
  }
});

test("service upgrade keeps session authentication", async () => {
  const upstream = await startUpstream();
  const hub = await startHub();
  const service = createService(user.id, "local-service-host", upstream.port, "Auth WS");
  const browser = connect(`ws://127.0.0.1:${hub.port}/svc/${service.id}/socket`);

  try {
    const error = await new Promise<Error>((resolve) => browser.once("error", resolve));
    assert.match(error.message, /401/);
    assert.equal(upstream.seen.connections, 0);
  } finally {
    await closePortal(browser, upstream.server, hub.server);
  }
});

test("SSH Hosts still require the reviewed forward lifecycle", async () => {
  const upstream = await startUpstream();
  const hub = await startHub();
  const service = createService(user.id, "ssh-service-host", upstream.port, "SSH WS");
  const browser = connect(
    `ws://127.0.0.1:${hub.port}/svc/${service.id}/socket`,
    sessionCookie,
  );

  try {
    const close = await nextClose(browser);
    assert.equal(close.code, 1011);
    assert.match(close.reason, /agent or local host/);
    assert.equal(upstream.seen.connections, 0);
  } finally {
    await closePortal(browser, upstream.server, hub.server);
  }
});

test("agent Hosts keep the existing svcws frame tunnel", async () => {
  const upstream = await startUpstream();
  const hub = await startHub();
  const token = crypto.randomBytes(16).toString("hex");
  const agentId = crypto.randomUUID();
  insertAgent(user.id, agentId, "fixture agent", agentTokenHash(token));
  const link = await startAgentLink(token);
  handleAgentFrame(link.session, {
    t: "hello",
    hosts: [{ alias: "fixture", state: "online" }],
  });
  const hostId = hostIdForAlias(agentId, "fixture");
  const service = createService(user.id, hostId, upstream.port, "Agent WS");
  const frames: Record<string, unknown>[] = [];
  link.client.on("message", (raw) => frames.push(JSON.parse(String(raw))));
  const browser = connect(
    `ws://127.0.0.1:${hub.port}/svc/${service.id}/socket`,
    sessionCookie,
  );

  try {
    await new Promise<void>((resolve, reject) => {
      browser.once("open", () => resolve());
      browser.once("error", reject);
    });

    const open = await waitForFrame(frames, "open");
    assert.equal(open.port, upstream.port);
    assert.equal(open.path, `/svc/${service.id}/socket`);
    assert.equal(upstream.seen.connections, 0);

    browser.close(1000, "done");
    await nextClose(browser);
    const close = await waitForFrame(frames, "close");
    assert.equal(close.code, 1000);
  } finally {
    browser.terminate();
    link.client.terminate();
    for (const client of link.server.clients) client.terminate();
    await new Promise<void>((resolve) => link.server.close(() => resolve()));
    await closePortal(browser, upstream.server, hub.server);
  }
});
