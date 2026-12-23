import {
  canonicalSignalingEnvelopeBytes,
  type SignalingEnvelope,
} from "@sovrel/p2p-transport";

import { GatewayP2pError } from "./errors.js";

interface StoredEnvelope {
  readonly nonce: string;
  readonly bytes: Uint8Array;
}

interface RoleSequenceState {
  readonly bySeq: Map<number, StoredEnvelope>;
  lastSeq: number;
}

export type GatewayP2pReplayDisposition = "fresh" | "idempotent";

export class GatewayP2pSignalingReplay {
  readonly #roles: Record<SignalingEnvelope["senderRole"], RoleSequenceState> = {
    mobile: { bySeq: new Map(), lastSeq: 0 },
    gateway: { bySeq: new Map(), lastSeq: 0 },
  };
  readonly #nonces = new Set<string>();

  claim(envelope: SignalingEnvelope): GatewayP2pReplayDisposition {
    const state = this.#roles[envelope.senderRole];
    const bytes = canonicalSignalingEnvelopeBytes(envelope);
    const existing = state.bySeq.get(envelope.seq);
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
    if (envelope.seq !== state.lastSeq + 1) {
      throw new GatewayP2pError(
        "p2p_binding_mismatch",
        "Signaling sequence is not contiguous",
      );
    }
    state.bySeq.set(envelope.seq, {
      nonce: envelope.nonce,
      bytes: Uint8Array.from(bytes),
    });
    this.#nonces.add(envelope.nonce);
    state.lastSeq = envelope.seq;
    return "fresh";
  }
}

export { GatewayP2pSignalingReplay as GatewayP2pInboundReplay };
