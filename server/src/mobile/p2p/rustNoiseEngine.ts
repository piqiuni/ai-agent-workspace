import {
  MAX_APPLICATION_PAYLOAD_BYTES,
  MAX_HANDSHAKE_FRAME_BYTES,
  MAX_NOISE_OUTER_FRAME_BYTES,
} from "@sovrel/p2p-transport";

import { RustNoiseResponderEngine } from "../gateway/noiseTransport.js";
import type {
  GatewayP2pNoiseBinding,
  GatewayP2pNoiseEngine,
  GatewayP2pNoiseHandshake,
  GatewayP2pNoiseSession,
} from "./types.js";

export class RustP2pNoiseResponderEngine implements GatewayP2pNoiseEngine {
  readonly #delegate: RustNoiseResponderEngine;

  constructor(delegate: RustNoiseResponderEngine) {
    if (!(delegate instanceof RustNoiseResponderEngine)) {
      throw new Error("gateway_p2p_noise_engine_unavailable");
    }
    this.#delegate = delegate;
  }

  async startResponder(input: {
    readonly binding: GatewayP2pNoiseBinding;
    readonly gatewayX25519PrivateKey: Uint8Array;
  }): Promise<GatewayP2pNoiseHandshake> {
    const handleId = await this.#delegate.beginBoundResponder(
      serializeGatewayP2pNoiseBinding(input.binding),
      Uint8Array.from(input.gatewayX25519PrivateKey),
    );
    return new RustP2pNoiseHandshake(
      this.#delegate,
      handleId,
      input.binding.p2pBindingDigest,
    );
  }
}

export function createRustP2pNoiseResponderEngine(
  delegate: RustNoiseResponderEngine,
): GatewayP2pNoiseEngine {
  return new RustP2pNoiseResponderEngine(delegate);
}

class RustP2pNoiseHandshake implements GatewayP2pNoiseHandshake {
  readonly #delegate: RustNoiseResponderEngine;
  readonly #handleId: string;
  readonly #p2pBindingDigest: string;
  #finished = false;
  #closed = false;

  constructor(
    delegate: RustNoiseResponderEngine,
    handleId: string,
    p2pBindingDigest: string,
  ) {
    this.#delegate = delegate;
    this.#handleId = handleId;
    this.#p2pBindingDigest = p2pBindingDigest;
  }

  async readInitiatorMessage(frame: Uint8Array): Promise<Uint8Array> {
    if (
      this.#finished ||
      this.#closed ||
      frame.byteLength === 0 ||
      frame.byteLength > MAX_HANDSHAKE_FRAME_BYTES
    ) {
      throw new Error("gateway_p2p_noise_handshake_invalid");
    }
    const result = await this.#delegate.requestForHandle(this.#handleId, {
      op: "readHandshake",
      frame: toHex(frame),
    });
    return fromHex(requireString(result, "payload"));
  }

  async createResponderMessage(payload = new Uint8Array()): Promise<Uint8Array> {
    if (this.#finished || this.#closed || payload.byteLength !== 0) {
      throw new Error("gateway_p2p_noise_handshake_invalid");
    }
    const result = await this.#delegate.requestForHandle(this.#handleId, {
      op: "writeHandshake",
    });
    return fromHex(requireString(result, "frame"));
  }

  async finish(expectedDeviceX25519PublicKey: Uint8Array): Promise<{
    readonly handshakeHash: Uint8Array;
    readonly session: GatewayP2pNoiseSession;
    readonly p2pBindingDigest: string;
  }> {
    if (
      this.#finished ||
      this.#closed ||
      expectedDeviceX25519PublicKey.byteLength !== 32
    ) {
      throw new Error("gateway_p2p_noise_handshake_invalid");
    }
    const result = await this.#delegate.requestForHandle(this.#handleId, {
      op: "finish",
      expectedMobilePublicKey: toHex(expectedDeviceX25519PublicKey),
    });
    const handshakeHash = fromHex(requireString(result, "handshakeHash"));
    if (handshakeHash.byteLength !== 32) {
      await this.#delegate
        .requestForHandle(this.#handleId, { op: "close" })
        .catch(() => {});
      throw new Error("gateway_p2p_noise_response_invalid");
    }
    this.#finished = true;
    return {
      handshakeHash,
      p2pBindingDigest: this.#p2pBindingDigest,
      session: new RustP2pNoiseSession(this.#delegate, this.#handleId),
    };
  }

  async abort(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#delegate
      .requestForHandle(this.#handleId, { op: "close" })
      .catch(() => {});
  }
}

class RustP2pNoiseSession implements GatewayP2pNoiseSession {
  readonly #delegate: RustNoiseResponderEngine;
  readonly #handleId: string;
  #closed = false;

  constructor(delegate: RustNoiseResponderEngine, handleId: string) {
    this.#delegate = delegate;
    this.#handleId = handleId;
  }

  async seal(payload: Uint8Array): Promise<Uint8Array> {
    if (this.#closed || payload.byteLength > MAX_APPLICATION_PAYLOAD_BYTES) {
      throw new Error("gateway_p2p_noise_session_closed");
    }
    const result = await this.#delegate.requestForHandle(this.#handleId, {
      op: "seal",
      payload: toHex(payload),
    });
    const frame = fromHex(requireString(result, "frame"));
    if (frame.byteLength === 0 || frame.byteLength > MAX_NOISE_OUTER_FRAME_BYTES) {
      throw new Error("gateway_p2p_noise_record_invalid");
    }
    return frame;
  }

  async open(frame: Uint8Array): Promise<Uint8Array> {
    if (
      this.#closed ||
      frame.byteLength === 0 ||
      frame.byteLength > MAX_NOISE_OUTER_FRAME_BYTES
    ) {
      this.#closed = true;
      throw new Error("gateway_p2p_noise_record_invalid");
    }
    const result = await this.#delegate.requestForHandle(this.#handleId, {
      op: "open",
      frame: toHex(frame),
    });
    return fromHex(requireString(result, "payload"));
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#delegate
      .requestForHandle(this.#handleId, { op: "close" })
      .catch(() => {});
  }
}

export function serializeGatewayP2pNoiseBinding(
  binding: GatewayP2pNoiseBinding,
): Record<string, unknown> {
  if (
    binding.gatewayId.length === 0 ||
    binding.deviceId.length === 0 ||
    !Number.isSafeInteger(binding.gatewayKeyEpoch) ||
    !Number.isSafeInteger(binding.deviceKeyEpoch) ||
    !Number.isSafeInteger(binding.grantRevision) ||
    !Number.isSafeInteger(binding.routeGeneration) ||
    !Number.isSafeInteger(binding.p2pPolicyRevision) ||
    !Number.isSafeInteger(binding.killGeneration) ||
    !/^[0-9a-f]{64}$/.test(binding.capabilitySetDigest) ||
    !/^[0-9a-f]{64}$/.test(binding.bootstrapDigest) ||
    !/^[0-9a-f]{64}$/.test(binding.connectionNonce) ||
    !/^[0-9a-f]{64}$/.test(binding.sessionScopeDigest) ||
    !/^[0-9a-f]{64}$/.test(binding.offerDigest) ||
    !/^[0-9a-f]{64}$/.test(binding.answerDigest) ||
    !/^[0-9a-f]{64}$/.test(binding.transportProfileDigest) ||
    !/^[0-9a-f]{64}$/.test(binding.p2pBindingDigest)
  ) {
    throw new Error("gateway_p2p_noise_binding_invalid");
  }
  return {
    gatewayId: binding.gatewayId,
    deviceId: binding.deviceId,
    gatewayKeyEpoch: binding.gatewayKeyEpoch,
    deviceKeyEpoch: binding.deviceKeyEpoch,
    capabilitySetDigest: binding.capabilitySetDigest,
    route: {
      kind: "p2p",
      p2pBindingDigest: binding.p2pBindingDigest,
    },
    bootstrapDigest: binding.bootstrapDigest,
    connectionNonce: binding.connectionNonce,
  };
}

function requireString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string") throw new Error("gateway_p2p_noise_response_invalid");
  return value;
}

function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

function fromHex(value: string): Uint8Array {
  if (value.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(value)) {
    throw new Error("gateway_p2p_noise_response_invalid");
  }
  return Uint8Array.from(Buffer.from(value, "hex"));
}
