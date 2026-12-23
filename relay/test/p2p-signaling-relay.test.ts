import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { WebSocket, type RawData } from "ws";
import { StaticJoinTokenAuthorizer } from "../src/authorizer.js";
import { PublicRelayLogger } from "../src/ops/logging.js";
import {
  P2P_SIGNALING_MAX_PAYLOAD_BYTES,
  RelayP2PSignalingRejectCode,
  decodeRelayP2PSignalingFrame,
  encodeRelayP2PSignalingEnvelope,
  type P2PSignalingAuditEvent,
  type RelayP2PSignalingDecodeResult,
} from "../src/p2p/index.js";
import {
  decodeAcceptedFrame,
  encodeJoinFrame,
  type RelayPeerRole,
} from "../src/protocol.js";
import {
  RelayServer,
  type RelayServerOptions,
} from "../src/server.js";

const ROUTE_A = "route_a_abcdefghijklmnop";
const TOKEN_GATEWAY = "gateway_token_0123456789abcdef";
const TOKEN_MOBILE = "mobile__token_0123456789abcdef";

function rawToBuffer(raw: RawData): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof ArrayBuffer) return Buffer.from(raw);
  if (Array.isArray(raw)) return Buffer.concat(raw.map((entry) => Buffer.from(entry)));
  return Buffer.from(raw);
}

class Client {
  readonly ws: WebSocket;
  readonly #frames: Buffer[] = [];
  readonly #waiters: Array<{
    resolve: (frame: Buffer) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];
  readonly #closeWaiters: Array<(value: { code: number; reason: string }) => void> = [];
  #closed: { code: number; reason: string } | null = null;

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (raw, isBinary) => {
      assert.equal(isBinary, true);
      const frame = rawToBuffer(raw);
      const waiter = this.#waiters.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(frame);
      } else {
        this.#frames.push(frame);
      }
    });
    ws.on("close", (code, reason) => {
      this.#closed = { code, reason: reason.toString("utf8") };
      for (const waiter of this.#closeWaiters.splice(0)) waiter(this.#closed);
      for (const waiter of this.#waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("websocket_closed"));
      }
    });
    ws.on("error", () => {
      /* close is authoritative */
    });
  }

  send(frame: Buffer): void {
    this.ws.send(frame, { binary: true });
  }

  async join(role: RelayPeerRole): Promise<void> {
    this.send(
      encodeJoinFrame(
        role,
        ROUTE_A,
        Buffer.from(role === "gateway" ? TOKEN_GATEWAY : TOKEN_MOBILE),
      ),
    );
    const accepted = decodeAcceptedFrame(await this.nextFrame());
    assert.equal(accepted.role, role);
  }

  nextFrame(timeoutMs = 2_000): Promise<Buffer> {
    const buffered = this.#frames.shift();
    if (buffered) return Promise.resolve(buffered);
    return new Promise<Buffer>((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const index = this.#waiters.indexOf(waiter);
          if (index >= 0) this.#waiters.splice(index, 1);
          reject(new Error("frame_timeout"));
        }, timeoutMs),
      };
      this.#waiters.push(waiter);
    });
  }

  waitClose(timeoutMs = 2_000): Promise<{ code: number; reason: string }> {
    if (this.#closed) return Promise.resolve(this.#closed);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("close_timeout")), timeoutMs);
      this.#closeWaiters.push((value) => {
        clearTimeout(timer);
        resolve(value);
      });
    });
  }
}

async function openClient(url: string): Promise<Client> {
  const ws = new WebSocket(url, { perMessageDeflate: false });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("open_timeout")), 2_000);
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

async function startRelay(
  t: TestContext,
  overrides: Partial<RelayServerOptions> = {},
): Promise<{ readonly server: RelayServer; readonly url: string }> {
  const authorizer = new StaticJoinTokenAuthorizer(
    [
      { routeId: ROUTE_A, credential: TOKEN_GATEWAY, roles: ["gateway"] },
      { routeId: ROUTE_A, credential: TOKEN_MOBILE, roles: ["mobile"] },
    ],
    { singleUse: false },
  );
  const server = new RelayServer({
    host: "127.0.0.1",
    port: 0,
    allowInsecureLoopback: true,
    authorizer: (request) => authorizer.authorize(request),
    ...overrides,
  });
  const info = await server.start();
  t.after(async () => {
    await server.close();
  });
  return { server, url: info.url };
}

async function pair(
  url: string,
): Promise<{ readonly gateway: Client; readonly mobile: Client }> {
  const gateway = await openClient(url);
  await gateway.join("gateway");
  const mobile = await openClient(url);
  await mobile.join("mobile");
  return { gateway, mobile };
}

function assertReject(frame: Buffer, code: number): void {
  const decoded = decodeRelayP2PSignalingFrame(frame);
  assert.equal(decoded.kind, "reject");
  if (decoded.kind === "reject") assert.equal(decoded.code, code);
}

test("relay signaling subchannel forwards opaque bytes unchanged and remains separate from data accounting", async (t) => {
  const audit: P2PSignalingAuditEvent[] = [];
  const { server, url } = await startRelay(t, {
    now: () => 1_000_000,
    p2pSignaling: { onAudit: (event) => audit.push(event) },
  });
  const { gateway, mobile } = await pair(url);
  const data = Buffer.from("opaque-noise-data-frame-sentinel", "utf8");
  gateway.send(data);
  assert.deepEqual(await mobile.nextFrame(), data);
  assert.equal(server.stats().forwardedFrames, 1);
  assert.equal(server.stats().p2pSignalingFrames, 0);

  const payload = Buffer.from(
    JSON.stringify({ sentinel: "SDP-ICE-CREDENTIAL-TOKEN", session: "never-visible-to-relay" }),
    "utf8",
  );
  const signaling = encodeRelayP2PSignalingEnvelope("gateway", payload);
  gateway.send(signaling);
  assert.deepEqual(await mobile.nextFrame(), signaling);
  assert.equal(server.stats().forwardedFrames, 1);
  assert.equal(server.stats().p2pSignalingFrames, 1);
  assert.equal(server.stats().p2pSignalingBytes, payload.byteLength);

  const reply = encodeRelayP2PSignalingEnvelope("mobile", Buffer.from("ack-opaque"));
  mobile.send(reply);
  assert.deepEqual(await gateway.nextFrame(), reply);
  assert.equal(server.stats().p2pSignalingFrames, 2);
  assert.equal(server.stats().forwardedBytes, data.byteLength);
  assert.equal(audit.every((event) => Object.keys(event).length === 7), true);
  const serialized = JSON.stringify(audit);
  for (const forbidden of [
    "SDP-ICE-CREDENTIAL-TOKEN",
    ROUTE_A,
    TOKEN_GATEWAY,
    TOKEN_MOBILE,
    "127.0.0.1",
    "never-visible-to-relay",
  ]) {
    assert.equal(serialized.includes(forbidden), false);
  }
});

test("relay rejects malformed, role-swapped, oversize, and over-quota signaling without closing data fallback", async (t) => {
  let now = 2_000_000;
  const audit: P2PSignalingAuditEvent[] = [];
  const { server, url } = await startRelay(t, {
    now: () => now,
    p2pSignaling: {
      limits: { maxFrames: 4, maxBytes: 70_000, windowMs: 15_000, maxRoutes: 10 },
      onAudit: (event) => audit.push(event),
    },
  });
  const { gateway, mobile } = await pair(url);

  gateway.send(
    encodeRelayP2PSignalingEnvelope("mobile", Buffer.from("wrong-role-signaling")),
  );
  assertReject(await gateway.nextFrame(), RelayP2PSignalingRejectCode.RoleMismatch);

  gateway.send(Buffer.from([0x53, 0x52, 0x50, 0x31, 0x01]));
  assertReject(await gateway.nextFrame(), RelayP2PSignalingRejectCode.InvalidFrame);

  const oversize = Buffer.alloc(12 + P2P_SIGNALING_MAX_PAYLOAD_BYTES + 1);
  Buffer.from("SRP1", "ascii").copy(oversize, 0);
  oversize[4] = 1;
  oversize[5] = 1;
  oversize[6] = 1;
  oversize[7] = 0;
  oversize.writeUInt32BE(P2P_SIGNALING_MAX_PAYLOAD_BYTES + 1, 8);
  gateway.send(oversize);
  assertReject(await gateway.nextFrame(), RelayP2PSignalingRejectCode.FrameTooLarge);

  const first = encodeRelayP2PSignalingEnvelope("gateway", Buffer.alloc(100, 0x41));
  gateway.send(first);
  assert.deepEqual(await mobile.nextFrame(), first);
  gateway.send(encodeRelayP2PSignalingEnvelope("gateway", Buffer.alloc(100, 0x43)));
  assertReject(await gateway.nextFrame(), RelayP2PSignalingRejectCode.QuotaExceeded);

  const data = Buffer.from("relay-fallback-still-open", "utf8");
  gateway.send(data);
  assert.deepEqual(await mobile.nextFrame(), data);
  assert.equal(server.stats().activeRoutes, 1);
  assert.equal(server.stats().p2pSignalingFrames, 1);
  assert.equal(server.stats().p2pSignalingRejected, 4);
  assert.equal(
    audit.some(
      (event) => event.event === "p2p_signaling_rejected" && event.code === "rate_limited",
    ),
    true,
  );
  now += 15_000;
  const afterRefill = encodeRelayP2PSignalingEnvelope("gateway", Buffer.alloc(10, 0x44));
  gateway.send(afterRefill);
  assert.deepEqual(await mobile.nextFrame(), afterRefill);
});

test("signaling payload limit is independent of the 4096-byte data-frame limit", async (t) => {
  const { server, url } = await startRelay(t, {
    limits: { maxFrameBytes: 4_096 },
    p2pSignaling: {
      limits: { maxFrames: 4, maxBytes: 256 * 1024, windowMs: 15_000, maxRoutes: 10 },
    },
  });
  const { gateway, mobile } = await pair(url);
  const signaling = encodeRelayP2PSignalingEnvelope("gateway", Buffer.alloc(64 * 1024, 0x5a));
  gateway.send(signaling);
  assert.deepEqual(await mobile.nextFrame(), signaling);
  assert.equal(server.stats().p2pSignalingBytes, 64 * 1024);
  gateway.send(Buffer.alloc(4_097, 0x44));
  assert.deepEqual(await gateway.waitClose(), {
    code: 1009,
    reason: "frame_too_large",
  });
});

test("malformed and over-quota attempts are charged and reject audit amplification is bounded", async (t) => {
  const audit: P2PSignalingAuditEvent[] = [];
  const { server, url } = await startRelay(t, {
    now: () => 3_000_000,
    p2pSignaling: { onAudit: (event) => audit.push(event) },
  });
  const { gateway, mobile } = await pair(url);
  const malformed = Buffer.alloc(16);
  Buffer.from("SRP1", "ascii").copy(malformed, 0);
  for (let index = 0; index < 100; index += 1) gateway.send(malformed);
  for (let index = 0; index < 4; index += 1) {
    const decoded = decodeRelayP2PSignalingFrame(await gateway.nextFrame());
    assert.equal(decoded.kind, "reject");
  }
  await assert.rejects(() => gateway.nextFrame(100), /frame_timeout/);
  const data = Buffer.from("data-plane-survives-abuse", "utf8");
  gateway.send(data);
  assert.deepEqual(await mobile.nextFrame(), data);
  assert.equal(server.stats().p2pSignalingRejected, 100);
  assert.equal(server.stats().p2pSignalingFrames, 0);
  assert.equal(
    audit.filter((event) => event.event === "p2p_signaling_rejected").length,
    4,
  );
});

test("oversized signaling attempts consume configured quota before later frames", async (t) => {
  const { server, url } = await startRelay(t, {
    now: () => 4_000_000,
    p2pSignaling: {
      limits: { maxFrames: 2, maxBytes: 100, windowMs: 60_000, maxRoutes: 10 },
    },
  });
  const { gateway, mobile } = await pair(url);
  const oversized = Buffer.alloc(12 + 188, 0x41);
  Buffer.from("SRP1", "ascii").copy(oversized, 0);
  oversized[4] = 1;
  oversized[5] = 1;
  oversized[6] = 1;
  oversized[7] = 0;
  oversized.writeUInt32BE(188, 8);
  gateway.send(oversized);
  assertReject(await gateway.nextFrame(), RelayP2PSignalingRejectCode.QuotaExceeded);

  const small = encodeRelayP2PSignalingEnvelope("gateway", Buffer.alloc(10, 0x42));
  gateway.send(small);
  assertReject(await gateway.nextFrame(), RelayP2PSignalingRejectCode.QuotaExceeded);
  gateway.send(small);
  assertReject(await gateway.nextFrame(), RelayP2PSignalingRejectCode.QuotaExceeded);

  const data = Buffer.from("quota-exhaustion-keeps-data", "utf8");
  gateway.send(data);
  assert.deepEqual(await mobile.nextFrame(), data);
  assert.equal(server.stats().p2pSignalingFrames, 0);
  assert.equal(server.stats().p2pSignalingBytes, 0);
  assert.equal(server.stats().p2pSignalingRejected, 3);
});

test("signaling revocation keeps 4012 semantics and authorization outage keeps 4011 semantics", async (t) => {
  const { server, url } = await startRelay(t);
  const { gateway, mobile } = await pair(url);
  gateway.send(encodeRelayP2PSignalingEnvelope("gateway", Buffer.from("before-revoke")));
  await mobile.nextFrame();
  assert.equal(server.disconnectRoutes([ROUTE_A], "device_revoked"), 2);
  assert.deepEqual(await gateway.waitClose(), { code: 4012, reason: "device_revoked" });
  assert.deepEqual(await mobile.waitClose(), { code: 4012, reason: "device_revoked" });

  const unavailable = await startRelay(t, {
    authorizer: () => ({ allowed: false, outcome: "unavailable" }),
  });
  const client = await openClient(unavailable.url);
  client.send(encodeJoinFrame("gateway", ROUTE_A, Buffer.from(TOKEN_GATEWAY)));
  assert.deepEqual(await client.waitClose(), { code: 4011, reason: "control_unavailable" });
});

test("public Relay log allowlist drops signaling identifiers, addresses, tokens, and payloads", () => {
  const records: unknown[] = [];
  const logger = new PublicRelayLogger({
    level: "info",
    now: () => 42,
    sink: (record) => records.push(record),
  });
  logger.info("p2p_signaling_rejected", {
    channel: "p2p_signaling",
    role: "mobile",
    outcome: "denied",
    code: "rate_limited",
    p2pSignalingBytes: 73,
    routeId: "secret-route-identifier",
    deviceId: "dev:v1:11111111-1111-4111-8111-111111111111",
    p2pSessionId: "secret-session-identifier",
    sessionScopeDigest: "a".repeat(64),
    ciphertext: "sentinel-ciphertext",
    payload: "sentinel-payload",
    token: "sentinel-token",
    remoteAddress: "203.0.113.9",
    ip: "203.0.113.9",
  });
  assert.deepEqual(records, [
    {
      timestamp: 42,
      level: "info",
      event: "p2p_signaling_rejected",
      fields: {
        channel: "p2p_signaling",
        code: "rate_limited",
        outcome: "denied",
        p2pSignalingBytes: 73,
        role: "mobile",
      },
    },
  ]);
  const frameCode = logger.warn("p2p_signaling_rejected", {
    channel: "p2p_signaling",
    code: "frame_too_large",
    outcome: "denied",
    role: "gateway",
  });
  assert.equal(frameCode?.fields.code, "frame_too_large");
  const serialized = JSON.stringify(records);
  for (const forbidden of [
    "secret-route",
    "dev:v1:",
    "secret-session",
    "sentinel",
    "203.0.113.9",
    "a".repeat(64),
  ]) {
    assert.equal(serialized.includes(forbidden), false);
  }
});

test("signaling frame decoder never mistakes legitimate framed data for the reserved subchannel", () => {
  const noiseLikeLengthPrefix = Buffer.from([0x00, 0x01, 0x00, 0x0a, 1, 2, 3]);
  assert.deepEqual<RelayP2PSignalingDecodeResult>(
    decodeRelayP2PSignalingFrame(noiseLikeLengthPrefix),
    { kind: "data" },
  );
  const zeroLength = Buffer.alloc(12);
  assert.deepEqual(decodeRelayP2PSignalingFrame(zeroLength), { kind: "data" });
});
