import {
  canonicalSignalingEnvelopeBytes,
  type SignalingEnvelope,
} from "@sovrel/p2p-transport";

import { GatewayP2pError } from "./errors.js";

interface StoredInboundEnvelope {
  readonly nonce: string;
  readonly bytes: Uint8Array;
}

export type GatewayP2pReplayDisposition = "fresh" | "idempotent";

export class GatewayP2pInboundReplay {
  readonly #bySeq = new Map<number, StoredInboundEnvelope>();
  readonly #nonces = new Set<string>();
  #lastSeq = 0;

  claim(envelope: SignalingEnvelope): GatewayP2pReplayDisposition {
    const bytes = canonicalSignalingEnvelopeBytes(envelope);
    const existing = this.#bySeq.get(envelope.seq);
    if (existing) {
      if (
        existing.nonce === envelope.nonce &&
        existing.bytes.byteLength === bytes.byteLength &&
        existing.bytes.every((byte, index) => byte === bytes[index])
      ) {
        return "idempotent";
      }
      throw new GatewayP2pError(
        "p2p_binding_mismatch",
        "Signaling sequence was replayed with different content or nonce",
      );
    }
    if (this.#nonces.has(envelope.nonce)) {
      throw new GatewayP2pError(
        "p2p_binding_mismatch",
        "Signaling nonce was reused for another sequence",
      );
    }
    if (envelope.seq !== this.#lastSeq + 1) {
      throw new GatewayP2pError(
        "p2p_binding_mismatch",
        "Signaling sequence is not contiguous",
      );
    }
    this.#bySeq.set(envelope.seq, {
      nonce: envelope.nonce,
      bytes: Uint8Array.from(bytes),
    });
    this.#nonces.add(envelope.nonce);
    this.#lastSeq = envelope.seq;
    return "fresh";
  }
}
