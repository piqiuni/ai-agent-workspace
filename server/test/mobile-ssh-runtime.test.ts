import assert from "node:assert/strict";
import crypto from "node:crypto";
import net from "node:net";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { MAX_NOISE_OUTER_FRAME_BYTES } from "@sovrel/p2p-transport";

import { encodeMobileNoisePreamble } from "../../mobile/src/transport/mobileNoisePreamble.js";
import { deviceKeyFingerprint, type DevicePublicBundle } from "../src/deviceTranscript.js";
import { createMobileGatewayRuntime, type MobileGatewayRuntime } from "../src/mobile/gateway/runtime.js";
import type {
  GatewayNoiseEngine,
  GatewayNoiseHandshake,
  GatewayNoiseSession,
} from "../src/mobile/gateway/noiseTransport.js";
import { mobileGrantSetDigest } from "../src/mobile/identity/capabilities.js";
import { mobilePairingBootstrapDigest } from "../src/mobile/identity/pairingProbe.js";
import { buildMobilePairingTranscript } from "../src/mobile/identity/transcript.js";
import type { MobileGrant, MobileRoute } from "../src/mobile/identity/types.js";
import { hashMobilePairingCode } from "../src/mobile/identity/validation.js";
import {
  attachSshDirectIngress,
  createSshDirectPolicy,
  createSshDirectProtocolIngress,
  ensureSshAuthorizedKeySchema,
  readSshDirectListenerConfig,
  renderRestrictedAuthorizedKey,
  renderWindowsOpenSshConfig,
  sshAuthorizedKeyRouteId,
  sshDirectRestrictionEvidenceDigest,
  SSH_DIRECT_REQUIRED_RESTRICTION_CHECKS,
  type SshDirectPolicy,
  type SshDirectProtocolIngress,
} from "../src/mobile/ssh/index.js";

const NOW = 1_800_000_000_000;
const OWNER = "64b000000000000000000001";
const REQUEST_ID = "mpr:v1:77777777-7777-4777-8777-777777777777";
const MASTER = Buffer.alloc(32, 7);
const FINGERPRINT = `SHA256:${"A".repeat(43)}`;
const ROUTE: MobileRoute = {
  kind: "ssh",
  host: "win-gw.example.test",
  port: 22222,
  username: "sovrel-mobile-test",
  hostKeyFingerprint: FINGERPRINT,
  mobileProtocolPort: 19_443,
};

function sshPolicy(
  route: MobileRoute = ROUTE,
  gatewayHttpPort = 8060,
): SshDirectPolicy {
  if (route.kind !== "ssh") throw new Error("SSH test route required");
  const binding = {
    version: "ssh-direct-restriction-binding-v1" as const,
    sshEndpointHost: route.host,
    sshEndpointPort: route.port,
    sshUsername: route.username,
    mobileProtocolPort: route.mobileProtocolPort,
  };
  const baseEvidence = {
    version: "windows-openssh-restrictions-v1" as const,
    status: "verified" as const,
    opensshVersion: "OpenSSH_for_Windows_9.5p2, LibreSSL 3.8.2",
    accountKind: "dedicated-non-admin" as const,
    binding,
    checks: Object.fromEntries(
      SSH_DIRECT_REQUIRED_RESTRICTION_CHECKS.map((name) => [name, true]),
    ),
    verifiedAt: NOW,
  };
  return createSshDirectPolicy(
    {
      route,
      hostKeyAlgorithm: "ssh-ed25519",
      evidence: {
        ...baseEvidence,
        evidenceDigest: sshDirectRestrictionEvidenceDigest(baseEvidence),
      },
      maxConnections: 4,
    },
    { gatewayHttpPort, now: NOW },
  );
}

function outerFrame(payload: Uint8Array): Uint8Array {
  const output = new Uint8Array(4 + payload.byteLength);
  output[0] = (payload.byteLength >>> 24) & 0xff;
  output[1] = (payload.byteLength >>> 16) & 0xff;
  output[2] = (payload.byteLength >>> 8) & 0xff;
  output[3] = payload.byteLength & 0xff;
  output.set(payload, 4);
  return output;
}

function splitOuterFrame(frame: Uint8Array): Uint8Array {
  if (frame.byteLength < 5) throw new Error("outer_frame_invalid");
  const length =
    frame[0]! * 0x1000000 +
    ((frame[1]! << 16) >>> 0) +
    (frame[2]! << 8) +
    frame[3]!;
  if (length <= 0 || length !== frame.byteLength - 4) throw new Error("outer_frame_invalid");
  return frame.subarray(4);
}

function xor(bytes: Uint8Array): Uint8Array {
  return Uint8Array.from(bytes, (byte) => byte ^ 0x55);
}

function lengthPrefixedJson(value: unknown): Uint8Array {
  const payload = new TextEncoder().encode(JSON.stringify(value));
  const output = new Uint8Array(payload.byteLength + 4);
  output[0] = (payload.byteLength >>> 24) & 0xff;
  output[1] = (payload.byteLength >>> 16) & 0xff;
  output[2] = (payload.byteLength >>> 8) & 0xff;
  output[3] = payload.byteLength & 0xff;
  output.set(payload, 4);
  return output;
}

function parseLengthPrefixedJson(frame: Uint8Array): Record<string, unknown> {
  if (frame.byteLength < 5) throw new Error("protocol_frame_invalid");
  const length =
    frame[0]! * 0x1000000 +
    ((frame[1]! << 16) >>> 0) +
    (frame[2]! << 8) +
    frame[3]!;
  if (length <= 0 || length !== frame.byteLength - 4) throw new Error("protocol_frame_invalid");
  const parsed = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(frame.subarray(4)),
  ) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("protocol_frame_invalid");
  }
  return parsed as Record<string, unknown>;
}

const openedPseudoNoiseFrameLengths: number[] = [];

class PseudoNoiseSession implements GatewayNoiseSession {
  async seal(payload: Uint8Array): Promise<Uint8Array> {
    return outerFrame(xor(payload));
  }

  async open(frame: Uint8Array): Promise<Uint8Array> {
    openedPseudoNoiseFrameLengths.push(frame.byteLength);
    return xor(splitOuterFrame(frame));
  }

  async close(): Promise<void> {}
}

class PseudoNoiseHandshake implements GatewayNoiseHandshake {
  async readInitiatorMessage(frame: Uint8Array): Promise<Uint8Array> {
    assert.equal(Buffer.from(splitOuterFrame(frame)).toString("utf8"), "M1");
    return new Uint8Array();
  }

  async createResponderMessage(): Promise<Uint8Array> {
    return outerFrame(Buffer.from("M2"));
  }

  async finish(): Promise<{
    readonly handshakeHash: Uint8Array;
    readonly session: PseudoNoiseSession;
  }> {
    return { handshakeHash: new Uint8Array(32), session: new PseudoNoiseSession() };
  }

  async abort(): Promise<void> {}
}

const pseudoNoiseEngine: GatewayNoiseEngine = {
  async startResponder() {
    return new PseudoNoiseHandshake();
  },
};

class FrameReader {
  readonly #socket: net.Socket;
  readonly #frames: Uint8Array[] = [];
  readonly #waiters: Array<{
    resolve(frame: Uint8Array): void;
    reject(error: Error): void;
  }> = [];
  #buffer = Buffer.alloc(0);
  #closed = false;

  constructor(socket: net.Socket) {
    this.#socket = socket;
    socket.on("data", (chunk: Buffer) => {
      this.#buffer = Buffer.concat([this.#buffer, chunk]);
      while (this.#buffer.byteLength >= 4) {
        const length = this.#buffer.readUInt32BE(0);
        const total = 4 + length;
        if (length <= 0 || total > MAX_NOISE_OUTER_FRAME_BYTES) {
          this.fail(new Error("frame_too_large"));
          return;
        }
        if (this.#buffer.byteLength < total) break;
        const frame = Uint8Array.from(this.#buffer.subarray(0, total));
        this.#buffer = this.#buffer.subarray(total);
        this.deliver(frame);
      }
    });
    socket.once("close", () => {
      this.#closed = true;
      this.fail(new Error("socket_closed"));
    });
    socket.once("error", (error) => {
      this.#closed = true;
      this.fail(error);
    });
  }

  next(timeoutMs = 2_000): Promise<Uint8Array> {
    const frame = this.#frames.shift();
    if (frame) return Promise.resolve(frame);
    if (this.#closed) return Promise.reject(new Error("socket_closed"));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.#waiters.findIndex((entry) => entry.resolve === resolve);
        if (index >= 0) this.#waiters.splice(index, 1);
        reject(new Error("frame_timeout"));
      }, timeoutMs);
      this.#waiters.push({
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
    });
  }

  closed(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    return new Promise((resolve) => this.#socket.once("close", () => resolve()));
  }

  private deliver(frame: Uint8Array): void {
    const waiter = this.#waiters.shift();
    if (waiter) waiter.resolve(frame);
    else this.#frames.push(frame);
  }

  private fail(error: Error): void {
    for (const waiter of this.#waiters.splice(0)) waiter.reject(error);
  }
}

class PseudoNoiseClient {
  readonly #socket: net.Socket;
  readonly #reader: FrameReader;

  private constructor(socket: net.Socket, reader: FrameReader) {
    this.#socket = socket;
    this.#reader = reader;
  }

  static async connect(
    port: number,
    binding: unknown,
    deviceBundle: DevicePublicBundle,
  ): Promise<PseudoNoiseClient> {
    const socket = net.connect({ host: "127.0.0.1", port });
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    const reader = new FrameReader(socket);
    socket.write(encodeMobileNoisePreamble(binding as never, deviceBundle));
    socket.write(outerFrame(Buffer.from("M1")));
    const m2 = await reader.next();
    assert.equal(Buffer.from(splitOuterFrame(m2)).toString("utf8"), "M2");
    return new PseudoNoiseClient(socket, reader);
  }

  async send(message: Record<string, unknown>): Promise<void> {
    this.#socket.write(outerFrame(xor(lengthPrefixedJson(message))));
  }

  sendRaw(frame: Uint8Array): void {
    this.#socket.write(frame);
  }

  async receive(): Promise<Record<string, unknown>> {
    return parseLengthPrefixedJson(xor(splitOuterFrame(await this.#reader.next())));
  }

  async request(
    method: string,
    params: Record<string, unknown>,
    operationId?: string,
  ): Promise<Record<string, unknown>> {
    const requestId = crypto.randomUUID();
    await this.send({
      v: 1,
      type: "request",
      requestId,
      method,
      params,
      ...(operationId ? { operationId } : {}),
    });
    const response = await this.receive();
    assert.equal(response.type, "response");
    assert.equal(response.replyTo, requestId);
    return response;
  }

  async hello(): Promise<void> {
    const clientRequestId = crypto.randomUUID();
    await this.send({
      v: 1,
      type: "hello",
      clientRequestId,
      protocolVersions: [1],
      client: { platform: "android", appVersion: "test" },
    });
    const welcome = await this.receive();
    assert.equal(welcome.type, "welcome");
    assert.equal(welcome.replyTo, clientRequestId);
  }

  async closeAndWait(): Promise<void> {
    const closed = this.#reader.closed();
    this.#socket.destroy();
    await closed;
  }

  waitClosed(timeoutMs = 2_000): Promise<void> {
    return Promise.race([
      this.#reader.closed(),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("socket_close_timeout")), timeoutMs);
      }),
    ]);
  }
}

function deviceFixture() {
  const signing = crypto.generateKeyPairSync("ed25519");
  const encryption = crypto.generateKeyPairSync("x25519");
  const bundle: DevicePublicBundle = {
    version: "device-public-bundle-v1",
    deviceId: "dev:v1:44444444-4444-4444-8444-444444444444",
    ed25519PublicKey: (signing.publicKey.export({ format: "jwk" }) as { x: string }).x,
    x25519PublicKey: (encryption.publicKey.export({ format: "jwk" }) as { x: string }).x,
    signingAlgorithm: "Ed25519",
    encryptionAlgorithm: "X25519",
    keyEpoch: 3,
    createdAt: NOW - 500,
  };
  return { bundle, privateKey: signing.privateKey };
}

function bindingFor(
  runtime: MobileGatewayRuntime,
  device: DevicePublicBundle,
  capabilityDigest: string,
  bootstrapDigest: string,
  route: MobileRoute = ROUTE,
) {
  return {
    protocol: "Noise_IK_25519_ChaChaPoly_BLAKE2s" as const,
    protocolVersion: 1 as const,
    gatewayId: runtime.gateway.gatewayId,
    deviceId: device.deviceId,
    gatewayKeyEpoch: runtime.gateway.keyEpoch,
    deviceKeyEpoch: device.keyEpoch,
    capabilitySetDigest: Uint8Array.from(Buffer.from(capabilityDigest, "hex")),
    route,
    bootstrapDigest: Uint8Array.from(Buffer.from(bootstrapDigest, "hex")),
    connectionNonce: crypto.randomBytes(32),
  };
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

test("SSH listener config is off by default and rejects HTTP/8060/conflicting ports", () => {
  assert.deepEqual(readSshDirectListenerConfig({}, 8060), { enabled: false });
  assert.deepEqual(
    readSshDirectListenerConfig({ SOVREL_MOBILE_SSH_DIRECT: "1" }, 8060),
    { enabled: true, host: "127.0.0.1", port: 19_443, maxConnections: 4 },
  );
  assert.deepEqual(
    readSshDirectListenerConfig(
      {
        SOVREL_MOBILE_SSH_DIRECT: "1",
        SOVREL_MOBILE_SSH_DIRECT_PORT: "20443",
      },
      8060,
    ),
    { enabled: true, host: "127.0.0.1", port: 20_443, maxConnections: 4 },
  );
  for (const value of ["8060", "19443", "1023", "65536", "abc"]) {
    assert.throws(
      () =>
        readSshDirectListenerConfig(
          {
            SOVREL_MOBILE_SSH_DIRECT: "1",
            SOVREL_MOBILE_SSH_DIRECT_PORT: value,
          },
          value === "19443" ? 19_443 : 8060,
        ),
    );
  }
  assert.throws(() =>
    readSshDirectListenerConfig({ SOVREL_MOBILE_SSH_DIRECT: "yes" }, 8060),
  );
});

test("Windows OpenSSH rendering uses loopback, fixed forwarding, and key-only restrictions", () => {
  const publicKey = `ssh-ed25519 ${"A".repeat(43)} offline-test`;
  assert.equal(
    renderRestrictedAuthorizedKey(publicKey, 19_443),
    `restrict,port-forwarding,permitopen="127.0.0.1:19443" ${publicKey}`,
  );
  const config = renderWindowsOpenSshConfig({
    accountName: "sovrel-mobile-test-verify",
    sshPort: 22222,
    hostKeyPath: "C:\\temp\\bundle\\ssh_host_ed25519_key",
    authorizedKeysPath: "C:\\temp\\bundle\\authorized_keys",
    denyCommandPath: "C:\\temp\\bundle\\deny-command.cmd",
    pidFile: "C:\\temp\\bundle\\sshd.pid",
    mobileProtocolPort: 19_443,
    gatewayHttpPort: 8060,
  });
  assert.match(config, /^ListenAddress 127\.0\.0\.1$/m);
  assert.match(config, /^PermitOpen 127\.0\.0\.1:19443$/m);
  assert.match(config, /^AllowTcpForwarding local$/m);
  assert.match(config, /^PermitTTY no$/m);
  assert.match(config, /^PasswordAuthentication no$/m);
  assert.doesNotMatch(config, /^Subsystem\s+sftp/im);
  assert.throws(() =>
    renderRestrictedAuthorizedKey(publicKey, 8060),
  );
  assert.throws(() => renderRestrictedAuthorizedKey(publicKey, 20_443, 20_443));
  const customHttpConfig = renderWindowsOpenSshConfig({
    accountName: "sovrel-mobile-test-verify",
    sshPort: 22222,
    hostKeyPath: "C:\\temp\\bundle\\ssh_host_ed25519_key",
    authorizedKeysPath: "C:\\temp\\bundle\\authorized_keys",
    denyCommandPath: "C:\\temp\\bundle\\deny-command.cmd",
    pidFile: "C:\\temp\\bundle\\sshd.pid",
    mobileProtocolPort: 19_443,
    gatewayHttpPort: 18_060,
  });
  assert.match(customHttpConfig, /^PermitOpen 127\.0\.0\.1:19443$/m);
  assert.throws(() => renderRestrictedAuthorizedKey(publicKey, 18_060, 18_060));
  assert.throws(() =>
    renderWindowsOpenSshConfig({
      accountName: "sovrel-mobile-test-verify",
      sshPort: 22222,
      hostKeyPath: "C:\\temp\\bundle\\ssh_host_ed25519_key",
      authorizedKeysPath: "C:\\temp\\bundle\\authorized_keys",
      denyCommandPath: "C:\\temp\\bundle\\deny-command.cmd",
      pidFile: "C:\\temp\\bundle\\sshd.pid",
      mobileProtocolPort: 20_443,
      gatewayHttpPort: 20_443,
    }),
  );
  for (const invalidPath of [
    "relative\\ssh_host_ed25519_key",
    "/tmp/ssh_host_ed25519_key",
  ]) {
    assert.throws(
      () =>
        renderWindowsOpenSshConfig({
          accountName: "sovrel-mobile-test-verify",
          sshPort: 22222,
          hostKeyPath: invalidPath,
          authorizedKeysPath: "C:\\temp\\bundle\\authorized_keys",
          denyCommandPath: "C:\\temp\\bundle\\deny-command.cmd",
          pidFile: "C:\\temp\\bundle\\sshd.pid",
          mobileProtocolPort: 19_443,
          gatewayHttpPort: 8060,
        }),
      /openssh_path_invalid/,
    );
  }
});

test("SSH ingress bounds channels and closes incomplete handshakes", async () => {
  const database = new DatabaseSync(":memory:");
  const runtime = createMobileGatewayRuntime({
    database,
    masterSecret: MASTER,
    gatewayVersion: "0.1.73-ssh-timeout-test",
    enabled: true,
    now: () => NOW,
    noiseEngine: pseudoNoiseEngine,
  });
  const ingress = createSshDirectProtocolIngress(runtime, {
    database,
    gatewayHttpPort: 8060,
    policy: sshPolicy({ ...ROUTE, mobileProtocolPort: 20_443 }),
    port: 20_443,
    maxConnections: 1,
    handshakeTimeoutMs: 80,
  });
  const sockets: net.Socket[] = [];
  try {
    await ingress.listen();
    const first = net.connect({ host: "127.0.0.1", port: 20_443 });
    sockets.push(first);
    await new Promise<void>((resolve, reject) => {
      first.once("connect", resolve);
      first.once("error", reject);
    });
    const firstClosed = new Promise<void>((resolve) => first.once("close", () => resolve()));
    const second = net.connect({ host: "127.0.0.1", port: 20_443 });
    sockets.push(second);
    second.once("error", () => {});
    await new Promise<void>((resolve) => second.once("close", () => resolve()));
    assert.equal(ingress.stats().active, 1);
    await firstClosed;
    assert.equal(ingress.stats().active, 0);
    assert.ok(ingress.stats().rejected >= 1);
  } finally {
    for (const socket of sockets) socket.destroy();
    await ingress.close();
    await runtime.close();
    database.close();
  }
});

test("SSH ingress performs pairing, binds bootstrap, enforces grant revision, and closes on revocation", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  const runtime = createMobileGatewayRuntime({
    database,
    masterSecret: MASTER,
    gatewayVersion: "0.1.73-ssh-test",
    enabled: true,
    now: () => NOW,
    noiseEngine: pseudoNoiseEngine,
  });
  const policy = sshPolicy(ROUTE);
  const ingress: SshDirectProtocolIngress = createSshDirectProtocolIngress(runtime, {
    database,
    gatewayHttpPort: 8060,
    policy,
    port: 19_443,
    handshakeTimeoutMs: 1_000,
    revalidateIntervalMs: 20,
  });
  let revocationCallbacks = 0;
  attachSshDirectIngress(runtime, {
    async revokeDevice(deviceId) {
      revocationCallbacks += 1;
      await ingress.revokeDevice(deviceId);
    },
    close: () => ingress.close(),
  });
  const clientSockets: PseudoNoiseClient[] = [];
  let stage = "listen";
  try {
    await ingress.listen();
    stage = "intent";
    const grants: MobileGrant[] = [{
      capability: "sessions.read",
      resource: { kind: "gateway", id: runtime.gateway.gatewayId },
      constraints: {},
    }];
    const pairingCode = Buffer.alloc(32, 0x42).toString("base64url");
    const created = runtime.identityService.createPairingIntent({
      userId: OWNER,
      gatewayDisplayName: "SSH Runtime Gateway",
      gatewayPublicBundle: runtime.gateway.publicBundle,
      routes: [ROUTE],
      requestedGrants: grants,
      pairingCode,
      ttlMs: 5 * 60_000,
    });
    assert.equal(created.ok, true, created.ok ? "" : `${created.error.code}: ${created.error.message}`);
    if (!created.ok) throw new Error("pairing intent creation failed");
    const bootstrap = created.value.bootstrap;
    const bootstrapDigest = mobilePairingBootstrapDigest(bootstrap);
    const device = deviceFixture();
    const nonce = Buffer.alloc(32, 7).toString("base64url");
    const transcript = buildMobilePairingTranscript({
      gatewayId: bootstrap.gateway.id,
      gatewayFingerprint: bootstrap.gateway.keyFingerprint,
      intentId: bootstrap.intentId,
      pairingCodeHash: hashMobilePairingCode(pairingCode),
      deviceBundle: device.bundle,
      deviceFingerprint: deviceKeyFingerprint(device.bundle),
      grants,
      nonce,
      issuedAt: NOW,
    });
    const signature = crypto.sign(null, transcript, device.privateKey).toString("base64url");
    const emptyDigest = mobileGrantSetDigest([]);

    stage = "pending connect";
    const pending = await PseudoNoiseClient.connect(
      19_443,
      bindingFor(runtime, device.bundle, emptyDigest, bootstrapDigest),
      device.bundle,
    );
    clientSockets.push(pending);
    stage = "pending hello";
    await pending.hello();
    stage = "pending capability";
    const capabilityList = await pending.request("capability.list", { pageSize: 32 });
    assert.equal(capabilityList.ok, true);
    stage = "pairing enroll";
    const enroll = await pending.request(
      "pairing.enroll",
      {
        requestId: REQUEST_ID,
        bootstrap,
        devicePublicBundle: device.bundle,
        platform: "android",
        displayLabel: "SSH Phone",
        requestedGrants: grants,
        nonce,
        issuedAt: NOW,
        signature,
      },
      REQUEST_ID.slice("mpr:v1:".length),
    );
    assert.equal(enroll.ok, true, JSON.stringify(enroll));
    stage = "approve";
    const approved = runtime.identityService.approvePairingRequest({
      requestId: REQUEST_ID,
      actorUserId: OWNER,
      approvedGrants: grants,
    });
    assert.equal(approved.ok, true);
    ensureSshAuthorizedKeySchema(database);
    const routeId = sshAuthorizedKeyRouteId(ROUTE, policy);
    database.prepare(
      `INSERT INTO mobile_ssh_authorized_keys (
        gateway_id, device_id, user_id, intent_id, bootstrap_digest,
        route_id, route_handle, key_handle, key_fingerprint, public_key,
        route_json, status, removal_reason, created_at, updated_at, removed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, NULL)`,
    ).run(
      runtime.gateway.gatewayId,
      device.bundle.deviceId,
      OWNER,
      bootstrap.intentId,
      bootstrapDigest,
      routeId,
      "sshroute:v1:11111111-1111-4111-8111-111111111111",
      "sshkey:v1:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      `SHA256:${"B".repeat(43)}`,
      `ssh-ed25519 ${"A".repeat(68)}`,
      JSON.stringify(ROUTE),
      NOW,
      NOW,
    );
    stage = "pairing status";
    const status = await pending.request("pairing.status", {
      requestId: REQUEST_ID,
      deviceId: device.bundle.deviceId,
      gatewayId: runtime.gateway.gatewayId,
      bootstrap,
    });
    assert.equal(status.ok, true, JSON.stringify(status));
    assert.equal((status.result as { status?: string }).status, "approved");
    stage = "pending close";
    await pending.closeAndWait();

    stage = "approved connect";
    const approvedBinding = bindingFor(
      runtime,
      device.bundle,
      mobileGrantSetDigest(grants),
      bootstrapDigest,
    );
    const live = await PseudoNoiseClient.connect(19_443, approvedBinding, device.bundle);
    clientSockets.push(live);
    await live.hello();
    assert.equal((await live.request("capability.list", { pageSize: 32 })).ok, true);

    stage = "max outer frame accepted";
    const maxClient = await PseudoNoiseClient.connect(19_443, approvedBinding, device.bundle);
    clientSockets.push(maxClient);
    await maxClient.hello();
    await maxClient.request("capability.list", { pageSize: 32 });
    const maxOpenedBefore = openedPseudoNoiseFrameLengths.length;
    const maxFrame = outerFrame(xor(new Uint8Array(MAX_NOISE_OUTER_FRAME_BYTES - 4)));
    assert.equal(maxFrame.byteLength, MAX_NOISE_OUTER_FRAME_BYTES);
    maxClient.sendRaw(maxFrame);
    await waitFor(
      () =>
        openedPseudoNoiseFrameLengths
          .slice(maxOpenedBefore)
          .includes(MAX_NOISE_OUTER_FRAME_BYTES),
      "max SSH outer frame reaches Noise session",
    );
    await maxClient.waitClosed();
    await waitFor(() => ingress.stats().active === 1, "max frame cleanup");

    stage = "over max outer frame rejected";
    const overClient = await PseudoNoiseClient.connect(19_443, approvedBinding, device.bundle);
    clientSockets.push(overClient);
    await overClient.hello();
    await overClient.request("capability.list", { pageSize: 32 });
    const overOpenedBefore = openedPseudoNoiseFrameLengths.length;
    const overFrame = outerFrame(xor(new Uint8Array(MAX_NOISE_OUTER_FRAME_BYTES - 3)));
    assert.equal(overFrame.byteLength, MAX_NOISE_OUTER_FRAME_BYTES + 1);
    overClient.sendRaw(overFrame);
    await overClient.waitClosed();
    await waitFor(() => ingress.stats().active === 1, "over max frame cleanup");
    assert.equal(
      openedPseudoNoiseFrameLengths
        .slice(overOpenedBefore)
        .includes(MAX_NOISE_OUTER_FRAME_BYTES + 1),
      false,
    );

    stage = "grant revision disconnect";
    database.prepare(
      "UPDATE mobile_device_grants SET grant_revision = grant_revision + 1 WHERE device_id = ?",
    ).run(device.bundle.deviceId);
    await live.waitClosed();
    await waitFor(() => ingress.stats().active === 0, "grant revision disconnect");

    stage = "revocation connect";
    const second = await PseudoNoiseClient.connect(
      19_443,
      bindingFor(runtime, device.bundle, mobileGrantSetDigest(grants), bootstrapDigest),
      device.bundle,
    );
    clientSockets.push(second);
    await second.hello();
    stage = "revoke";
    const revoked = runtime.identityService.revokeDevice({
      deviceId: device.bundle.deviceId,
      actorUserId: OWNER,
    });
    assert.equal(revoked.ok, true);
    assert.equal(revocationCallbacks, 1);
    await second.waitClosed();
    await waitFor(() => ingress.stats().active === 0, "device revocation disconnect");

    stage = "negative connect";
    const rejectedBefore = ingress.stats().rejected;
    await assert.rejects(
      PseudoNoiseClient.connect(
        19_443,
        bindingFor(
          runtime,
          device.bundle,
          mobileGrantSetDigest(grants),
          "7".repeat(64),
        ),
        device.bundle,
      ),
    );
    await assert.rejects(
      PseudoNoiseClient.connect(
        19_443,
        bindingFor(
          runtime,
          device.bundle,
          mobileGrantSetDigest(grants),
          bootstrapDigest,
          { ...ROUTE, mobileProtocolPort: 8060 },
        ),
        device.bundle,
      ),
    );
    const routeDrift: MobileRoute[] = [
      { ...ROUTE, host: "other-gw.example.test" },
      { ...ROUTE, port: 22_223 },
      { ...ROUTE, username: "sovrel-other" },
      { ...ROUTE, hostKeyFingerprint: `SHA256:${"B".repeat(43)}` },
      { ...ROUTE, mobileProtocolPort: 19_444 },
    ];
    for (const changedRoute of routeDrift) {
      await assert.rejects(
        PseudoNoiseClient.connect(
          19_443,
          bindingFor(
            runtime,
            device.bundle,
            mobileGrantSetDigest(grants),
            bootstrapDigest,
            changedRoute,
          ),
          device.bundle,
        ),
      );
    }
    await waitFor(
      () => ingress.stats().rejected >= rejectedBefore + 2 + routeDrift.length,
      "rejected preamble",
    );

    const httpSocket = net.connect({ host: "127.0.0.1", port: 19_443 });
    await new Promise<void>((resolve, reject) => {
      httpSocket.once("connect", resolve);
      httpSocket.once("error", reject);
    });
    const httpResponse: Buffer[] = [];
    httpSocket.on("data", (chunk) => httpResponse.push(chunk));
    httpSocket.write("GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
    await new Promise<void>((resolve) => httpSocket.once("close", () => resolve()));
    assert.equal(Buffer.concat(httpResponse).byteLength, 0);

    assert.throws(() =>
      createSshDirectProtocolIngress(runtime, {
        database,
        gatewayHttpPort: 8060,
        policy: sshPolicy(),
        host: "0.0.0.0" as "127.0.0.1",
      }),
    );
    assert.throws(() =>
      createSshDirectProtocolIngress(runtime, {
        database,
        gatewayHttpPort: 8060,
        policy: sshPolicy(),
        port: 8060,
      }),
    );
    assert.throws(() =>
      createSshDirectProtocolIngress(runtime, {
        database,
        gatewayHttpPort: 19_443,
        policy: sshPolicy(),
      }),
    );
  } catch (error) {
    throw new Error(
      `ssh runtime stage ${stage}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  } finally {
    for (const socket of clientSockets) {
      await socket.closeAndWait().catch(() => {});
    }
    await ingress.close();
    await runtime.close();
    database.close();
  }
});
