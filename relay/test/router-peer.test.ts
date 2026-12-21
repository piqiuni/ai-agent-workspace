import assert from "node:assert/strict";
import test from "node:test";
import { WebSocket } from "ws";
import {
  StaticJoinTokenAuthorizer,
  type StaticJoinGrant,
} from "../src/authorizer.js";
import {
  BoundedWebSocketPeer,
  type RelayPeerLimits,
  type RelaySocketLike,
} from "../src/peer.js";
import { RelayCloseCode, RelayRouter, type RelayPeer } from "../src/router.js";

const ROUTE_A = "route_a_abcdefghijklmnop";
const ROUTE_B = "route_b_abcdefghijklmnop";

class FakePeer implements RelayPeer {
  readonly id: string;
  open = true;
  closedWith: { code: number; reason: string } | null = null;

  constructor(id: string) {
    this.id = id;
  }

  isOpen(): boolean {
    return this.open;
  }

  close(code: number, reason: string): void {
    this.open = false;
    this.closedWith = { code, reason };
  }
}

class FakeSocket implements RelaySocketLike {
  readyState: number = WebSocket.OPEN;
  bufferedAmount = 0;
  readonly sent: Buffer[] = [];
  closeCall: { code: number; reason: string | undefined } | null = null;
  terminated = false;
  mode: "complete" | "defer" | "error" = "complete";
  onDeferred: Array<(error?: Error) => void> = [];

  send(
    data: Buffer,
    options: { binary: true },
    callback: (error?: Error) => void,
  ): void {
    assert.equal(options.binary, true);
    this.sent.push(Buffer.from(data));
    if (this.mode === "complete") callback();
    if (this.mode === "defer") this.onDeferred.push(callback);
    if (this.mode === "error") callback(new Error("socket send failed"));
  }

  close(code: number, reason?: string): void {
    this.closeCall = { code, reason };
    this.readyState = WebSocket.CLOSING;
  }

  terminate(): void {
    this.terminated = true;
    this.readyState = WebSocket.CLOSED;
  }
}

const LIMITS: RelayPeerLimits = {
  maxFrameBytes: 4096,
  maxQueuedBytes: 8192,
  maxQueuedFrames: 4,
};

test("router pairs exactly one gateway and mobile and forwards the same buffer", () => {
  const router = new RelayRouter();
  const gateway = new FakePeer("gateway-1");
  const mobile = new FakePeer("mobile-1");
  assert.deepEqual(router.attach(gateway, "gateway", ROUTE_A), { ok: true });
  assert.deepEqual(router.attach(mobile, "mobile", ROUTE_A), { ok: true });

  const frame = Buffer.from("opaque-ciphertext-sentinel", "utf8");
  const forward = router.forward(gateway, frame);
  assert.equal(forward.ok, true);
  if (forward.ok) assert.equal(forward.target, mobile);
  assert.deepEqual(router.stats(), {
    activeRoutes: 1,
    gatewayPeers: 1,
    mobilePeers: 1,
    pairedRoutes: 1,
  });
});

test("router rejects duplicate roles, unknown routes, duplicate peers and capacity", () => {
  const router = new RelayRouter({ maxRoutes: 1 });
  const gateway = new FakePeer("gateway");
  const secondGateway = new FakePeer("gateway-2");
  const mobile = new FakePeer("mobile");
  const secondMobile = new FakePeer("mobile-2");
  assert.equal(router.attach(gateway, "gateway", ROUTE_A).ok, true);

  assert.deepEqual(router.attach(secondGateway, "gateway", ROUTE_A), {
    ok: false,
    reason: "route_exists",
    code: RelayCloseCode.RouteAlreadyExists,
  });
  assert.deepEqual(router.attach(new FakePeer("other"), "gateway", ROUTE_B), {
    ok: false,
    reason: "capacity_exceeded",
    code: RelayCloseCode.CapacityExceeded,
  });
  assert.deepEqual(router.attach(new FakePeer("orphan"), "mobile", ROUTE_B), {
    ok: false,
    reason: "route_not_found",
    code: RelayCloseCode.RouteNotFound,
  });
  assert.equal(router.attach(mobile, "mobile", ROUTE_A).ok, true);
  assert.deepEqual(router.attach(secondMobile, "mobile", ROUTE_A), {
    ok: false,
    reason: "role_occupied",
    code: RelayCloseCode.RoleAlreadyAttached,
  });
  assert.deepEqual(router.attach(gateway, "mobile", ROUTE_A), {
    ok: false,
    reason: "role_occupied",
    code: RelayCloseCode.RoleAlreadyAttached,
  });
});

test("router never queues when the counterpart is offline or caller is unattached", () => {
  const router = new RelayRouter();
  const gateway = new FakePeer("gateway");
  const stranger = new FakePeer("stranger");
  router.attach(gateway, "gateway", ROUTE_A);
  assert.deepEqual(router.forward(gateway, Buffer.from("x")), {
    ok: false,
    reason: "counterpart_offline",
    code: RelayCloseCode.CounterpartOffline,
  });
  assert.deepEqual(router.forward(stranger, Buffer.from("x")), {
    ok: false,
    reason: "unattached",
    code: RelayCloseCode.ProtocolError,
  });
});

test("mobile detach keeps route; gateway detach removes route and returns mobile", () => {
  const router = new RelayRouter();
  const gateway = new FakePeer("gateway");
  const mobile = new FakePeer("mobile");
  router.attach(gateway, "gateway", ROUTE_A);
  router.attach(mobile, "mobile", ROUTE_A);

  assert.deepEqual(router.detach(mobile), {
    detached: true,
    routeRemoved: false,
    counterpart: null,
  });
  assert.equal(router.stats().pairedRoutes, 0);
  assert.equal(router.attach(new FakePeer("mobile-2"), "mobile", ROUTE_A).ok, true);

  assert.equal(router.detach(gateway).routeRemoved, true);
  assert.equal(router.stats().activeRoutes, 0);
  assert.deepEqual(router.detach(gateway), {
    detached: false,
    routeRemoved: false,
    counterpart: null,
  });
});

test("bounded peer forwards binary frames unchanged and releases queue accounting", () => {
  const socket = new FakeSocket();
  socket.mode = "defer";
  const peer = new BoundedWebSocketPeer("peer", socket, LIMITS);
  const frame = Buffer.from("ciphertext");
  assert.equal(peer.sendData(frame), "queued");
  assert.deepEqual(socket.sent[0], frame);
  assert.equal(peer.bufferedBytes(), frame.byteLength);
  socket.onDeferred.shift()?.();
  assert.equal(peer.bufferedBytes(), 0);
});

test("bounded peer disconnects slow consumers, oversize, empty and failed sends", () => {
  const socket = new FakeSocket();
  socket.mode = "defer";
  const peer = new BoundedWebSocketPeer("peer", socket, {
    maxFrameBytes: 10,
    maxQueuedBytes: 10,
    maxQueuedFrames: 2,
  });
  assert.equal(peer.sendData(Buffer.alloc(6)), "queued");
  assert.equal(peer.sendData(Buffer.alloc(5)), "slow_consumer");
  assert.equal(socket.closeCall?.code, RelayCloseCode.SlowConsumer);
  assert.equal(peer.isOpen(), false);

  const oversizeSocket = new FakeSocket();
  const oversizePeer = new BoundedWebSocketPeer("oversize", oversizeSocket, LIMITS);
  assert.equal(oversizePeer.sendData(Buffer.alloc(4097)), "too_large");
  assert.equal(oversizeSocket.closeCall?.code, RelayCloseCode.MessageTooLarge);

  const emptySocket = new FakeSocket();
  const emptyPeer = new BoundedWebSocketPeer("empty", emptySocket, LIMITS);
  assert.equal(emptyPeer.sendData(Buffer.alloc(0)), "invalid");
  assert.equal(emptySocket.closeCall, null);

  const failedSocket = new FakeSocket();
  failedSocket.mode = "error";
  const failedPeer = new BoundedWebSocketPeer("failed", failedSocket, LIMITS);
  assert.equal(failedPeer.sendData(Buffer.from("x")), "queued");
  assert.equal(failedSocket.closeCall?.code, RelayCloseCode.InternalError);
});

test("static authorizer is role/route/expiry/single-use bound and timing-safe in comparison", () => {
  let now = 1000;
  const token = "0123456789abcdef";
  const grants: StaticJoinGrant[] = [
    { routeId: ROUTE_A, credential: token, roles: ["gateway"], expiresAt: 2000 },
    { routeId: ROUTE_B, credential: token, roles: ["mobile"] },
  ];
  const authorizer = new StaticJoinTokenAuthorizer(grants, {
    now: () => now,
    singleUse: true,
  });
  const base = {
    connectionId: "c",
    remoteAddress: null,
    credential: Buffer.from(token),
  };
  assert.deepEqual(authorizer.authorize({ ...base, role: "gateway", routeId: ROUTE_A }), {
    allowed: true,
  });
  assert.deepEqual(authorizer.authorize({ ...base, role: "gateway", routeId: ROUTE_A }), {
    allowed: false,
    outcome: "invalid_credential",
  });
  assert.deepEqual(authorizer.authorize({ ...base, role: "mobile", routeId: ROUTE_A }), {
    allowed: false,
    outcome: "invalid_credential",
  });
  assert.deepEqual(authorizer.authorize({ ...base, role: "mobile", routeId: ROUTE_B }), {
    allowed: true,
  });
  assert.equal(authorizer.hasActiveGrant(), false);
  now = 2001;
  const expired = new StaticJoinTokenAuthorizer(grants, { now: () => now });
  assert.equal(
    expired.authorize({ ...base, role: "gateway", routeId: ROUTE_A }).allowed,
    false,
  );
});
