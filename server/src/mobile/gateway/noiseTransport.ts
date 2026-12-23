import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  MAX_APPLICATION_PAYLOAD_BYTES,
  MAX_NOISE_OUTER_FRAME_BYTES,
} from "@sovrel/p2p-transport";
import {
  resolveMobileNoiseBinary,
  validateMobileNoiseExecutable,
} from "./noiseBinary.js";

export type GatewayNoiseRoute =
  | { readonly kind: "relay"; readonly routeId: string }
  | {
      readonly kind: "ssh";
      readonly host: string;
      readonly port: number;
      readonly username: string;
      readonly hostKeyFingerprint: string;
      readonly mobileProtocolPort: number;
    };

export interface GatewayNoiseBinding {
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly gatewayKeyEpoch: number;
  readonly deviceKeyEpoch: number;
  readonly capabilitySetDigest: Uint8Array;
  readonly route: GatewayNoiseRoute;
  readonly bootstrapDigest: Uint8Array;
  readonly connectionNonce: Uint8Array;
}

export interface GatewayNoiseSession {
  seal(payload: Uint8Array): Promise<Uint8Array>;
  open(frame: Uint8Array): Promise<Uint8Array>;
  close(): Promise<void>;
}

export interface GatewayNoiseHandshake {
  readInitiatorMessage(frame: Uint8Array): Promise<Uint8Array>;
  createResponderMessage(payload?: Uint8Array): Promise<Uint8Array>;
  finish(expectedDeviceX25519PublicKey: Uint8Array): Promise<{
    readonly handshakeHash: Uint8Array;
    readonly session: GatewayNoiseSession;
  }>;
  abort(): Promise<void>;
}

export interface GatewayNoiseEngine {
  startResponder(input: {
    readonly binding: GatewayNoiseBinding;
    readonly gatewayX25519PrivateKey: Uint8Array;
    readonly signal?: AbortSignal;
  }): Promise<GatewayNoiseHandshake>;
  close?(): Promise<void> | void;
}

export class GatewayNoiseTransport {
  readonly #engine: GatewayNoiseEngine;

  constructor(engine: GatewayNoiseEngine) {
    this.#engine = engine;
  }

  startResponder(input: {
    readonly binding: GatewayNoiseBinding;
    readonly gatewayX25519PrivateKey: Uint8Array;
  }): Promise<GatewayNoiseHandshake> {
    return this.#engine.startResponder(input);
  }

  async close(): Promise<void> {
    await this.#engine.close?.();
  }
}

export function createGatewayNoiseTransport(engine: GatewayNoiseEngine): GatewayNoiseTransport {
  return new GatewayNoiseTransport(engine);
}

export interface RustNoiseResponderEngineOptions {
  readonly executablePath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly requestTimeoutMs?: number;
  readonly spawnImpl?: typeof spawn;
}

interface SidecarResponse {
  readonly id: number;
  readonly ok: boolean;
  readonly result?: Record<string, unknown>;
  readonly error?: string;
}

export class RustNoiseResponderEngine implements GatewayNoiseEngine {
  readonly #executablePath: string | null;
  readonly #timeoutMs: number;
  readonly #spawn: typeof spawn;
  #process: ChildProcessWithoutNullStreams | null = null;
  #buffer = "";
  #nextId = 0;
  readonly #pending = new Map<
    number,
    {
      readonly resolve: (result: Record<string, unknown>) => void;
      readonly reject: (error: Error) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(options: RustNoiseResponderEngineOptions = {}) {
    this.#executablePath = resolveNoiseExecutable(options.executablePath, options.env);
    const timeoutMs = options.requestTimeoutMs ?? 10_000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
      throw new RangeError("requestTimeoutMs must be a positive safe integer");
    }
    this.#timeoutMs = timeoutMs;
    this.#spawn = options.spawnImpl ?? spawn;
  }

  get executablePath(): string | null {
    return this.#executablePath;
  }

  async startResponder(input: {
    readonly binding: GatewayNoiseBinding;
    readonly gatewayX25519PrivateKey: Uint8Array;
    readonly signal?: AbortSignal;
  }): Promise<GatewayNoiseHandshake> {
    const handleId = await this.beginBoundResponder(
      serializeBinding(input.binding),
      input.gatewayX25519PrivateKey,
      input.signal,
    );
    return new RustNoiseHandshake(this, handleId);
  }

  async beginBoundResponder(
    binding: Record<string, unknown>,
    gatewayPrivateKey: Uint8Array,
    signal?: AbortSignal,
  ): Promise<string> {
    if (gatewayPrivateKey.byteLength !== 32) {
      throw new Error("gateway_noise_key_invalid");
    }
    if (signal?.aborted) {
      throw new Error("gateway_noise_transport_aborted");
    }
    const response = await this.#request({
      op: "begin",
      gatewayPrivateKey: toHex(gatewayPrivateKey),
      binding,
    });
    const handleId = requireString(response, "handleId");
    if (signal?.aborted) {
      await this.requestForHandle(handleId, { op: "close" });
      throw new Error("gateway_noise_transport_aborted");
    }
    return handleId;
  }

  async requestForHandle(
    handleId: string,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.#request({ ...payload, handleId });
  }

  async close(): Promise<void> {
    const child = this.#process;
    this.#process = null;
    this.#rejectAll(new Error("gateway_noise_transport_closed"));
    if (child && !child.killed) child.kill();
  }

  async #request(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.#ensureProcess();
    const id = ++this.#nextId;
    const child = this.#process!;
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error("gateway_noise_transport_timeout"));
      }, this.#timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ ...payload, id })}\n`, (error) => {
        if (!error) return;
        const entry = this.#pending.get(id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.#pending.delete(id);
        entry.reject(new Error("gateway_noise_transport_write_failed"));
      });
    });
  }

  #ensureProcess(): void {
    if (this.#process) return;
    if (!this.#executablePath || !existsSync(this.#executablePath)) {
      throw new Error("gateway_noise_engine_unavailable");
    }
    const child = this.#spawn(
      this.#executablePath,
      [],
      {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    ) as ChildProcessWithoutNullStreams;
    this.#process = child;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.#consume(chunk));
    child.stderr.resume();
    child.on("error", () => this.#handleExit());
    child.on("exit", () => this.#handleExit());
  }

  #consume(chunk: string): void {
    this.#buffer += chunk;
    if (this.#buffer.length > 1024 * 1024) {
      this.#buffer = "";
      this.#handleExit();
      return;
    }
    let newline = this.#buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.#buffer.slice(0, newline).trim();
      this.#buffer = this.#buffer.slice(newline + 1);
      if (line) this.#consumeLine(line);
      newline = this.#buffer.indexOf("\n");
    }
  }

  #consumeLine(line: string): void {
    let response: SidecarResponse;
    try {
      response = JSON.parse(line) as SidecarResponse;
    } catch {
      this.#handleExit();
      return;
    }
    if (
      typeof response !== "object" ||
      response === null ||
      !Number.isSafeInteger(response.id)
    ) {
      this.#handleExit();
      return;
    }
    const pending = this.#pending.get(response.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.#pending.delete(response.id);
    if (response.ok === true && response.result && typeof response.result === "object") {
      pending.resolve(response.result);
    } else {
      pending.reject(
        new Error(typeof response.error === "string" ? response.error : "gateway_noise_failed"),
      );
    }
  }

  #handleExit(): void {
    this.#process = null;
    this.#buffer = "";
    this.#rejectAll(new Error("gateway_noise_engine_exited"));
  }

  #rejectAll(error: Error): void {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
  }
}

class RustNoiseHandshake implements GatewayNoiseHandshake {
  readonly #engine: RustNoiseResponderEngine;
  readonly #handleId: string;
  #finished = false;
  #closed = false;

  constructor(engine: RustNoiseResponderEngine, handleId: string) {
    this.#engine = engine;
    this.#handleId = handleId;
  }

  async readInitiatorMessage(frame: Uint8Array): Promise<Uint8Array> {
    if (this.#finished || this.#closed) {
      throw new Error("gateway_noise_handshake_failed");
    }
    if (frame.byteLength === 0 || frame.byteLength > MAX_NOISE_OUTER_FRAME_BYTES) {
      throw new Error("gateway_noise_handshake_frame_invalid");
    }
    const result = await this.#engine.requestForHandle(this.#handleId, {
      op: "readHandshake",
      frame: toHex(frame),
    });
    return fromHex(requireString(result, "payload"));
  }

  async createResponderMessage(payload = new Uint8Array()): Promise<Uint8Array> {
    if (this.#finished || this.#closed || payload.byteLength > 65_279) {
      throw new Error("gateway_noise_handshake_failed");
    }
    const result = await this.#engine.requestForHandle(this.#handleId, {
      op: "writeHandshake",
    });
    return fromHex(requireString(result, "frame"));
  }

  async finish(expectedDeviceX25519PublicKey: Uint8Array): Promise<{
    readonly handshakeHash: Uint8Array;
    readonly session: GatewayNoiseSession;
  }> {
    if (this.#finished || this.#closed || expectedDeviceX25519PublicKey.byteLength !== 32) {
      throw new Error("gateway_noise_handshake_failed");
    }
    const result = await this.#engine.requestForHandle(this.#handleId, {
      op: "finish",
      expectedMobilePublicKey: toHex(expectedDeviceX25519PublicKey),
    });
    this.#finished = true;
    return {
      handshakeHash: fromHex(requireString(result, "handshakeHash")),
      session: new RustNoiseSession(this.#engine, this.#handleId),
    };
  }

  async abort(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#engine
      .requestForHandle(this.#handleId, { op: "close" })
      .catch(() => {});
  }
}

class RustNoiseSession implements GatewayNoiseSession {
  readonly #engine: RustNoiseResponderEngine;
  readonly #handleId: string;
  #closed = false;

  constructor(engine: RustNoiseResponderEngine, handleId: string) {
    this.#engine = engine;
    this.#handleId = handleId;
  }

  async seal(payload: Uint8Array): Promise<Uint8Array> {
    if (this.#closed || payload.byteLength > MAX_APPLICATION_PAYLOAD_BYTES) {
      throw new Error("gateway_noise_session_closed");
    }
    const result = await this.#engine.requestForHandle(this.#handleId, {
      op: "seal",
      payload: toHex(payload),
    });
    return fromHex(requireString(result, "frame"));
  }

  async open(frame: Uint8Array): Promise<Uint8Array> {
    if (
      this.#closed ||
      frame.byteLength === 0 ||
      frame.byteLength > MAX_NOISE_OUTER_FRAME_BYTES
    ) {
      this.#closed = true;
      throw new Error("gateway_noise_record_invalid");
    }
    const result = await this.#engine.requestForHandle(this.#handleId, {
      op: "open",
      frame: toHex(frame),
    });
    return fromHex(requireString(result, "payload"));
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#engine
      .requestForHandle(this.#handleId, { op: "close" })
      .catch(() => {});
  }
}

function resolveNoiseExecutable(
  explicit: string | undefined,
  env: NodeJS.ProcessEnv | undefined,
): string | null {
  if (explicit?.trim()) {
    const resolved = path.resolve(explicit.trim());
    return validateMobileNoiseExecutable(resolved) ? resolved : null;
  }
  return resolveMobileNoiseBinary({ env }).path;
}

function serializeBinding(binding: GatewayNoiseBinding): Record<string, unknown> {
  if (
    binding.capabilitySetDigest.byteLength !== 32 ||
    binding.bootstrapDigest.byteLength !== 32 ||
    binding.connectionNonce.byteLength !== 32
  ) {
    throw new Error("gateway_noise_binding_invalid");
  }
  return {
    gatewayId: binding.gatewayId,
    deviceId: binding.deviceId,
    gatewayKeyEpoch: binding.gatewayKeyEpoch,
    deviceKeyEpoch: binding.deviceKeyEpoch,
    capabilitySetDigest: toHex(binding.capabilitySetDigest),
    route: binding.route,
    bootstrapDigest: toHex(binding.bootstrapDigest),
    connectionNonce: toHex(binding.connectionNonce),
  };
}

function requireString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string") throw new Error("gateway_noise_response_invalid");
  return value;
}

function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

function fromHex(value: string): Uint8Array {
  if (value.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(value)) {
    throw new Error("gateway_noise_response_invalid");
  }
  return Uint8Array.from(Buffer.from(value, "hex"));
}
