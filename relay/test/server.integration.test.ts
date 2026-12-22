import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { connect as connectTcp, type Socket } from "node:net";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket, type ClientOptions, type RawData } from "ws";
import {
  StaticJoinTokenAuthorizer,
  type RelayJoinDecision,
  type RelayJoinAuthorizer,
  type StaticJoinGrant,
} from "../src/authorizer.js";
import { createRelayClientAddressResolver } from "../src/clientAddress.js";
import {
  decodeAcceptedFrame,
  encodeJoinFrame,
  type RelayAcceptedFrame,
  type RelayPeerRole,
} from "../src/protocol.js";
import {
  DEFAULT_RELAY_LIMITS,
  RelayServer,
  type RelayServerLimits,
  type RelayServerOptions,
  type RelayListenInfo,
} from "../src/server.js";

const ROUTE_A = "route_a_abcdefghijklmnop";
const ROUTE_B = "route_b_abcdefghijklmnop";
const ROUTE_ORPHAN = "route_orphan_abcdefghijklmnop";
const TOKEN_GATEWAY = "gateway_token_0123456789abcdef";
const TOKEN_MOBILE = "mobile__token_0123456789abcdef";
const TOKEN_ORPHAN = "orphan__token_0123456789abcdef";
const TOKEN_WRONG = "wrong___token_0123456789abcdef";

function rawToBuffer(raw: RawData): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof ArrayBuffer) return Buffer.from(raw);
  if (Array.isArray(raw)) return Buffer.concat(raw.map((entry) => Buffer.from(entry)));
  return Buffer.from(raw);
}

function grants(): StaticJoinGrant[] {
  return [
    { routeId: ROUTE_A, credential: TOKEN_GATEWAY, roles: ["gateway"] },
    { routeId: ROUTE_A, credential: TOKEN_MOBILE, roles: ["mobile"] },
    { routeId: ROUTE_B, credential: TOKEN_GATEWAY, roles: ["gateway"] },
    { routeId: ROUTE_B, credential: TOKEN_MOBILE, roles: ["mobile"] },
    { routeId: ROUTE_ORPHAN, credential: TOKEN_ORPHAN, roles: ["mobile"] },
  ];
}

function authorizer(singleUse = false): RelayJoinAuthorizer {
  const staticAuthorizer = new StaticJoinTokenAuthorizer(grants(), { singleUse });
  return (request) => staticAuthorizer.authorize(request);
}

class Client {
  readonly ws: WebSocket;
  readonly #messages: Buffer[] = [];
  readonly #messageWaiters: Array<{
    resolve: (value: Buffer) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];
  #closed: { code: number; reason: string } | null = null;
  readonly #closeWaiters: Array<(value: { code: number; reason: string }) => void> = [];

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (raw, isBinary) => {
      assert.equal(isBinary, true);
      const frame = rawToBuffer(raw);
      const waiter = this.#messageWaiters.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(frame);
      } else {
        this.#messages.push(frame);
      }
    });
    ws.on("close", (code, reason) => {
      this.#closed = { code, reason: reason.toString("utf8") };
      for (const waiter of this.#closeWaiters.splice(0)) waiter(this.#closed);
      for (const waiter of this.#messageWaiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("websocket_closed"));
      }
    });
    ws.on("error", () => {
      /* close event is authoritative */
    });
  }

  nextMessage(timeoutMs = 2000): Promise<Buffer> {
    const buffered = this.#messages.shift();
    if (buffered) return Promise.resolve(buffered);
    return new Promise<Buffer>((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const index = this.#messageWaiters.indexOf(waiter);
          if (index >= 0) this.#messageWaiters.splice(index, 1);
          reject(new Error("message_timeout"));
        }, timeoutMs),
      };
      this.#messageWaiters.push(waiter);
    });
  }

  waitClose(timeoutMs = 2000): Promise<{ code: number; reason: string }> {
    if (this.#closed) return Promise.resolve(this.#closed);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("close_timeout")), timeoutMs);
      this.#closeWaiters.push((value) => {
        clearTimeout(timer);
        resolve(value);
      });
    });
  }

  sendJoin(role: RelayPeerRole, routeId: string, token = role === "gateway" ? TOKEN_GATEWAY : TOKEN_MOBILE): void {
    this.ws.send(encodeJoinFrame(role, routeId, Buffer.from(token)), { binary: true });
  }
}

async function openClient(url: string, options: Omit<ClientOptions, "perMessageDeflate"> = {}): Promise<Client> {
  const ws = new WebSocket(url, { ...options, perMessageDeflate: false });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("open_timeout")), 2000);
    ws.once("open", () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  return new Client(ws);
}

interface RawFrame {
  readonly opcode: number;
  readonly payload: Buffer;
}

class RawWebSocketClient {
  readonly #socket: Socket;
  readonly #closed: Promise<void>;
  readonly #waiters: Array<{
    readonly resolve: (frame: RawFrame) => void;
    readonly reject: (error: Error) => void;
    readonly timer: NodeJS.Timeout;
  }> = [];
  readonly #frames: RawFrame[] = [];
  #buffer: Buffer;

  constructor(socket: Socket, leftover: Buffer) {
    this.#socket = socket;
    this.#buffer = leftover;
    socket.on("data", (chunk) => {
      this.#buffer = Buffer.concat([this.#buffer, chunk]);
      this.#parseFrames();
    });
    this.#closed = new Promise((resolve) => socket.once("close", () => resolve()));
  }

  static async connect(host: string, port: number): Promise<RawWebSocketClient> {
    return RawWebSocketClient.#open(host, port);
  }

  static async #open(host: string, port: number): Promise<RawWebSocketClient> {
    return new Promise<RawWebSocketClient>((resolve, reject) => {
      const socket = connectTcp({ host, port });
      const key = randomBytes(16).toString("base64");
      let response = Buffer.alloc(0);
      socket.once("error", reject);
      socket.once("connect", () => {
        socket.write(
          `GET /relay/v1 HTTP/1.1\r\n` +
            `Host: ${host}:${port}\r\n` +
            `Upgrade: websocket\r\n` +
            `Connection: Upgrade\r\n` +
            `Sec-WebSocket-Key: ${key}\r\n` +
            `Sec-WebSocket-Version: 13\r\n\r\n`,
        );
      });
      const onData = (chunk: Buffer): void => {
        response = Buffer.concat([response, chunk]);
        const headerEnd = response.indexOf("\r\n\r\n");
        if (headerEnd < 0) return;
        socket.off("data", onData);
        socket.off("error", reject);
        const header = response.subarray(0, headerEnd + 4).toString("ascii");
        if (!header.startsWith("HTTP/1.1 101 ")) {
          socket.destroy();
          reject(new Error("websocket_upgrade_rejected"));
          return;
        }
        resolve(new RawWebSocketClient(socket, response.subarray(headerEnd + 4)));
      };
      socket.on("data", onData);
    });
  }

  sendBinary(payload: Buffer): void {
    const mask = randomBytes(4);
    const length = payload.byteLength;
    const header =
      length <= 125
        ? Buffer.from([0x82, 0x80 | length])
        : length <= 0xffff
          ? Buffer.from([0x82, 0xfe, (length >>> 8) & 0xff, length & 0xff])
          : Buffer.from([
              0x82,
              0xff,
              0,
              0,
              0,
              0,
              (length >>> 24) & 0xff,
              (length >>> 16) & 0xff,
              (length >>> 8) & 0xff,
              length & 0xff,
            ]);
    const masked = Buffer.allocUnsafe(length);
    for (let index = 0; index < length; index += 1) {
      masked[index] = payload[index]! ^ mask[index & 3]!;
    }
    this.#socket.write(Buffer.concat([header, mask, masked]));
  }

  nextFrame(timeoutMs = 2000): Promise<RawFrame> {
    const buffered = this.#frames.shift();
    if (buffered) return Promise.resolve(buffered);
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const index = this.#waiters.indexOf(waiter);
          if (index >= 0) this.#waiters.splice(index, 1);
          reject(new Error("raw_frame_timeout"));
        }, timeoutMs),
      };
      this.#waiters.push(waiter);
    });
  }

  closed(timeoutMs = 1000): Promise<void> {
    return Promise.race([
      this.#closed,
      delay(timeoutMs).then(() => {
        throw new Error("raw_socket_close_timeout");
      }),
    ]);
  }

  #parseFrames(): void {
    while (this.#buffer.byteLength >= 2) {
      const opcode = this.#buffer[0]! & 0x0f;
      const masked = (this.#buffer[1]! & 0x80) !== 0;
      let offset = 2;
      let length = this.#buffer[1]! & 0x7f;
      if (length === 126) {
        if (this.#buffer.byteLength < 4) return;
        length = this.#buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.#buffer.byteLength < 10) return;
        const high = this.#buffer.readUInt32BE(2);
        const low = this.#buffer.readUInt32BE(6);
        if (high !== 0 || low > 16 * 1024 * 1024) {
          throw new Error("raw_frame_too_large");
        }
        length = low;
        offset = 10;
      }
      if (masked) offset += 4;
      if (this.#buffer.byteLength < offset + length) return;
      const payload = Buffer.from(this.#buffer.subarray(offset, offset + length));
      this.#buffer = this.#buffer.subarray(offset + length);
      const frame = { opcode, payload };
      const waiter = this.#waiters.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(frame);
      } else {
        this.#frames.push(frame);
      }
    }
  }
}

async function join(
  url: string,
  role: RelayPeerRole,
  routeId: string,
  options: Omit<ClientOptions, "perMessageDeflate"> = {},
  token?: string,
): Promise<{ client: Client; accepted: RelayAcceptedFrame }> {
  const client = await openClient(url, options);
  client.sendJoin(role, routeId, token);
  const accepted = decodeAcceptedFrame(await client.nextMessage());
  assert.equal(accepted.role, role);
  return { client, accepted };
}

async function startRelay(
  t: TestContext,
  overrides: Partial<RelayServerLimits> = {},
  joinAuthorizer: RelayJoinAuthorizer = authorizer(),
  resolveClientAddress?: RelayServerOptions["resolveClientAddress"],
): Promise<{ server: RelayServer; info: RelayListenInfo }> {
  const limits: RelayServerLimits = {
    ...DEFAULT_RELAY_LIMITS,
    maxFrameBytes: 4096,
    maxQueuedBytes: 16 * 1024,
    maxQueuedFrames: 8,
    handshakeTimeoutMs: 500,
    heartbeatIntervalMs: 500,
    ...overrides,
  };
  const server = new RelayServer({
    host: "127.0.0.1",
    port: 0,
    allowInsecureLoopback: true,
    authorizer: joinAuthorizer,
    limits,
    ...(resolveClientAddress ? { resolveClientAddress } : {}),
  });
  const info = await server.start();
  t.after(async () => {
    await server.close();
  });
  return { server, info };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(10);
  }
  throw new Error("condition_timeout");
}

async function expectUpgradeStatus(url: string, expectedStatus: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(url, { perMessageDeflate: false });
    const timer = setTimeout(() => reject(new Error("upgrade_timeout")), 2000);
    ws.once("unexpected-response", (_request, response) => {
      clearTimeout(timer);
      assert.equal(response.statusCode, expectedStatus);
      response.resume();
      ws.terminate();
      resolve();
    });
    ws.once("open", () => {
      clearTimeout(timer);
      ws.terminate();
      reject(new Error("unexpected_websocket_upgrade"));
    });
    ws.once("error", () => {
      /* expected after an unexpected HTTP response */
    });
  });
}

test("health/readiness and exact opaque bidirectional routing remain route-isolated", async (t) => {
  const { server, info } = await startRelay(t);
  const health = await fetch(`http://${info.host}:${info.port}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: "ok" });
  const ready = await fetch(`http://${info.host}:${info.port}/readyz`);
  assert.equal(ready.status, 200);

  const ga = await join(info.url, "gateway", ROUTE_A);
  const ma = await join(info.url, "mobile", ROUTE_A);
  const gb = await join(info.url, "gateway", ROUTE_B);
  const mb = await join(info.url, "mobile", ROUTE_B);
  assert.equal(ga.accepted.maxFrameBytes, 4096);
  assert.equal(ga.accepted.maxQueuedBytes, 16 * 1024);
  assert.notEqual(ga.accepted.connectionId, ma.accepted.connectionId);

  const aToM = Buffer.from("route-a-ciphertext-0123456789", "utf8");
  const mToA = Buffer.from([0, 1, 2, 3, 255, 254, 128]);
  const bToM = Buffer.from("route-b-ciphertext-9876543210", "utf8");
  ga.client.ws.send(aToM, { binary: true });
  gb.client.ws.send(bToM, { binary: true });
  ma.client.ws.send(mToA, { binary: true });

  const deliveries = await Promise.all([
    ma.client.nextMessage(),
    mb.client.nextMessage(),
    ga.client.nextMessage(),
  ]);
  assert.deepEqual(deliveries[0], aToM);
  assert.deepEqual(deliveries[1], bToM);
  assert.deepEqual(deliveries[2], mToA);
  assert.equal(server.stats().forwardedFrames, 3);
  assert.equal(
    server.stats().forwardedBytes,
    aToM.byteLength + bToM.byteLength + mToA.byteLength,
  );
  assert.equal(server.stats().pairedRoutes, 2);
});

test("queries are rejected and malformed, text, empty, oversize and unauthenticated frames close", async (t) => {
  const { server, info } = await startRelay(t, { handshakeTimeoutMs: 80 });
  await expectUpgradeStatus(`${info.url}?token=${TOKEN_GATEWAY}`, 400);

  const badControl = await openClient(info.url);
  badControl.ws.send(Buffer.from("not-a-control-frame"), { binary: true });
  assert.equal((await badControl.waitClose()).code, 1002);

  const text = await openClient(info.url);
  text.ws.send("plaintext-not-allowed");
  assert.equal((await text.waitClose()).code, 1002);

  const empty = await join(info.url, "gateway", ROUTE_A);
  empty.client.ws.send(Buffer.alloc(0), { binary: true });
  assert.equal((await empty.client.waitClose()).code, 1002);

  const oversized = await join(info.url, "gateway", ROUTE_A);
  oversized.client.ws.send(Buffer.alloc(4097, 1), { binary: true });
  assert.equal((await oversized.client.waitClose()).code, 1009);

  const timeout = await openClient(info.url);
  assert.equal((await timeout.waitClose()).code, 4001);
  await waitFor(() => server.stats().rejectedJoins >= 1);
});

test("wrong join credential and mobile without a registered gateway fail closed", async (t) => {
  const { server, info } = await startRelay(t);
  const wrong = await openClient(info.url);
  wrong.sendJoin("gateway", ROUTE_A, TOKEN_WRONG);
  assert.equal((await wrong.waitClose()).code, 4001);

  const orphan = await openClient(info.url);
  orphan.sendJoin("mobile", ROUTE_ORPHAN, TOKEN_ORPHAN);
  assert.equal((await orphan.waitClose()).code, 4003);
  await waitFor(() => server.stats().rejectedJoins >= 2);
});

test("duplicate gateway/mobile roles are rejected without replacing the active peer", async (t) => {
  const { info } = await startRelay(t);
  const gateway = await join(info.url, "gateway", ROUTE_A);
  const duplicateGateway = await openClient(info.url);
  duplicateGateway.sendJoin("gateway", ROUTE_A);
  assert.equal((await duplicateGateway.waitClose()).code, 4002);
  assert.equal(gateway.client.ws.readyState, WebSocket.OPEN);

  await join(info.url, "mobile", ROUTE_A);
  const duplicateMobile = await openClient(info.url);
  duplicateMobile.sendJoin("mobile", ROUTE_A);
  assert.equal((await duplicateMobile.waitClose()).code, 4004);
});

test("frames are dropped with explicit offline close and never queued across disconnects", async (t) => {
  const { server, info } = await startRelay(t);
  const gateway = await join(info.url, "gateway", ROUTE_A);
  gateway.client.ws.send(Buffer.from("must-not-queue"));
  assert.equal((await gateway.client.waitClose()).code, 4005);
  assert.equal(server.stats().forwardedFrames, 0);

  const secondGateway = await join(info.url, "gateway", ROUTE_B);
  const mobile = await join(info.url, "mobile", ROUTE_B);
  mobile.client.ws.terminate();
  await waitFor(() => server.stats().pairedRoutes === 0);
  secondGateway.client.ws.send(Buffer.from("still-not-queued"));
  assert.equal((await secondGateway.client.waitClose()).code, 4005);
});

test("gateway disconnect closes its mobile counterpart and removes route state", async (t) => {
  const { server, info } = await startRelay(t);
  const gateway = await join(info.url, "gateway", ROUTE_A);
  const mobile = await join(info.url, "mobile", ROUTE_A);
  gateway.client.ws.close(1000, "done");
  assert.equal((await mobile.client.waitClose()).code, 4005);
  await waitFor(() => server.stats().activeRoutes === 0);
  assert.equal(server.stats().mobilePeers, 0);
});

test("queue pressure disconnects only the slow consumer and emits no frame copy", async (t) => {
  const { server, info } = await startRelay(t, {
    maxFrameBytes: 4096,
    maxQueuedBytes: 64,
    maxQueuedFrames: 1,
  });
  const gateway = await join(info.url, "gateway", ROUTE_A);
  const mobile = await join(info.url, "mobile", ROUTE_A);
  gateway.client.ws.send(Buffer.alloc(128, 7), { binary: true });
  assert.equal((await mobile.client.waitClose()).code, 4008);
  await waitFor(() => server.stats().slowConsumerDisconnects === 1);
  assert.equal(server.stats().forwardedFrames, 0);
  assert.equal(gateway.client.ws.readyState, WebSocket.OPEN);
});

test("missing pongs terminate half-open peers", async (t) => {
  const { server, info } = await startRelay(t, {
    heartbeatIntervalMs: 30,
    handshakeTimeoutMs: 500,
  });
  const client = await openClient(info.url, { autoPong: false });
  client.sendJoin("gateway", ROUTE_A);
  decodeAcceptedFrame(await client.nextMessage());
  await waitFor(
    () => server.stats().heartbeatTimeouts >= 1 && server.stats().activeRoutes === 0,
  );
});

test("connection admission limit rejects new upgrades before authentication", async (t) => {
  const { info } = await startRelay(t, { maxConnections: 1 });
  const first = await openClient(info.url);
  await expectUpgradeStatus(info.url, 503);
  first.ws.close(1000, "done");
});

test("route revocation closes both roles, is idempotent and leaves other routes usable", async (t) => {
  const { server, info } = await startRelay(t);
  const routeAGateway = await join(info.url, "gateway", ROUTE_A);
  const routeAMobile = await join(info.url, "mobile", ROUTE_A);
  const routeBGateway = await join(info.url, "gateway", ROUTE_B);
  const routeBMobile = await join(info.url, "mobile", ROUTE_B);

  assert.equal(server.disconnectRoutes([ROUTE_A], "route_revoked"), 2);
  assert.equal(server.disconnectRoutes([ROUTE_A], "route_revoked"), 0);
  const revokedClosures = await Promise.all([
    routeAGateway.client.waitClose(),
    routeAMobile.client.waitClose(),
  ]);
  for (const closure of revokedClosures) {
    assert.equal(closure.code, 4012);
    assert.equal(closure.reason, "route_revoked");
  }

  const unaffected = Buffer.from("route-b-still-opaque");
  routeBGateway.client.ws.send(unaffected, { binary: true });
  assert.deepEqual(await routeBMobile.client.nextMessage(), unaffected);
  await waitFor(() => server.stats().activeRoutes === 1);
});

test("revocation during authorization closes the pending join and cannot attach later", async (t) => {
  let markStarted: (() => void) | null = null;
  const decision: { resolve?: (value: RelayJoinDecision) => void } = {};
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const pendingAuthorizer: RelayJoinAuthorizer = () => {
    markStarted?.();
    return new Promise<RelayJoinDecision>((resolve) => {
      decision.resolve = resolve;
    });
  };
  const { server, info } = await startRelay(t, { handshakeTimeoutMs: 1000 }, pendingAuthorizer);
  const client = await openClient(info.url);
  client.sendJoin("gateway", ROUTE_A);
  await started;
  const closed = client.waitClose();

  assert.equal(server.disconnectRoutes([ROUTE_A], "account_revoked"), 1);
  assert.ok(decision.resolve);
  decision.resolve({ allowed: true });
  const closure = await closed;
  assert.equal(closure.code, 4012);
  assert.equal(closure.reason, "account_revoked");
  await waitFor(() => server.stats().activeRoutes === 0);
});

test("non-responsive revoked peers are force-terminated within the bound without forwarding", async (t) => {
  const { server, info } = await startRelay(t, {
    handshakeTimeoutMs: 200,
    heartbeatIntervalMs: 60_000,
  });
  const gateway = await RawWebSocketClient.connect(info.host, info.port);
  gateway.sendBinary(encodeJoinFrame("gateway", ROUTE_A, Buffer.from(TOKEN_GATEWAY)));
  const accepted = await gateway.nextFrame();
  assert.equal(accepted.opcode, 2);
  assert.equal(decodeAcceptedFrame(accepted.payload).role, "gateway");
  const mobile = await join(info.url, "mobile", ROUTE_A);
  const beforePeers = server.stats().authenticatedPeers;
  const beforeRoutes = server.stats().activeRoutes;
  const beforeForwarded = server.stats().forwardedFrames;
  const revokedAt = Date.now();

  assert.equal(server.disconnectRoutes([ROUTE_A], "device_revoked"), 2);
  gateway.sendBinary(Buffer.from("must-not-forward-after-revoke"));
  await waitFor(
    () =>
      server.stats().authenticatedPeers === 0 &&
      server.stats().activeRoutes === 0 &&
      server.stats().mobilePeers === 0,
    1000,
  );
  const elapsedMs = Date.now() - revokedAt;
  assert.ok(elapsedMs >= 150, `peer closed before forced-termination bound: ${elapsedMs}ms`);
  assert.ok(elapsedMs < 700, `forced termination exceeded grace bound: ${elapsedMs}ms`);
  assert.equal(beforePeers, 2);
  assert.equal(beforeRoutes, 1);
  assert.equal(server.stats().forwardedFrames, beforeForwarded);
  await Promise.all([gateway.closed(1000), mobile.client.waitClose(1000)]);
});

test("non-responsive key-rotated peers are force-terminated without forwarding", async (t) => {
  const { server, info } = await startRelay(t, {
    handshakeTimeoutMs: 200,
    heartbeatIntervalMs: 60_000,
  });
  const gateway = await RawWebSocketClient.connect(info.host, info.port);
  gateway.sendBinary(encodeJoinFrame("gateway", ROUTE_A, Buffer.from(TOKEN_GATEWAY)));
  const accepted = await gateway.nextFrame();
  assert.equal(decodeAcceptedFrame(accepted.payload).role, "gateway");
  const mobile = await join(info.url, "mobile", ROUTE_A);
  const forwardedBefore = server.stats().forwardedFrames;
  const revokedAt = Date.now();

  assert.equal(server.disconnectRoutes([ROUTE_A], "device_key_rotated"), 2);
  gateway.sendBinary(Buffer.from("must-not-forward-after-key-rotation"));
  await waitFor(
    () =>
      server.stats().authenticatedPeers === 0 &&
      server.stats().activeRoutes === 0 &&
      server.stats().mobilePeers === 0,
    1000,
  );
  const elapsedMs = Date.now() - revokedAt;
  assert.ok(elapsedMs >= 150, `peer closed before forced-termination bound: ${elapsedMs}ms`);
  assert.ok(elapsedMs < 700, `key rotation force-close exceeded grace bound: ${elapsedMs}ms`);
  assert.equal(server.stats().forwardedFrames, forwardedBefore);
  await Promise.all([gateway.closed(1000), mobile.client.waitClose(1000)]);
});

test("trusted proxy headers are ignored unless explicitly enabled for a loopback peer", async (t) => {
  const directObserved: Array<string | null> = [];
  const directAuthorizer: RelayJoinAuthorizer = (request) => {
    directObserved.push(request.remoteAddress);
    return { allowed: false, outcome: "invalid_credential" };
  };
  const direct = await startRelay(t, {}, directAuthorizer);
  const directClient = await openClient(direct.info.url, {
    headers: { "x-forwarded-for": "203.0.113.10" },
  });
  directClient.sendJoin("gateway", ROUTE_A);
  await directClient.waitClose();
  await waitFor(() => directObserved.length === 1);
  assert.match(directObserved[0] ?? "", /^(?:127\.0\.0\.1|::1)$/);

  const trustedObserved: Array<string | null> = [];
  const trustedAuthorizer: RelayJoinAuthorizer = (request) => {
    trustedObserved.push(request.remoteAddress);
    return { allowed: false, outcome: "invalid_credential" };
  };
  const trusted = await startRelay(
    t,
    {},
    trustedAuthorizer,
    createRelayClientAddressResolver({
      mode: "trusted-loopback-proxy",
      header: "x-forwarded-for",
    }),
  );
  const trustedClient = await openClient(trusted.info.url, {
    headers: { "x-forwarded-for": "203.0.113.11" },
  });
  trustedClient.sendJoin("gateway", ROUTE_A);
  await trustedClient.waitClose();
  await waitFor(() => trustedObserved.length === 1);
  assert.equal(trustedObserved[0], "203.0.113.11");

  const ambiguousClient = await openClient(trusted.info.url, {
    headers: { "x-forwarded-for": "203.0.113.12, 127.0.0.1" },
  });
  ambiguousClient.sendJoin("gateway", ROUTE_A);
  await ambiguousClient.waitClose();
  await waitFor(() => trustedObserved.length === 2);
  assert.match(trustedObserved[1] ?? "", /^(?:127\.0\.0\.1|::1)$/);
});
