import {
  LengthPrefixedMessageDecoder,
  encodeLengthPrefixedMessage,
  stringifyJson,
  type JsonValue,
  type ProtocolMessage,
  type Request,
} from "@sovrel/mobile-contracts";
import {
  dispatchMobileProtocolBinary,
  isBinaryTransferPlaintext,
  validateP2pJsonLogicalFrame,
} from "../composer/binaryDispatch.js";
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
  GatewayP2pWriteStatePart,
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
  readonly allowStagedRequest?: (auth: MobileAuthContext, request: Request) => boolean;
  readonly authorize: () => Promise<GatewayP2pAuthoritySnapshot>;
  readonly sendLogical: (kind: FragmentKind, payload: Uint8Array) => Promise<void>;
  readonly isOpen: () => boolean;
  readonly isConfirmed: () => boolean;
  readonly onOpaqueLogicalMessage?: (message: ReassembledMessage) => Promise<void> | void;
}

export class GatewayP2pProtocolBridge {
  readonly #options: GatewayP2pProtocolBridgeOptions;
  readonly #stagedRequestIds = new Set<string>();
  readonly #stagedSubscriptionIds = new Set<string>();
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
    this.#assertOpen();
    if (!this.#options.isConfirmed()) this.#assertStagedOutbound(message);
    const json = stringifyJson(JSON.parse(JSON.stringify(message)) as JsonValue);
    const frame = encodeLengthPrefixedMessage(new TextEncoder().encode(json));
    await this.#options.sendLogical("json", frame);
    await this.#options.authorize();
    this.#assertOpen();
  }

  async deliverLogicalMessage(message: ReassembledMessage): Promise<void> {
    if (!this.#options.isOpen()) {
      throw new GatewayP2pError("p2p_closed", "P2P attempt is closed");
    }
    if (message.kind !== "json") {
      if (!this.#options.isConfirmed()) {
        throw new GatewayP2pError(
          "p2p_staged_request_blocked",
          "Opaque logical messages are blocked before P2P confirm",
        );
      }
      if (
        message.kind === "binary" &&
        typeof this.#connection?.receiveBinary === "function" &&
        isBinaryTransferPlaintext(message.logicalMessage)
      ) {
        const connection = this.#connection;
        if (!connection) {
          throw new GatewayP2pError(
            "p2p_noise_protocol_error",
            "Gateway mobile protocol connection is unavailable",
          );
        }
        const writes = this.inspectWriteSafetySync();
        if (writes.outcomeUnknownWrites > 0) {
          throw new GatewayP2pError(
            "p2p_write_hazard",
            "New writes are blocked while an operation outcome is unknown",
          );
        }
        await dispatchMobileProtocolBinary({
          connection,
          frame: message.logicalMessage,
        });
        await this.#options.authorize();
        this.#assertOpen();
        return;
      }
      if (!this.#options.onOpaqueLogicalMessage) {
        throw new GatewayP2pError(
          "p2p_fragment_protocol_error",
          "No handler is registered for this P2P logical message kind",
        );
      }
      await this.#options.onOpaqueLogicalMessage(message);
      await this.#options.authorize();
      this.#assertOpen();
      return;
    }
    let parsed: unknown;
    try {
      const decoder = new LengthPrefixedMessageDecoder();
      parsed = validateP2pJsonLogicalFrame(decoder, message.logicalMessage);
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
    if (!this.#options.isConfirmed()) {
      this.#assertStagedInbound(record);
    } else if (record.type === "request" && typeof record.method === "string") {
      if (this.#classifyRequest(record.method) === "operation") {
        const writes = this.inspectWriteSafetySync();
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
    this.#assertOpen();
  }

  async inspectWriteSafety(): Promise<GatewayP2pWriteSnapshot> {
    if (!this.#options.writeGate) {
      return this.#inspectConnectionWriteSafety();
    }
    let raw: GatewayP2pWriteSnapshot;
    try {
      raw = await this.#options.writeGate.inspect(this.#writeInput());
    } catch (error) {
      if (error instanceof GatewayP2pError) throw error;
      throw new GatewayP2pError(
        "p2p_write_hazard",
        "P2P write safety could not be verified",
        { cause: error },
      );
    }
    return validateWriteSnapshot(raw);
  }

  inspectWriteSafetySync(): GatewayP2pWriteSnapshot {
    if (!this.#options.writeGate) {
      return this.#inspectConnectionWriteSafety();
    }
    if (!this.#options.writeGate.inspectSync) {
      throw new GatewayP2pError(
        "p2p_write_hazard",
        "Write gate cannot provide a synchronous confirmation fence",
      );
    }
    try {
      return validateWriteSnapshot(
        this.#options.writeGate.inspectSync(this.#writeInput()),
      );
    } catch (error) {
      if (error instanceof GatewayP2pError) throw error;
      throw new GatewayP2pError(
        "p2p_write_hazard",
        "P2P write fence could not be verified",
        { cause: error },
      );
    }
  }

  inspectWriteState(): GatewayP2pWriteStatePart {
    const connection = this.#connection;
    if (!connection) {
      return Object.freeze({ inspectable: true, connections: 0, inFlightWrites: 0 });
    }
    try {
      const inFlightWrites = connection.inFlightCount();
      if (!Number.isSafeInteger(inFlightWrites) || inFlightWrites < 0) {
        throw new Error("invalid in-flight count");
      }
      return Object.freeze({ inspectable: true, connections: 1, inFlightWrites });
    } catch {
      return Object.freeze({ inspectable: false, connections: 0, inFlightWrites: 0 });
    }
  }

  async close(authorizationRevoked: boolean, reason: string): Promise<void> {
    const connection = this.#connection;
    this.#connection = null;
    this.#stagedRequestIds.clear();
    this.#stagedSubscriptionIds.clear();
    if (!connection) return;
    if (authorizationRevoked) await connection.invalidateAuthorization();
    else await connection.close(reason);
  }

  #inspectConnectionWriteSafety(): GatewayP2pWriteSnapshot {
    const connection = this.#connection;
    if (!connection) {
      throw new GatewayP2pError(
        "p2p_write_hazard",
        "P2P protocol write state is unavailable",
      );
    }
    let raw: GatewayP2pWriteSnapshot;
    try {
      raw = {
        inFlightWrites: connection.inFlightCount(),
        outcomeUnknownWrites: connection.outcomeUnknownCount(),
      };
    } catch (error) {
      throw new GatewayP2pError(
        "p2p_write_hazard",
        "P2P protocol write state could not be read",
        { cause: error },
      );
    }
    return validateWriteSnapshot(raw);
  }

  #writeInput() {
    return {
      deviceId: this.#options.deviceId,
      p2pSessionId: this.#options.p2pSessionId,
      protocolConnection: this.#connection,
    } as const;
  }

  #assertStagedInbound(record: Record<string, unknown>): void {
    if (record.type === "hello") return;
    if (
      record.type === "stream.ack" &&
      typeof record.subscriptionId === "string" &&
      this.#stagedSubscriptionIds.has(record.subscriptionId)
    ) {
      return;
    }
    if (
      record.type === "request" &&
      typeof record.requestId === "string" &&
      typeof record.method === "string" &&
      typeof record.params === "object" &&
      record.params !== null &&
      !Array.isArray(record.params) &&
      this.#auth
    ) {
      let allowed = false;
      try {
        allowed =
          this.#options.allowStagedRequest?.(this.#auth, record as unknown as Request) ===
          true;
      } catch {
        allowed = false;
      }
      if (allowed) {
        this.#stagedRequestIds.add(record.requestId);
        return;
      }
    }
    throw new GatewayP2pError(
      "p2p_staged_request_blocked",
      "Only hello/welcome and explicitly allowed shadow resync are permitted before confirm",
    );
  }

  #assertStagedOutbound(message: ProtocolMessage): void {
    if (message.type === "welcome") return;
    if (message.type === "response" && this.#stagedRequestIds.has(message.replyTo)) {
      this.#stagedRequestIds.delete(message.replyTo);
      if (
        message.ok &&
        typeof message.result === "object" &&
        message.result !== null &&
        !Array.isArray(message.result) &&
        typeof (message.result as Record<string, unknown>).subscriptionId === "string"
      ) {
        this.#stagedSubscriptionIds.add(
          (message.result as Record<string, unknown>).subscriptionId as string,
        );
      }
      return;
    }
    if (
      message.type === "stream" &&
      this.#stagedSubscriptionIds.has(message.subscriptionId)
    ) {
      return;
    }
    throw new GatewayP2pError(
      "p2p_staged_request_blocked",
      "Staged P2P cannot emit business protocol traffic before confirm",
    );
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

  #assertOpen(): void {
    if (!this.#options.isOpen()) {
      throw new GatewayP2pError("p2p_closed", "P2P attempt is closed");
    }
  }
}

