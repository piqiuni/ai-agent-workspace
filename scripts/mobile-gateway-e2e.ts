import assert from "node:assert/strict";
import {
  execFileSync,
  spawn,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import WebSocket, { type RawData } from "ws";

import {
  GatewayControlJoinAuthorizer,
} from "../relay/src/gatewayControlAuthorizer.js";
import {
  decodeAcceptedFrame,
  encodeJoinFrame,
  type RelayAcceptedFrame,
} from "../relay/src/protocol.js";
import { RelayServer } from "../relay/src/server.js";
import {
  deviceKeyFingerprint,
  type DevicePublicBundle,
} from "../server/src/deviceTranscript.js";
import { createMobileGatewayRuntime, type MobileGatewayRuntime } from "../server/src/mobile/gateway/runtime.js";
import { RustNoiseResponderEngine } from "../server/src/mobile/gateway/noiseTransport.js";
import { createWebSocketGatewayRelaySocketFactory } from "../server/src/mobile/gateway/relaySocketFactory.js";
import { mobileGrantSetDigest } from "../server/src/mobile/identity/capabilities.js";
import { mobilePairingBootstrapDigest } from "../server/src/mobile/identity/pairingProbe.js";
import { buildMobilePairingTranscript } from "../server/src/mobile/identity/transcript.js";
import type { MobileGrant } from "../server/src/mobile/identity/types.js";
import { hashMobilePairingCode } from "../server/src/mobile/identity/validation.js";
import { FakeMobileSessionReadModel } from "../server/src/mobile/protocol/fixtures/fakeSessionDomain.js";
import {
  createMobileRelayControlRouter,
} from "../server/src/mobile/relay/controlAuth.js";
import {
  deriveRelayEpochCredential,
  deriveRelaySeed,
} from "../server/src/mobile/relay/derivation.js";
import { refreshSigningPayload } from "../server/src/mobile/relay/credentialService.js";
import { encodeMobileNoisePreamble } from "../mobile/src/transport/mobileNoisePreamble.js";

const OWNER = "64b000000000000000000001";
const REQUEST_ID = "mpr:v1:77777777-7777-4777-8777-777777777777";
const ROUTE_ID = "route_gateway_e2e_012345";
const MASTER = Buffer.alloc(32, 0x21);
const CONTROL_SECRET = Buffer.alloc(32, 0x45);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sidecarPath = path.resolve(
  process.env.SOVREL_MOBILE_E2EE_BIN
    ?? path.join(
      repoRoot,
      "artifacts",
      "mobile-noise",
      `${process.platform}-${process.arch}`,
      process.platform === "win32" ? "noise_gateway.exe" : "noise_gateway",
    ),
);

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

function fromHex(value: string): Uint8Array {
  assert.match(value, /^(?:[0-9a-f]{2})*$/u);
  return Uint8Array.from(Buffer.from(value, "hex"));
}

function lengthPrefixed(value: unknown): Uint8Array {
  const payload = new TextEncoder().encode(JSON.stringify(value));
  const output = new Uint8Array(payload.byteLength + 4);
  output[0] = (payload.byteLength >>> 24) & 0xff;
  output[1] = (payload.byteLength >>> 16) & 0xff;
  output[2] = (payload.byteLength >>> 8) & 0xff;
  output[3] = payload.byteLength & 0xff;
  output.set(payload, 4);
  return output;
}

function parseLengthPrefixed(frame: Uint8Array): Record<string, unknown> {
  const bytes = Buffer.from(frame);
  assert.ok(bytes.byteLength >= 4);
  const length = bytes.readUInt32BE(0);
  assert.equal(length, bytes.byteLength - 4);
  return JSON.parse(bytes.subarray(4).toString("utf8")) as Record<string, unknown>;
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
}

class NoiseSidecarClient {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #pending = new Map<
    number,
    { op: string; resolve(value: Record<string, unknown>): void; reject(error: Error): void }
  >();
  #buffer = "";
  #nextId = 0;

  constructor(path: string) {
    this.#child = spawn(path, [], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.#child.stdout.setEncoding("utf8");
    this.#child.stdout.on("data", (chunk: string) => this.#consume(chunk));
    this.#child.stderr.resume();
    this.#child.on("error", () => this.#fail(new Error("noise_sidecar_error")));
    this.#child.on("exit", () => this.#fail(new Error("noise_sidecar_exited")));
  }

  call(op: string, input: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { op, resolve, reject });
      this.#child.stdin.write(`${JSON.stringify({ ...input, op, id })}\n`);
    });
  }

  close(): void {
    if (!this.#child.killed) this.#child.kill();
    this.#fail(new Error("noise_sidecar_closed"));
  }

  #consume(chunk: string): void {
    this.#buffer += chunk;
    let newline = this.#buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.#buffer.slice(0, newline).trim();
      this.#buffer = this.#buffer.slice(newline + 1);
      if (line) this.#consumeLine(line);
      newline = this.#buffer.indexOf("\n");
    }
  }

  #consumeLine(line: string): void {
    const response = JSON.parse(line) as {
      id: number;
      ok: boolean;
      result?: Record<string, unknown>;
      error?: string;
    };
    const pending = this.#pending.get(response.id);
    if (!pending) return;
    this.#pending.delete(response.id);
    if (response.ok && response.result) pending.resolve(response.result);
    else pending.reject(new Error(`${response.error ?? "noise_sidecar_failed"} (${pending.op})`));
  }

  #fail(error: Error): void {
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
  }
}

class MobileRelayPeer {
  readonly #ws: WebSocket;
  readonly #frames: Uint8Array[] = [];
  readonly #waiters: Array<{
    resolve(frame: Uint8Array): void;
    reject(error: Error): void;
  }> = [];
  readonly #closedWaiters: Array<(code: number) => void> = [];
  accepted: RelayAcceptedFrame | null = null;
  #closedCode: number | null = null;

  constructor(
    url: string,
    role: "mobile",
    routeId: string,
    credential: Uint8Array,
    ca?: Buffer,
  ) {
    this.#ws = new WebSocket(url, {
      followRedirects: false,
      perMessageDeflate: false,
      ...(ca ? { ca } : {}),
    });
    this.#ws.on("message", (data: RawData, isBinary: boolean) => {
      if (!isBinary) return;
      const frame = Buffer.from(data as Buffer);
      if (!this.accepted) {
        this.accepted = decodeAcceptedFrame(frame);
        return;
      }
      const waiter = this.#waiters.shift();
      if (waiter) waiter.resolve(Uint8Array.from(frame));
      else this.#frames.push(Uint8Array.from(frame));
    });
    this.#ws.on("close", (code) => {
      this.#closedCode = code;
      const error = new Error(`relay_closed_${code}`);
      for (const waiter of this.#waiters.splice(0)) waiter.reject(error);
      for (const waiter of this.#closedWaiters.splice(0)) waiter(code);
    });
    this.#ws.on("error", () => {});
    this.#ws.once("open", () => {
      this.#ws.send(encodeJoinFrame(role, routeId, credential), { binary: true });
    });
  }

  async ready(): Promise<RelayAcceptedFrame> {
    await waitFor(() => this.accepted !== null || this.#closedCode !== null, "Relay join");
    if (this.#closedCode !== null) throw new Error(`relay_join_rejected_${this.#closedCode}`);
    return this.accepted!;
  }

  async send(frame: Uint8Array): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.#ws.send(frame, { binary: true }, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  nextFrame(timeoutMs = 8_000): Promise<Uint8Array> {
    const queued = this.#frames.shift();
    if (queued) return Promise.resolve(queued);
    if (this.#closedCode !== null) {
      return Promise.reject(new Error(`relay_closed_${this.#closedCode}`));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.#waiters.findIndex((entry) => entry.resolve === resolve);
        if (index >= 0) this.#waiters.splice(index, 1);
        reject(new Error("relay_frame_timeout"));
      }, timeoutMs);
      this.#waiters.push({
        resolve: (frame) => {
          clearTimeout(timer);
          resolve(frame);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
    });
  }

  waitClosed(timeoutMs = 8_000): Promise<number> {
    if (this.#closedCode !== null) return Promise.resolve(this.#closedCode);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("relay_close_timeout")), timeoutMs);
      this.#closedWaiters.push((code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
  }

  close(): void {
    if (this.#ws.readyState === WebSocket.OPEN) this.#ws.close(1000, "e2e_done");
    else this.#ws.terminate();
  }
}

class MobileSecureSession {
  readonly #peer: MobileRelayPeer;
  readonly #noise: NoiseSidecarClient;
  readonly #handleId: string;

  constructor(peer: MobileRelayPeer, noise: NoiseSidecarClient, handleId: string) {
    this.#peer = peer;
    this.#noise = noise;
    this.#handleId = handleId;
  }

  async sendJson(message: unknown): Promise<void> {
    const sealed = await this.#noise.call("seal", {
      handleId: this.#handleId,
      payload: hex(lengthPrefixed(message)),
    });
    await this.#peer.send(fromHex(sealed.frame as string));
  }

  async receiveJson(): Promise<Record<string, unknown>> {
    const sealed = await this.#peer.nextFrame();
    const opened = await this.#noise.call("open", {
      handleId: this.#handleId,
      frame: hex(sealed),
    });
    return parseLengthPrefixed(fromHex(opened.payload as string));
  }

  async hello(): Promise<void> {
    const clientRequestId = crypto.randomUUID();
    await this.sendJson({
      v: 1,
      type: "hello",
      clientRequestId,
      protocolVersions: [1],
      client: { platform: "android", appVersion: "0.1.73-e2e" },
    });
    const welcome = await this.receiveJson();
    assert.equal(welcome.type, "welcome");
    assert.equal(welcome.replyTo, clientRequestId);
    const cacheExtension = (
      welcome.extensions as { "sovrel.cache"?: { v?: unknown; userScope?: unknown } } | undefined
    )?.["sovrel.cache"];
    assert.equal(cacheExtension?.v, 1);
    assert.match(String(cacheExtension?.userScope), /^usr:v1:[0-9a-f]{64}$/u);
  }

  async request(
    method: string,
    params: Record<string, unknown>,
    operationId?: string,
  ): Promise<Record<string, unknown>> {
    const requestId = crypto.randomUUID();
    await this.sendJson({
      v: 1,
      type: "request",
      requestId,
      method,
      params,
      ...(operationId ? { operationId } : {}),
    });
    const response = await this.receiveJson();
    assert.equal(response.type, "response");
    assert.equal(response.replyTo, requestId);
    assert.equal(response.ok, true, JSON.stringify(response));
    return response.result as Record<string, unknown>;
  }
}

function deviceFixture() {
  const signing = crypto.generateKeyPairSync("ed25519");
  const encryption = crypto.generateKeyPairSync("x25519");
  const privateJwk = encryption.privateKey.export({ format: "jwk" }) as { d: string };
  const bundle: DevicePublicBundle = {
    version: "device-public-bundle-v1",
    deviceId: "dev:v1:44444444-4444-4444-8444-444444444444",
    ed25519PublicKey: (signing.publicKey.export({ format: "jwk" }) as { x: string }).x,
    x25519PublicKey: (encryption.publicKey.export({ format: "jwk" }) as { x: string }).x,
    signingAlgorithm: "Ed25519",
    encryptionAlgorithm: "X25519",
    keyEpoch: 3,
    createdAt: Date.now() - 500,
  };
  return {
    bundle,
    signingPrivateKey: signing.privateKey,
    x25519PrivateKeyHex: hex(Buffer.from(privateJwk.d, "base64url")),
  };
}

async function openMobileNoiseSession(input: {
  readonly url: string;
  readonly routeId: string;
  readonly credential: Uint8Array;
  readonly runtime: MobileGatewayRuntime;
  readonly device: DevicePublicBundle;
  readonly deviceX25519PrivateKeyHex: string;
  readonly capabilitySetDigest: string;
  readonly bootstrapDigest: string;
  readonly ca: Buffer;
}): Promise<{ peer: MobileRelayPeer; noise: NoiseSidecarClient; session: MobileSecureSession }> {
  const peer = new MobileRelayPeer(
    input.url,
    "mobile",
    input.routeId,
    input.credential,
    input.ca,
  );
  await peer.ready();
  const noise = new NoiseSidecarClient(sidecarPath);
  const binding = {
    protocol: "Noise_IK_25519_ChaChaPoly_BLAKE2s" as const,
    protocolVersion: 1 as const,
    gatewayId: input.runtime.gateway.gatewayId,
    deviceId: input.device.deviceId,
    gatewayKeyEpoch: input.runtime.gateway.keyEpoch,
    deviceKeyEpoch: input.device.keyEpoch,
    capabilitySetDigest: fromHex(input.capabilitySetDigest),
    route: { kind: "relay" as const, routeId: input.routeId },
    bootstrapDigest: fromHex(input.bootstrapDigest),
    connectionNonce: crypto.randomBytes(32),
  };
  await peer.send(encodeMobileNoisePreamble(binding, input.device));
  const begin = await noise.call("beginInitiator", {
    binding: {
      gatewayId: binding.gatewayId,
      deviceId: binding.deviceId,
      gatewayKeyEpoch: binding.gatewayKeyEpoch,
      deviceKeyEpoch: binding.deviceKeyEpoch,
      capabilitySetDigest: hex(binding.capabilitySetDigest),
      route: binding.route,
      bootstrapDigest: hex(binding.bootstrapDigest),
      connectionNonce: hex(binding.connectionNonce),
    },
    mobilePrivateKey: input.deviceX25519PrivateKeyHex,
    gatewayPublicKey: hex(Buffer.from(input.runtime.gateway.publicBundle.x25519PublicKey, "base64url")),
  });
  const handleId = begin.handleId as string;
  const m1 = await noise.call("writeHandshake", { handleId });
  await peer.send(fromHex(m1.frame as string));
  const m2 = await peer.nextFrame();
  const payload = await noise.call("readHandshake", { handleId, frame: hex(m2) });
  assert.equal(payload.payload, "");
  await noise.call("finishInitiator", { handleId });
  const session = new MobileSecureSession(peer, noise, handleId);
  await session.hello();
  return { peer, noise, session };
}

async function main(): Promise<void> {
  const tlsDir = mkdtempSync(path.join(tmpdir(), "sovrel-mobile-gateway-e2e-"));
  const certFile = path.join(tlsDir, "cert.pem");
  const keyFile = path.join(tlsDir, "key.pem");
  const configFile = path.join(tlsDir, "openssl.cnf");
  writeFileSync(
    configFile,
    [
      "[req]",
      "distinguished_name = dn",
      "x509_extensions = v3",
      "prompt = no",
      "[dn]",
      "CN = 127.0.0.1",
      "[v3]",
      "subjectAltName = IP:127.0.0.1",
      "basicConstraints = critical,CA:TRUE",
    ].join("\n"),
    "utf8",
  );
  execFileSync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-config",
    configFile,
    "-keyout",
    keyFile,
    "-out",
    certFile,
    "-days",
    "1",
  ], { stdio: "ignore" });
  const cert = readFileSync(certFile);
  const key = readFileSync(keyFile);
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  const now = Date.now();
  let runtime!: MobileGatewayRuntime;
  let gatewayAuthCalls = 0;
  const controlApp = express();
  controlApp.use(express.json({ limit: "8kb" }));
  controlApp.use(
    "/internal/mobile-relay",
    createMobileRelayControlRouter({
      secret: CONTROL_SECRET,
      authorize: (request) => runtime.authorizeRelayJoinDigest(request),
    }),
  );
  const controlServer = controlApp.listen(0, "127.0.0.1");
  await once(controlServer, "listening");
  const controlAddress = controlServer.address();
  assert.ok(controlAddress && typeof controlAddress !== "string");
  const controlUrl =
    `http://127.0.0.1:${controlAddress.port}/internal/mobile-relay/authorize`;
  const controlAuthorizer = new GatewayControlJoinAuthorizer({
    url: controlUrl,
    sharedSecret: CONTROL_SECRET,
    allowInsecureLoopback: true,
    timeoutMs: 2000,
  });
  const relayOptions = (port: number) => ({
    host: "127.0.0.1",
    port,
    tls: { cert, key },
    authorizer: async (request: {
      readonly connectionId: string;
      readonly role: "gateway" | "mobile";
      readonly routeId: string;
      readonly credential: Buffer;
      readonly remoteAddress: string | null;
    }) => {
      if (request.role === "gateway") gatewayAuthCalls += 1;
      return controlAuthorizer.authorize(request);
    },
    limits: { handshakeTimeoutMs: 3000, heartbeatIntervalMs: 1000 },
  });
  let relay = new RelayServer(relayOptions(0));
  const relayInfo = await relay.start();
  const wsOrigin = relayInfo.url.replace(/\/relay\/v1$/u, "");
  const makeRuntime = () =>
    createMobileGatewayRuntime({
      database,
      masterSecret: MASTER,
      gatewayVersion: "0.1.73-e2e",
      enabled: true,
      sessionReadModel: new FakeMobileSessionReadModel({
        userId: OWNER,
        sessions: [{
          id: "session-e2e",
          title: "Synthetic E2E session",
          provider: "codex",
          status: "idle",
          workspaceLabel: "E2E workspace",
          updatedAt: now,
        }],
        transcripts: {
          "session-e2e": [{ messages: [] }],
        },
      }),
      resourceAuthorizer: {
        isOwnedByUser: (userId, resource) =>
          userId === OWNER &&
          resource.kind === "conversation" &&
          resource.id === "session-e2e",
      },
      now: () => now,
      noiseEngine: new RustNoiseResponderEngine({
        executablePath: sidecarPath,
        requestTimeoutMs: 5000,
      }),
      relaySocketFactory: createWebSocketGatewayRelaySocketFactory({
        timeoutMs: 3000,
        ca: cert,
      }),
      relayRetryPolicy: { initialDelayMs: 30, maxDelayMs: 250 },
    });
  const peers: MobileRelayPeer[] = [];
  const sidecars: NoiseSidecarClient[] = [];
  try {
    runtime = makeRuntime();
    await runtime.validateNoiseStartup();
    const device = deviceFixture();
    const grants: MobileGrant[] = [{
      capability: "sessions.read",
      resource: { kind: "gateway", id: runtime.gateway.gatewayId },
      constraints: {},
    }, {
      capability: "transcripts.read",
      resource: { kind: "conversation", id: "session-e2e" },
      constraints: {},
    }];
    const pairingCode = Buffer.alloc(32, 0x42).toString("base64url");
    const created = runtime.identityService.createPairingIntent({
      userId: OWNER,
      gatewayDisplayName: "E2E Gateway",
      gatewayPublicBundle: runtime.gateway.publicBundle,
      routes: [{ kind: "relay", origin: wsOrigin, routeId: ROUTE_ID }],
      requestedGrants: grants,
      pairingCode,
      ttlMs: 5 * 60_000,
    });
    assert.equal(created.ok, true);
    if (!created.ok) throw new Error("pairing intent creation failed");
    const bootstrap = created.value.bootstrap;
    const bootstrapDigest = mobilePairingBootstrapDigest(bootstrap);
    await waitFor(
      () => gatewayAuthCalls >= 1 && relay.stats().authenticatedPeers === 1,
      "Gateway Relay join",
    );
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
      issuedAt: now,
    });
    const redeemed = runtime.identityService.redeemPairingRequest({
      requestId: REQUEST_ID,
      bootstrap,
      devicePublicBundle: device.bundle,
      platform: "android",
      displayLabel: "E2E Phone",
      requestedGrants: grants,
      nonce,
      issuedAt: now,
      signature: crypto.sign(null, transcript, device.signingPrivateKey).toString("base64url"),
    });
    assert.equal(redeemed.ok, true);

    const seed = deriveRelaySeed(pairingCode, runtime.gateway.gatewayId, ROUTE_ID);
    const pending = await openMobileNoiseSession({
      url: relayInfo.url,
      routeId: ROUTE_ID,
      credential: seed,
      runtime,
      device: device.bundle,
      deviceX25519PrivateKeyHex: device.x25519PrivateKeyHex,
      capabilitySetDigest: mobileGrantSetDigest([]),
      bootstrapDigest,
      ca: cert,
    });
    peers.push(pending.peer);
    sidecars.push(pending.noise);
    const pendingStatus = await pending.session.request("pairing.status", {
      requestId: REQUEST_ID,
      deviceId: device.bundle.deviceId,
      gatewayId: runtime.gateway.gatewayId,
      bootstrap,
    });
    assert.equal(pendingStatus.status, "pending");
    pending.peer.close();
    await waitFor(() => relay.stats().mobilePeers === 0, "pending mobile detach");

    const approved = runtime.identityService.approvePairingRequest({
      requestId: REQUEST_ID,
      actorUserId: OWNER,
      approvedGrants: grants,
    });
    assert.equal(approved.ok, true);
    const epoch1 = deriveRelayEpochCredential(seed, runtime.gateway.gatewayId, ROUTE_ID, 1, "mobile");
    const approvedSession = await openMobileNoiseSession({
      url: relayInfo.url,
      routeId: ROUTE_ID,
      credential: epoch1,
      runtime,
      device: device.bundle,
      deviceX25519PrivateKeyHex: device.x25519PrivateKeyHex,
      capabilitySetDigest: mobileGrantSetDigest(grants),
      bootstrapDigest,
      ca: cert,
    });
    peers.push(approvedSession.peer);
    sidecars.push(approvedSession.noise);
    const capabilities = await approvedSession.session.request("capability.list", { pageSize: 32 });
    const methodNames = (capabilities.capabilities as Array<{ methods: Array<{ name: string }> }>)
      .flatMap((capability) => capability.methods.map((method) => method.name));
    assert.ok(methodNames.includes("relay.credential.refresh"));
    assert.ok(methodNames.includes("relay.credential.get"));
    assert.ok(methodNames.includes("sessions.list"));
    assert.ok(methodNames.includes("sessions.follow"));
    const sessions = await approvedSession.session.request("sessions.list", { limit: 10 });
    assert.equal((sessions.sessions as Array<{ id: string }>)[0]?.id, "session-e2e");
    const follow = await approvedSession.session.request("sessions.follow", {
      topic: "session.transcript",
      target: { kind: "session", id: "session-e2e" },
    });
    assert.equal(follow.mode, "snapshot_first");
    const snapshotEvent = await approvedSession.session.receiveJson();
    assert.equal(snapshotEvent.type, "stream");
    assert.equal(snapshotEvent.subscriptionId, follow.subscriptionId);
    const snapshot = snapshotEvent.event as {
      kind: string;
      final: boolean;
      cursor: { streamId: string; epoch: string; seq: number };
    };
    assert.equal(snapshot.kind, "snapshot");
    assert.equal(snapshot.final, true);
    assert.equal(snapshot.cursor.streamId, "session.transcript:session-e2e");
    await approvedSession.session.sendJson({
      v: 1,
      type: "stream.ack",
      subscriptionId: follow.subscriptionId,
      cursor: snapshot.cursor,
    });

    const refreshOperationId = crypto.randomUUID();
    const refreshReceipt = await approvedSession.session.request(
      "relay.credential.refresh",
      { routeId: ROUTE_ID, knownEpoch: 1 },
      refreshOperationId,
    );
    assert.equal(refreshReceipt.state, "completed");
    const fetched = await approvedSession.session.request("relay.credential.get", {
      routeId: ROUTE_ID,
      operationId: refreshOperationId,
    });
    const descriptor = fetched.descriptor as Parameters<typeof refreshSigningPayload>[0];
    assert.equal(descriptor.epoch, 2);
    const gatewayPublicKey = crypto.createPublicKey({
      key: {
        kty: "OKP",
        crv: "Ed25519",
        x: runtime.gateway.publicBundle.ed25519PublicKey,
      },
      format: "jwk",
    });
    assert.equal(
      crypto.verify(
        null,
        refreshSigningPayload(descriptor),
        gatewayPublicKey,
        Buffer.from(fetched.signature as string, "base64url"),
      ),
      true,
    );
    const epoch2 = deriveRelayEpochCredential(seed, runtime.gateway.gatewayId, ROUTE_ID, 2, "mobile");
    approvedSession.peer.close();
    await waitFor(() => relay.stats().mobilePeers === 0, "approved mobile detach");

    await relay.close();
    relay = new RelayServer(relayOptions(relayInfo.port));
    await relay.start();
    await waitFor(
      () => gatewayAuthCalls >= 2 && relay.stats().authenticatedPeers === 1,
      "Gateway reconnect after Relay restart",
    );
    const relayRecovered = await openMobileNoiseSession({
      url: relayInfo.url,
      routeId: ROUTE_ID,
      credential: epoch2,
      runtime,
      device: device.bundle,
      deviceX25519PrivateKeyHex: device.x25519PrivateKeyHex,
      capabilitySetDigest: mobileGrantSetDigest(grants),
      bootstrapDigest,
      ca: cert,
    });
    peers.push(relayRecovered.peer);
    sidecars.push(relayRecovered.noise);
    assert.ok(Array.isArray((await relayRecovered.session.request("capability.list", { pageSize: 32 })).capabilities));
    relayRecovered.peer.close();
    await waitFor(() => relay.stats().mobilePeers === 0, "relay-recovered mobile detach");

    const gatewayId = runtime.gateway.gatewayId;
    const publicBundle = runtime.gateway.publicBundle;
    await runtime.close();
    runtime = makeRuntime();
    await runtime.validateNoiseStartup();
    await waitFor(
      () => gatewayAuthCalls >= 3 && relay.stats().authenticatedPeers === 1,
      "Gateway route restoration after restart",
    );
    assert.equal(runtime.gateway.gatewayId, gatewayId);
    assert.deepEqual(runtime.gateway.publicBundle, publicBundle);
    const recovered = await openMobileNoiseSession({
      url: relayInfo.url,
      routeId: ROUTE_ID,
      credential: epoch2,
      runtime,
      device: device.bundle,
      deviceX25519PrivateKeyHex: device.x25519PrivateKeyHex,
      capabilitySetDigest: mobileGrantSetDigest(grants),
      bootstrapDigest,
      ca: cert,
    });
    peers.push(recovered.peer);
    sidecars.push(recovered.noise);
    const recoveredCapabilities = await recovered.session.request("capability.list", {
      pageSize: 32,
    });
    assert.ok(Array.isArray(recoveredCapabilities.capabilities));

    const revoked = runtime.identityService.revokeDevice({
      deviceId: device.bundle.deviceId,
      actorUserId: OWNER,
    });
    assert.equal(revoked.ok, true);
    assert.ok([1000, 4005, 4004, 1006].includes(await recovered.peer.waitClosed()));
    await waitFor(() => gatewayAuthCalls >= 4, "Gateway reconnect after revocation");
    const rejected = new MobileRelayPeer(relayInfo.url, "mobile", ROUTE_ID, epoch2, cert);
    await assert.rejects(rejected.ready(), /relay_join_rejected_4001/u);
    console.log(JSON.stringify({
      ok: true,
      transport: "relay+noise-sidecar+gateway-control",
      routeId: ROUTE_ID,
      credentialEpoch: descriptor.epoch,
      gatewayRestarts: 1,
      revocationRejected: true,
      sessionReadModelRegistered: true,
      sessionStreamAck: true,
      securityBoundary: "sidecar prototype, not V4/V5 acceptance",
    }));
  } finally {
    for (const peer of peers) peer.close();
    for (const sidecar of sidecars) sidecar.close();
    if (runtime) await runtime.close().catch(() => {});
    await relay.close().catch(() => {});
    await new Promise<void>((resolve) => controlServer.close(() => resolve()));
    database.close();
    rmSync(tlsDir, { recursive: true, force: true });
  }
}

await main();
