import {
  parseStrictJson,
  stringifyJson,
  type JsonValue,
} from "@sovrel/mobile-contracts";

import type { GatewayP2pRelaySignalingHandler } from "../p2p/types.js";
import {
  RELAY_P2P_SIGNALING_MAX_PAYLOAD_BYTES,
  RELAY_P2P_SIGNALING_MAX_PLAINTEXT_BYTES,
  decodeRelayP2pSignalingFrame,
  encodeRelayP2pSignalingEnvelope,
} from "../p2p/relaySignalingFrame.js";
import type { GatewayNoiseSession } from "./noiseTransport.js";
import type { GatewayRelaySocketConnection } from "./relaySocketFactory.js";

export interface GatewayRelayP2pSignalingChannel {
  readonly routeId: string;
  readonly connectionId: string;
  readonly generation: number;
  readonly userId: string;
  readonly deviceId: string;
  readonly socket: GatewayRelaySocketConnection;
  readonly session: GatewayNoiseSession;
  readonly handler: GatewayP2pRelaySignalingHandler | null;
  readonly isCurrent: () => boolean;
  readonly authorize: () => boolean;
  readonly enqueue: (operation: () => Promise<void>) => Promise<void>;
}

export class GatewayRelayP2pSignalingBridge {
  readonly #channel: GatewayRelayP2pSignalingChannel;

  constructor(channel: GatewayRelayP2pSignalingChannel) {
    this.#channel = channel;
  }

  async handleFrame(frame: Uint8Array): Promise<void> {
    const handler = this.#channel.handler;
    const decoded = decodeRelayP2pSignalingFrame(frame);
    if (decoded.kind !== "envelope" || decoded.role !== "mobile") return;
    if (!this.#channel.authorize()) throw new Error("noise_identity_revoked");
    const plaintext = await this.#channel.session.open(decoded.payload);
    if (!this.#channel.isCurrent()) return;
    if (!handler) return;
    if (
      plaintext.byteLength === 0 ||
      plaintext.byteLength > RELAY_P2P_SIGNALING_MAX_PLAINTEXT_BYTES
    ) {
      await this.sendError("p2p_invalid_request").catch(() => {});
      return;
    }
    let message: unknown;
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(plaintext);
      message = parseStrictJson(text, {
        maxChars: RELAY_P2P_SIGNALING_MAX_PLAINTEXT_BYTES,
      });
      if (typeof message !== "object" || message === null || Array.isArray(message)) {
        throw new Error("p2p_signaling_invalid");
      }
    } catch {
      await this.sendError("p2p_invalid_request").catch(() => {});
      return;
    }
    try {
      await handler.handle({
        context: {
          routeId: this.#channel.routeId,
          connectionId: this.#channel.connectionId,
          userId: this.#channel.userId,
          deviceId: this.#channel.deviceId,
        },
        message,
        send: (outbound) => this.sendMessage(outbound),
      });
    } catch {
      await this.sendError("p2p_invalid_request").catch(() => {});
    }
  }

  async sendError(code: string): Promise<void> {
    await this.sendMessage({
      v: 1,
      op: "p2p.error",
      code,
    });
  }

  async sendMessage(message: unknown): Promise<void> {
    const json = stringifyJson(JSON.parse(JSON.stringify(message)) as JsonValue);
    const plaintext = new TextEncoder().encode(json);
    if (
      plaintext.byteLength === 0 ||
      plaintext.byteLength > RELAY_P2P_SIGNALING_MAX_PLAINTEXT_BYTES
    ) {
      throw new Error("p2p_signaling_payload_invalid");
    }
    await this.sendSessionPayload(plaintext, true);
  }

  async sendSessionPayload(
    plaintext: Uint8Array,
    p2pSignaling: boolean,
  ): Promise<void> {
    await this.#channel.enqueue(async () => {
      if (!this.#channel.isCurrent() || !this.#channel.authorize()) {
        throw new Error("noise_identity_revoked");
      }
      const sealed = await this.#channel.session.seal(plaintext);
      if (!this.#channel.isCurrent() || !this.#channel.authorize()) {
        throw new Error("noise_identity_revoked");
      }
      if (p2pSignaling) {
        if (sealed.byteLength > RELAY_P2P_SIGNALING_MAX_PAYLOAD_BYTES) {
          throw new Error("p2p_signaling_payload_invalid");
        }
        await this.#channel.socket.send(
          encodeRelayP2pSignalingEnvelope("gateway", sealed),
        );
      } else {
        await this.#channel.socket.send(sealed);
      }
    });
  }
}
