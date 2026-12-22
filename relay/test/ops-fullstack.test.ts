import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket, type RawData } from "ws";
import { hashOpsAdminToken } from "../src/control/validation.js";
import { PublicRelayLogger, type PublicRelayLogRecord } from "../src/ops/logging.js";
import { loadPublicRelayService, type PublicRelayService } from "../src/ops/publicService.js";
import {
  decodeAcceptedFrame,
  encodeJoinFrame,
  type RelayAcceptedFrame,
  type RelayPeerRole,
} from "../src/protocol.js";
import { writeProtectedTestFile } from "./testFilePermissions.js";

const OPS_TOKEN = "ops-admin-token-416-0123456789abcdef";
const PUSH_TOKEN = "push-token-fullstack-416-0123456789abcdef";
const METADATA_KEY = Buffer.alloc(32, 0x11);
const PUSH_KEY = Buffer.alloc(32, 0x22);

async function reservePorts(count: number): Promise<number[]> {
  const servers = await Promise.all(
    Array.from({ length: count }, () => {
      return new Promise<{ server: ReturnType<typeof createNetServer>; port: number }>(
        (resolve, reject) => {
          const server = createNetServer();
          server.once("error", reject);
          server.listen(0, "127.0.0.1", () => {
            const address = server.address() as AddressInfo;
            resolve({ server, port: address.port });
          });
        },
      );
    }),
  );
  const ports = servers.map(({ port }) => port);
  await Promise.all(
    servers.map(
      ({ server }) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
  return ports;
}

async function writeConfig(
  dir: string,
  ports: readonly number[],
  overrides: Record<string, unknown> = {},
): Promise<{
  readonly configFile: string;
  readonly stateFile: string;
  readonly metadataKeyFile: string;
  readonly pushKeyFile: string;
}> {
  const configFile = path.join(dir, "public-relay.json");
  const stateFile = path.join(dir, "state.json");
  const metadataKeyFile = path.join(dir, "metadata.key");
  const pushKeyFile = path.join(dir, "push.key");
  writeProtectedTestFile(metadataKeyFile, METADATA_KEY.toString("base64"));
  writeProtectedTestFile(pushKeyFile, PUSH_KEY.toString("base64"));
  writeFileSync(
    configFile,
    JSON.stringify({
      schemaVersion: 1,
      dataPlane: {
        host: "127.0.0.1",
        port: ports[0],
        tls: null,
        allowInsecureLoopback: true,
      },
      controlPlane: {
        host: "127.0.0.1",
        port: ports[1],
        tls: null,
        allowInsecureLoopback: true,
      },
      limits: {
        maxFrameBytes: 4096,
        maxQueuedBytes: 65_536,
        maxQueuedFrames: 16,
        maxRoutes: 100,
        maxConnections: 100,
        handshakeTimeoutMs: 1000,
        heartbeatIntervalMs: 1000,
      },
      security: {
        metadataHmacKeyFile: metadataKeyFile,
        pushEncryptionKeyFile: pushKeyFile,
        opsAdminTokenSha256: hashOpsAdminToken(OPS_TOKEN),
      },
      stateFile,
      push: { mode: "management-only" },
      maintenance: { retentionIntervalMs: 60_000 },
      logging: { level: "info" },
      ...overrides,
    }),
    "utf8",
  );
  return { configFile, stateFile, metadataKeyFile, pushKeyFile };
}

async function requestJson(
  url: string,
  method: "GET" | "POST",
  token: string,
  body?: unknown,
): Promise<{ readonly status: number; readonly body: any; readonly text: string }> {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(url, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  return { status: response.status, body: parsed, text };
}

function rawToBuffer(raw: RawData): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof ArrayBuffer) return Buffer.from(raw);
  if (Array.isArray(raw)) return Buffer.concat(raw.map((entry) => Buffer.from(entry)));
  return Buffer.from(raw);
}

class Client {
  readonly ws: WebSocket;
  readonly #messages: Buffer[] = [];
  readonly #messageWaiters: Array<{
    readonly resolve: (value: Buffer) => void;
    readonly reject: (error: Error) => void;
    readonly timer: NodeJS.Timeout;
  }> = [];
  #closed: { readonly code: number; readonly reason: string } | null = null;
  readonly #closeWaiters: Array<(value: { readonly code: number; readonly reason: string }) => void> =
    [];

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
      /* close is authoritative */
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

  waitClose(timeoutMs = 2000): Promise<{ readonly code: number; readonly reason: string }> {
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

async function openClient(url: string, headers?: Record<string, string>): Promise<Client> {
  const ws = new WebSocket(url, {
    perMessageDeflate: false,
    ...(headers ? { headers } : {}),
  });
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

async function joinRelay(
  url: string,
  role: RelayPeerRole,
  routeId: string,
  token: string,
): Promise<{ readonly client: Client; readonly accepted: RelayAcceptedFrame }> {
  const client = await openClient(url);
  client.ws.send(encodeJoinFrame(role, routeId, Buffer.from(token)), { binary: true });
  const accepted = decodeAcceptedFrame(await client.nextMessage());
  assert.equal(accepted.role, role);
  return { client, accepted };
}

async function expectJoinRejected(
  url: string,
  role: RelayPeerRole,
  routeId: string,
  token: string,
  headers?: Record<string, string>,
): Promise<number> {
  const client = await openClient(url, headers);
  client.ws.send(encodeJoinFrame(role, routeId, Buffer.from(token)), { binary: true });
  const closed = await client.waitClose();
  return closed.code;
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(10);
  }
  throw new Error("condition_timeout");
}

test("full stack issued credentials join through opaque relay and survive restart then revoke", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "relay-ops-fullstack-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ports = await reservePorts(2);
  const files = await writeConfig(dir, ports);
  const records: PublicRelayLogRecord[] = [];
  const logger = new PublicRelayLogger({
    level: "info",
    now: () => Date.now(),
    sink: (record) => records.push(record),
  });
  let service: PublicRelayService = loadPublicRelayService({
    configFile: files.configFile,
    logger,
  });
  t.after(async () => {
    await service.close().catch(() => undefined);
  });
  const endpoints = await service.start();
  assert.equal(endpoints.dataPlane.port, ports[0]);
  assert.equal(endpoints.controlPlane.port, ports[1]);
  assert.equal(endpoints.dataPlane.secure, false);
  const controlBase = `http://127.0.0.1:${endpoints.controlPlane.port}`;
  const dataHttpBase = `http://127.0.0.1:${endpoints.dataPlane.port}`;
  assert.equal((await fetch(`${dataHttpBase}/healthz`)).status, 200);
  assert.equal((await fetch(`${controlBase}/healthz`)).status, 200);
  assert.equal((await fetch(`${controlBase}/readyz`)).status, 200);
  assert.equal((await fetch(`${controlBase}/metrics`)).status, 401);

  const created = await requestJson(`${controlBase}/ops/v1/accounts`, "POST", OPS_TOKEN, {
    displayName: "Ops Tenant",
  });
  assert.equal(created.status, 201);
  const adminToken = created.body.result.adminToken as string;
  const accountId = created.body.result.account.accountId as string;
  const gateway = await requestJson(`${controlBase}/control/v1/devices`, "POST", adminToken, {
    kind: "gateway",
    displayName: "Gateway Host",
  });
  assert.equal(gateway.status, 201);
  const mobile = await requestJson(`${controlBase}/control/v1/devices`, "POST", adminToken, {
    kind: "mobile",
    displayName: "Mobile Device",
  });
  assert.equal(mobile.status, 201);
  const route = await requestJson(`${controlBase}/control/v1/routes`, "POST", adminToken, {
    gatewayDeviceId: gateway.body.result.deviceId,
    mobileDeviceId: mobile.body.result.deviceId,
    label: "fullstack",
  });
  assert.equal(route.status, 201);
  const routeId = route.body.result.routeId as string;
  const gatewayCredential = await requestJson(
    `${controlBase}/control/v1/routes/${encodeURIComponent(routeId)}/credentials`,
    "POST",
    adminToken,
    { role: "gateway" },
  );
  assert.equal(gatewayCredential.status, 201);
  const mobileCredential = await requestJson(
    `${controlBase}/control/v1/routes/${encodeURIComponent(routeId)}/credentials`,
    "POST",
    adminToken,
    { role: "mobile" },
  );
  assert.equal(mobileCredential.status, 201);
  const push = await requestJson(`${controlBase}/control/v1/push-credentials`, "POST", adminToken, {
    deviceId: mobile.body.result.deviceId,
    routeId,
    platform: "ios",
    token: PUSH_TOKEN,
  });
  assert.equal(push.status, 201);

  const opaqueSentinel = Buffer.from(
    `OPAQUE_FRAME_SENTINEL_416_${"x".repeat(48)}`,
    "utf8",
  );
  const gatewayPeer = await joinRelay(
    endpoints.dataPlane.url,
    "gateway",
    routeId,
    gatewayCredential.body.result.token,
  );
  const mobilePeer = await joinRelay(
    endpoints.dataPlane.url,
    "mobile",
    routeId,
    mobileCredential.body.result.token,
  );
  gatewayPeer.client.ws.send(opaqueSentinel, { binary: true });
  assert.deepEqual(await mobilePeer.client.nextMessage(), opaqueSentinel);
  const reverseFrame = Buffer.from([0, 1, 2, 3, 254, 255, 128]);
  mobilePeer.client.ws.send(reverseFrame, { binary: true });
  assert.deepEqual(await gatewayPeer.client.nextMessage(), reverseFrame);

  const metricsResponse = await requestJson(
    `${controlBase}/ops/v1/metrics`,
    "GET",
    OPS_TOKEN,
  );
  assert.equal(metricsResponse.status, 200);
  assert.equal(metricsResponse.body.result.controlPlane.accounts.total, 1);
  assert.equal(metricsResponse.body.result.controlPlane.routes.active, 1);
  assert.equal(metricsResponse.body.result.controlPlane.joins.allowed, 2);
  assert.equal(metricsResponse.body.result.dataPlane.forwardedFrames, 2);
  assert.equal(
    metricsResponse.body.result.dataPlane.forwardedBytes,
    opaqueSentinel.byteLength + reverseFrame.byteLength,
  );
  const prometheusResponse = await fetch(`${controlBase}/metrics`, {
    headers: { authorization: `Bearer ${OPS_TOKEN}` },
  });
  assert.equal(prometheusResponse.status, 200);
  const prometheus = await prometheusResponse.text();
  for (const expected of [
    "sovrel_relay_public_up 1",
    "sovrel_relay_public_ready 1",
    "sovrel_relay_public_accounts_total 1",
    "sovrel_relay_public_routes_active 1",
    "sovrel_relay_public_credentials_active ",
    'sovrel_relay_public_joins_total{outcome="allowed"} 2',
    "sovrel_relay_public_rate_limited_total ",
    "sovrel_relay_public_persistence_failures_total 0",
  ]) {
    assert.equal(prometheus.includes(expected), true, expected);
  }

  const backupFile = path.join(dir, "online-backup.json");
  service.backup(backupFile);
  const stateText = readFileSync(files.stateFile, "utf8");
  const backupText = readFileSync(backupFile, "utf8");
  const logText = JSON.stringify(records);
  const secretValues = [
    opaqueSentinel.toString("utf8"),
    opaqueSentinel.toString("base64"),
    opaqueSentinel.toString("hex"),
    gatewayCredential.body.result.token as string,
    mobileCredential.body.result.token as string,
    adminToken,
    PUSH_TOKEN,
    METADATA_KEY.toString("base64"),
    PUSH_KEY.toString("base64"),
  ];
  for (const secret of secretValues) {
    assert.equal(stateText.includes(secret), false, "state leaked secret");
    assert.equal(backupText.includes(secret), false, "backup leaked secret");
    assert.equal(logText.includes(secret), false, "logs leaked secret");
    assert.equal(prometheus.includes(secret), false, "prometheus leaked secret");
    assert.equal(metricsResponse.text.includes(secret), false, "metrics leaked secret");
  }
  assert.equal(logText.includes(dir), false);

  await service.close();
  assert.equal(service.phase, "stopped");
  await gatewayPeer.client.waitClose();
  await mobilePeer.client.waitClose();

  const restartRecords: PublicRelayLogRecord[] = [];
  service = loadPublicRelayService({
    configFile: files.configFile,
    logger: new PublicRelayLogger({
      level: "info",
      now: () => Date.now(),
      sink: (record) => restartRecords.push(record),
    }),
  });
  await service.start();
  assert.equal(
    await expectJoinRejected(
      endpoints.dataPlane.url,
      "gateway",
      routeId,
      gatewayCredential.body.result.token,
    ),
    4001,
  );
  const secondGatewayCredential = await requestJson(
    `${controlBase}/control/v1/routes/${encodeURIComponent(routeId)}/credentials`,
    "POST",
    adminToken,
    { role: "gateway" },
  );
  assert.equal(secondGatewayCredential.status, 201);
  const secondMobileCredential = await requestJson(
    `${controlBase}/control/v1/routes/${encodeURIComponent(routeId)}/credentials`,
    "POST",
    adminToken,
    { role: "mobile" },
  );
  assert.equal(secondMobileCredential.status, 201);
  const unusedMobileCredential = await requestJson(
    `${controlBase}/control/v1/routes/${encodeURIComponent(routeId)}/credentials`,
    "POST",
    adminToken,
    { role: "mobile" },
  );
  assert.equal(unusedMobileCredential.status, 201);
  const secondGatewayPeer = await joinRelay(
    endpoints.dataPlane.url,
    "gateway",
    routeId,
    secondGatewayCredential.body.result.token,
  );
  const secondMobilePeer = await joinRelay(
    endpoints.dataPlane.url,
    "mobile",
    routeId,
    secondMobileCredential.body.result.token,
  );
  const revoked = await requestJson(
    `${controlBase}/control/v1/devices/${encodeURIComponent(mobile.body.result.deviceId)}/revoke`,
    "POST",
    adminToken,
  );
  assert.equal(revoked.status, 200);
  assert.equal(revoked.body.result.status, "revoked");
  const deviceRevocationClosures = await Promise.all([
    secondGatewayPeer.client.waitClose(),
    secondMobilePeer.client.waitClose(),
  ]);
  for (const closure of deviceRevocationClosures) {
    assert.equal(closure.code, 4012);
    assert.equal(closure.reason, "device_revoked");
  }
  assert.equal(
    await expectJoinRejected(
      endpoints.dataPlane.url,
      "mobile",
      routeId,
      unusedMobileCredential.body.result.token,
    ),
    4001,
  );
  const issueAfterRevoke = await requestJson(
    `${controlBase}/control/v1/routes/${encodeURIComponent(routeId)}/credentials`,
    "POST",
    adminToken,
    { role: "mobile" },
  );
  assert.equal(issueAfterRevoke.status, 409);
  assert.equal(issueAfterRevoke.body.error.code, "route_inactive");
  await waitFor(() => service.controlPlane.metrics().joins.denied.route_inactive >= 1);
  const postRestartMetrics = service.metrics();
  assert.equal(postRestartMetrics.controlPlane.joins.denied.credential_reused >= 1, true);
  assert.equal(postRestartMetrics.controlPlane.joins.denied.route_inactive >= 1, true);
  assert.equal(postRestartMetrics.controlPlane.devices.revoked, 1);
  assert.equal(JSON.stringify(postRestartMetrics).includes(opaqueSentinel.toString()), false);
  assert.equal(JSON.stringify(restartRecords).includes(opaqueSentinel.toString()), false);
});

test("full stack route and account revocation close both attached roles", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "relay-ops-revocation-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ports = await reservePorts(2);
  const files = await writeConfig(dir, ports);
  const service = loadPublicRelayService({ configFile: files.configFile });
  t.after(async () => {
    await service.close().catch(() => undefined);
  });
  const endpoints = await service.start();
  const controlBase = `http://127.0.0.1:${endpoints.controlPlane.port}`;

  const createJoinedRoute = async (label: string) => {
    const created = await requestJson(`${controlBase}/ops/v1/accounts`, "POST", OPS_TOKEN, {
      displayName: `Tenant ${label}`,
    });
    assert.equal(created.status, 201);
    const adminToken = created.body.result.adminToken as string;
    const accountId = created.body.result.account.accountId as string;
    const gateway = await requestJson(`${controlBase}/control/v1/devices`, "POST", adminToken, {
      kind: "gateway",
      displayName: `Gateway ${label}`,
    });
    const mobile = await requestJson(`${controlBase}/control/v1/devices`, "POST", adminToken, {
      kind: "mobile",
      displayName: `Mobile ${label}`,
    });
    const route = await requestJson(`${controlBase}/control/v1/routes`, "POST", adminToken, {
      gatewayDeviceId: gateway.body.result.deviceId,
      mobileDeviceId: mobile.body.result.deviceId,
      label,
    });
    assert.equal(route.status, 201);
    const routeId = route.body.result.routeId as string;
    const gatewayCredential = await requestJson(
      `${controlBase}/control/v1/routes/${encodeURIComponent(routeId)}/credentials`,
      "POST",
      adminToken,
      { role: "gateway" },
    );
    const mobileCredential = await requestJson(
      `${controlBase}/control/v1/routes/${encodeURIComponent(routeId)}/credentials`,
      "POST",
      adminToken,
      { role: "mobile" },
    );
    assert.equal(gatewayCredential.status, 201);
    assert.equal(mobileCredential.status, 201);
    const gatewayPeer = await joinRelay(
      endpoints.dataPlane.url,
      "gateway",
      routeId,
      gatewayCredential.body.result.token,
    );
    const mobilePeer = await joinRelay(
      endpoints.dataPlane.url,
      "mobile",
      routeId,
      mobileCredential.body.result.token,
    );
    return {
      accountId,
      adminToken,
      routeId,
      mobileDeviceId: mobile.body.result.deviceId as string,
      gatewayPeer,
      mobilePeer,
    };
  };

  const routeCase = await createJoinedRoute("route-revoke");
  const routeRevoked = await requestJson(
    `${controlBase}/control/v1/routes/${encodeURIComponent(routeCase.routeId)}/revoke`,
    "POST",
    routeCase.adminToken,
  );
  assert.equal(routeRevoked.status, 200);
  const routeClosures = await Promise.all([
    routeCase.gatewayPeer.client.waitClose(),
    routeCase.mobilePeer.client.waitClose(),
  ]);
  for (const closure of routeClosures) {
    assert.equal(closure.code, 4012);
    assert.equal(closure.reason, "route_revoked");
  }
  const repeatedRouteRevoke = await requestJson(
    `${controlBase}/control/v1/routes/${encodeURIComponent(routeCase.routeId)}/revoke`,
    "POST",
    routeCase.adminToken,
  );
  assert.equal(repeatedRouteRevoke.status, 200);

  const accountCase = await createJoinedRoute("account-revoke");
  const accountRevoked = await requestJson(
    `${controlBase}/ops/v1/accounts/${encodeURIComponent(accountCase.accountId)}/revoke`,
    "POST",
    OPS_TOKEN,
  );
  assert.equal(accountRevoked.status, 200);
  const accountClosures = await Promise.all([
    accountCase.gatewayPeer.client.waitClose(),
    accountCase.mobilePeer.client.waitClose(),
  ]);
  for (const closure of accountClosures) {
    assert.equal(closure.code, 4012);
    assert.equal(closure.reason, "account_revoked");
  }

  const suspendCase = await createJoinedRoute("account-suspend");
  const suspended = await requestJson(
    `${controlBase}/ops/v1/accounts/${encodeURIComponent(suspendCase.accountId)}/suspend`,
    "POST",
    OPS_TOKEN,
  );
  assert.equal(suspended.status, 200);
  assert.equal(suspended.body.result.status, "suspended");
  const suspendClosures = await Promise.all([
    suspendCase.gatewayPeer.client.waitClose(),
    suspendCase.mobilePeer.client.waitClose(),
  ]);
  for (const closure of suspendClosures) {
    assert.equal(closure.code, 4012);
    assert.equal(closure.reason, "account_suspended");
  }
  assert.equal(
    service.controlPlane.getRouteView(suspendCase.accountId, suspendCase.routeId).status,
    "active",
  );
  const resumed = await requestJson(
    `${controlBase}/ops/v1/accounts/${encodeURIComponent(suspendCase.accountId)}/resume`,
    "POST",
    OPS_TOKEN,
  );
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.result.status, "active");

  const keyEpochCase = await createJoinedRoute("key-epoch");
  const rotated = await requestJson(
    `${controlBase}/control/v1/devices/${encodeURIComponent(keyEpochCase.mobileDeviceId)}/key-epoch`,
    "POST",
    keyEpochCase.adminToken,
    { keyEpoch: 2 },
  );
  assert.equal(rotated.status, 200);
  assert.equal(rotated.body.result.keyEpoch, 2);
  const keyEpochClosures = await Promise.all([
    keyEpochCase.gatewayPeer.client.waitClose(),
    keyEpochCase.mobilePeer.client.waitClose(),
  ]);
  for (const closure of keyEpochClosures) {
    assert.equal(closure.code, 4012);
    assert.equal(closure.reason, "device_key_rotated");
  }
  assert.equal(
    service.controlPlane.getRouteView(keyEpochCase.accountId, keyEpochCase.routeId).status,
    "active",
  );
});

test("trusted loopback proxy derives independent join rate-limit buckets from one strict IP", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "relay-ops-proxy-ip-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ports = await reservePorts(2);
  const files = await writeConfig(dir, ports, {
    policy: { joinAttemptsPerIp: 1 },
    clientAddress: {
      mode: "trusted-loopback-proxy",
      header: "x-forwarded-for",
    },
  });
  const service = loadPublicRelayService({ configFile: files.configFile });
  t.after(async () => {
    await service.close().catch(() => undefined);
  });
  const endpoints = await service.start();
  const invalidRoute = "route_proxy_abcdefghijklmnop";
  const invalidToken = "wrong___token_0123456789abcdef";
  const clientIp = { "x-forwarded-for": "203.0.113.40" };
  const otherIp = { "x-forwarded-for": "203.0.113.41" };

  assert.equal(
    await expectJoinRejected(
      endpoints.dataPlane.url,
      "gateway",
      invalidRoute,
      invalidToken,
      clientIp,
    ),
    4001,
  );
  assert.equal(
    await expectJoinRejected(
      endpoints.dataPlane.url,
      "gateway",
      invalidRoute,
      invalidToken,
      clientIp,
    ),
    4011,
  );
  assert.equal(
    await expectJoinRejected(
      endpoints.dataPlane.url,
      "gateway",
      invalidRoute,
      invalidToken,
      otherIp,
    ),
    4001,
  );
  const controlBase = `http://127.0.0.1:${endpoints.controlPlane.port}`;
  const metrics = await requestJson(
    `${controlBase}/ops/v1/metrics`,
    "GET",
    OPS_TOKEN,
  );
  assert.equal(metrics.status, 200);
  assert.equal(metrics.body.result.controlPlane.joins.denied.rate_limited, 1);
  assert.equal(metrics.body.result.controlPlane.joins.denied.unknown_route, 2);
});
