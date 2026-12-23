import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { MAX_NOISE_OUTER_FRAME_BYTES } from "@sovrel/p2p-transport";

import { encodeMobileNoisePreamble } from "../../mobile/src/transport/mobileNoisePreamble.js";
import type { DevicePublicBundle } from "../src/deviceTranscript.js";
import type {
  GatewayNoiseEngine,
  GatewayNoiseHandshake,
  GatewayNoiseSession,
} from "../src/mobile/gateway/noiseTransport.js";
import type { MobileRoute } from "../src/mobile/identity/types.js";
import {
  createSshDirectPolicy,
  sshDirectRestrictionEvidenceDigest,
  SSH_DIRECT_REQUIRED_RESTRICTION_CHECKS,
  type SshDirectPolicy,
} from "../src/mobile/ssh/index.js";

export function outerFrame(payload: Uint8Array): Uint8Array {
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

class PseudoNoiseSession implements GatewayNoiseSession {
  async seal(payload: Uint8Array): Promise<Uint8Array> {
    return outerFrame(xor(payload));
  }

  async open(frame: Uint8Array): Promise<Uint8Array> {
    return xor(splitOuterFrame(frame));
  }

  async close(): Promise<void> {}
}

class PseudoNoiseHandshake implements GatewayNoiseHandshake {
  async readInitiatorMessage(frame: Uint8Array): Promise<Uint8Array> {
    if (Buffer.from(splitOuterFrame(frame)).toString("utf8") !== "M1") {
      throw new Error("handshake_m1_invalid");
    }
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

export const pseudoNoiseEngine: GatewayNoiseEngine = {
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
          this.#fail(new Error("frame_too_large"));
          return;
        }
        if (this.#buffer.byteLength < total) break;
        const frame = Uint8Array.from(this.#buffer.subarray(0, total));
        this.#buffer = this.#buffer.subarray(total);
        this.#deliver(frame);
      }
    });
    socket.once("close", () => {
      this.#closed = true;
      this.#fail(new Error("socket_closed"));
    });
    socket.once("error", (error) => {
      this.#closed = true;
      this.#fail(error);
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

  #deliver(frame: Uint8Array): void {
    const waiter = this.#waiters.shift();
    if (waiter) waiter.resolve(frame);
    else this.#frames.push(frame);
  }

  #fail(error: Error): void {
    for (const waiter of this.#waiters.splice(0)) waiter.reject(error);
  }
}

export class PseudoNoiseClient {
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
    if (Buffer.from(splitOuterFrame(m2)).toString("utf8") !== "M2") {
      throw new Error("handshake_m2_invalid");
    }
    return new PseudoNoiseClient(socket, reader);
  }

  send(message: Record<string, unknown>): void {
    this.#socket.write(outerFrame(xor(lengthPrefixedJson(message))));
  }

  sendPlaintext(payload: Uint8Array): void {
    this.#socket.write(outerFrame(xor(payload)));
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
    this.send({
      v: 1,
      type: "request",
      requestId,
      method,
      params,
      ...(operationId ? { operationId } : {}),
    });
    const response = await this.receive();
    if (response.type !== "response" || response.replyTo !== requestId) {
      throw new Error("protocol_response_invalid");
    }
    return response;
  }

  async hello(): Promise<void> {
    const clientRequestId = crypto.randomUUID();
    this.send({
      v: 1,
      type: "hello",
      clientRequestId,
      protocolVersions: [1],
      client: { platform: "android", appVersion: "test" },
    });
    const welcome = await this.receive();
    if (welcome.type !== "welcome" || welcome.replyTo !== clientRequestId) {
      throw new Error("protocol_welcome_invalid");
    }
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

export function makeSshPolicy(
  route: MobileRoute,
  gatewayHttpPort: number,
  now: number,
): SshDirectPolicy {
  if (route.kind !== "ssh") throw new Error("SSH route required");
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
    verifiedAt: now,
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
    { gatewayHttpPort, now },
  );
}

export function deviceFixture(now: number) {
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
    createdAt: now - 500,
  };
  return { bundle, privateKey: signing.privateKey };
}

export function sshPublicKeyFixture(): { readonly publicKey: string; readonly fingerprint: string } {
  const { publicKey } = crypto.generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" }) as Buffer;
  const raw = spki.subarray(spki.length - 32);
  const sshString = (value: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(value.length, 0);
    return Buffer.concat([length, value]);
  };
  const blob = Buffer.concat([
    sshString(Buffer.from("ssh-ed25519", "ascii")),
    sshString(raw),
  ]);
  return {
    publicKey: `ssh-ed25519 ${blob.toString("base64")}`,
    fingerprint: `SHA256:${crypto.createHash("sha256").update(blob).digest("base64").replace(/=+$/u, "")}`,
  };
}

export function openSshKeyFingerprints(filePath: string): string[] {
  if (!fs.existsSync(filePath)) return [];
  if (fs.readFileSync(filePath, "utf8").trim() === "") return [];
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  const candidates = [
    path.join(systemRoot, "System32", "OpenSSH", "ssh-keygen.exe"),
    "ssh-keygen",
  ];
  const executable = candidates.find((candidate) =>
    candidate === "ssh-keygen" ? true : fs.existsSync(candidate),
  )!;
  const result = spawnSync(executable, ["-lf", filePath], { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`ssh-keygen fingerprint inspection failed: ${result.stderr}`);
  }
  return result.stdout
    .split(/\r?\n/u)
    .map((line) =>
      line
        .split(/\s+/u)
        .find((token) => /^SHA256:[A-Za-z0-9+/]{43}$/u.test(token)),
    )
    .filter((value): value is string => value !== undefined);
}
