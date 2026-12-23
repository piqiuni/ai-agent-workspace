import {
  LengthPrefixedMessageDecoder,
  encodeLengthPrefixedMessage,
  parseStrictJson,
  stringifyJson,
  type JsonValue,
  type ProtocolMessage,
} from "@sovrel/mobile-contracts";
import type {
  FragmentKind,
  ReassembledMessage,
} from "@sovrel/p2p-transport";

import { validateWriteSnapshot } from "./authority.js";
import { GatewayP2pError } from "./errors.js";
import type { MobileAuthContext } from "../protocol/types.js";
import type {
  GatewayP2pAuthoritySnapshot,
  GatewayP2pProtocolConnection,
  GatewayP2pProtocolConnectionFactoryInput,
  GatewayP2pRequestSafety,
  GatewayP2pWriteGate,
  GatewayP2pWriteSnapshot,
} from "./types.js";

export interface GatewayP2pProtocolBridgeOptions {
  readonly deviceId: string;
  readonly p2pSessionId: string;
  readonly createProtocolConnection: (
    input: GatewayP2pProtocolConnectionFactoryInput,
  ) => GatewayP2pProtocolConnection;
  readonly writeGate?: GatewayP2pWriteGate;
  readonly classifyRequest?: (
    auth: MobileAuthContext,
    method: string,
  ) => GatewayP2pRequestSafety | null;
  readonly authorize: () => Promise<GatewayP2pAuthoritySnapshot>;
  readonly sendLogical: (kind: FragmentKind, payload: Uint8Array) => Promise<void>;
  readonly isConfirmed: () => boolean;
  readonly onOpaqueLogicalMessage?: (message: ReassembledMessage) => Promise<void> | void;
}

export class GatewayP2pProtocolBridge {
  readonly #options: GatewayP2pProtocolBridgeOptions;
  #connection: GatewayP2pProtocolConnection | null = null;
  #auth: MobileAuthContext | null = null;

  constructor(options: GatewayP2pProtocolBridgeOptions) {
    this.#options = options;
  }

  connect(auth: MobileAuthContext): void {
    if (this.#connection) {
      throw new GatewayP2pError(
        "p2p_noise_protocol_error",
        "Gateway mobile protocol connection already exists",
      );
    }
    this.#auth = auth;
    this.#connection = this.#options.createProtocolConnection({
      auth,
      send: (message) => this.sendProtocolMessage(message),
    });
  }

  async sendProtocolMessage(message: ProtocolMessage): Promise<void> {
    if (!this.#connection) {
      throw new GatewayP2pError(
        "p2p_noise_protocol_error",
        "Gateway mobile protocol connection is unavailable",
      );
    }
    await this.#options.authorize();
    const json = stringifyJson(JSON.parse(JSON.stringify(message)) as JsonValue);
    const frame = encodeLengthPrefixedMessage(new TextEncoder().encode(json));
    await this.#options.sendLogical("json", frame);
  }

  async deliverLogicalMessage(message: ReassembledMessage): Promise<void> {
    if (message.kind !== "json") {
      if (!this.#options.onOpaqueLogicalMessage) {
        throw new GatewayP2pError(
          "p2p_fragment_protocol_error",
          "No handler is registered for this P2P logical message kind",
        );
      }
      await this.#options.onOpaqueLogicalMessage(message);
      await this.#options.authorize();
      return;
    }
    let parsed: unknown;
    try {
      const decoder = new LengthPrefixedMessageDecoder();
      const frames = decoder.push(message.logicalMessage);
      decoder.finish();
      if (frames.length !== 1) {
        throw new Error("one logical P2P message must contain one protocol frame");
      }
      const text = new TextDecoder("utf-8", { fatal: true }).decode(frames[0]);
      parsed = parseStrictJson(text);
    } catch (error) {
      throw new GatewayP2pError(
        "p2p_fragment_protocol_error",
        "P2P logical JSON message is invalid",
        { cause: error },
      );
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new GatewayP2pError(
        "p2p_fragment_protocol_error",
        "P2P logical JSON message must be an object",
      );
    }
    const record = parsed as Record<string, unknown>;
    if (record.type === "request" && typeof record.method === "string") {
      const safety = this.#classifyRequest(record.method);
      if (safety === "operation") {
        if (!this.#options.isConfirmed()) {
          throw new GatewayP2pError(
            "p2p_write_hazard",
            "A staged P2P connection cannot dispatch write operations",
          );
        }
        const writes = await this.inspectWriteSafety();
        if (writes.outcomeUnknownWrites > 0) {
          throw new GatewayP2pError(
            "p2p_write_hazard",
            "New writes are blocked while an operation outcome is unknown",
          );
        }
      }
    }
    const connection = this.#connection;
    if (!connection) {
      throw new GatewayP2pError(
        "p2p_noise_protocol_error",
        "Gateway mobile protocol connection is unavailable",
      );
    }
    await connection.receive(parsed);
    await this.#options.authorize();
  }

  async inspectWriteSafety(): Promise<GatewayP2pWriteSnapshot> {
    let raw: GatewayP2pWriteSnapshot;
    try {
      if (this.#options.writeGate) {
        raw = await this.#options.writeGate.inspect({
          deviceId: this.#options.deviceId,
          p2pSessionId: this.#options.p2pSessionId,
          protocolConnection: this.#connection,
        });
      } else {
        raw = {
          inFlightWrites: this.#connection?.inFlightCount?.() ?? 0,
          outcomeUnknownWrites: this.#connection?.outcomeUnknownCount?.() ?? 0,
        };
      }
    } catch (error) {
      throw new GatewayP2pError(
        "p2p_write_hazard",
        "P2P write safety could not be verified",
        { cause: error },
      );
    }
    return validateWriteSnapshot(raw);
  }

  async close(authorizationRevoked: boolean, reason: string): Promise<void> {
    const connection = this.#connection;
    this.#connection = null;
    if (!connection) return;
    if (authorizationRevoked) await connection.invalidateAuthorization();
    else await connection.close(reason);
  }

  #classifyRequest(method: string): GatewayP2pRequestSafety {
    const auth = this.#auth;
    const resolved = auth
      ? this.#options.classifyRequest?.(auth, method) ?? null
      : null;
    if (resolved) return resolved;
    if (
      method === "capability.list" ||
      method === "operations.status" ||
      method === "protocol.cancel"
    ) {
      return "read";
    }
    return "operation";
  }
}

