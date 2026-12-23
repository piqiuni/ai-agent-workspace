import {
  FragmentReassembler,
  P2pContractError,
  planFragments,
  validateDataChannelNoiseFrame,
  validateNoiseHandshakeFrame,
  type FragmentKind,
  type ReassembledMessage,
  type TransportProfile,
} from "@sovrel/p2p-transport";

import { sha256Hex } from "./binding.js";
import {
  GatewayP2pError,
  gatewayP2pErrorFromContract,
  normalizeGatewayP2pError,
} from "./errors.js";
import { scheduleGatewayP2pTimeout } from "./timers.js";
import type {
  GatewayP2pAuthoritySnapshot,
  GatewayP2pDataChannel,
  GatewayP2pNoiseBinding,
  GatewayP2pNoiseEngine,
  GatewayP2pNoiseHandshake,
  GatewayP2pNoiseSession,
  GatewayP2pTimers,
} from "./types.js";

const NOISE_HANDSHAKE_TIMEOUT_MS = 5_000;

export interface GatewayP2pNoiseChannelOptions {
  readonly p2pSessionId: string;
  readonly channel: GatewayP2pDataChannel;
  readonly profile: TransportProfile;
  readonly noiseEngine: GatewayP2pNoiseEngine;
  readonly binding: GatewayP2pNoiseBinding;
  readonly timers: GatewayP2pTimers;
  readonly authorize: () => Promise<GatewayP2pAuthoritySnapshot>;
  readonly gatewayX25519PrivateKey: () => Uint8Array;
  readonly onAuthenticated: (input: {
    readonly auth: GatewayP2pAuthoritySnapshot;
    readonly session: GatewayP2pNoiseSession;
    readonly handshakeHash: Uint8Array;
  }) => Promise<void> | void;
  readonly onMessage: (message: ReassembledMessage) => Promise<void> | void;
  readonly onFailure: (error: GatewayP2pError) => void;
}

function mapContractError(
  error: unknown,
  fallback: "p2p_noise_protocol_error" | "p2p_fragment_protocol_error" | "p2p_limit_exceeded",
): GatewayP2pError {
  if (error instanceof GatewayP2pError) return error;
  if (error instanceof P2pContractError) {
    if (
      error.code === "quota_exceeded" ||
      error.code === "fragment_count_exceeded" ||
      error.code === "logical_message_too_large"
    ) {
      return gatewayP2pErrorFromContract(error, fallback);
    }
    return new GatewayP2pError(fallback, "P2P wire validation failed", { cause: error });
  }
  return normalizeGatewayP2pError(error, fallback);
}

export class GatewayP2pNoiseChannel {
  readonly #options: GatewayP2pNoiseChannelOptions;
  #handshakePromise: Promise<GatewayP2pNoiseHandshake> | null = null;
  #handshake: GatewayP2pNoiseHandshake | null = null;
  #session: GatewayP2pNoiseSession | null = null;
  #reassembler: FragmentReassembler | null = null;
  #receiveChain: Promise<void> = Promise.resolve();
  #sendChain: Promise<void> = Promise.resolve();
  #cancelHandshakeTimeout: (() => void) | null = null;
  #startAbort: AbortController | null = null;
  #closePromise: Promise<void> | null = null;
  #cleanupError: GatewayP2pError | null = null;
  #cleanupComplete = false;
  #responderStarted = false;
  #nextOutboundMessageSeq = 1;
  #authenticated = false;
  #closed = false;
  #failed: GatewayP2pError | null = null;

  constructor(options: GatewayP2pNoiseChannelOptions) {
    this.#options = options;
    options.channel.onMessage((message) => {
      this.#receiveChain = this.#receiveChain
        .then(() => this.#handleMessage(message))
        .catch((error) => this.#fail(mapContractError(error, "p2p_noise_protocol_error")));
    });
    options.channel.onClosed(() => {
      this.#fail(new GatewayP2pError("p2p_closed", "P2P DataChannel closed"));
    });
    options.channel.onError(() => {
      this.#fail(new GatewayP2pError("p2p_webrtc_failed", "P2P DataChannel error"));
    });
  }

  get authenticated(): boolean {
    return this.#authenticated;
  }

  get closed(): boolean {
    return this.#closed;
  }

  start(): void {
    if (this.#closed || this.#handshakePromise) return;
    const startAbort = new AbortController();
    this.#startAbort = startAbort;
    this.#cancelHandshakeTimeout = scheduleGatewayP2pTimeout(
      this.#options.timers,
      NOISE_HANDSHAKE_TIMEOUT_MS,
      () => {
        this.#fail(new GatewayP2pError("p2p_timeout", "P2P Noise handshake timed out"));
      },
    );
    this.#handshakePromise = (async () => {
      this.#assertOpen();
      await this.#options.authorize();
      this.#assertOpen();
      const rawKey = this.#options.gatewayX25519PrivateKey();
      if (!(rawKey instanceof Uint8Array) || rawKey.byteLength !== 32) {
        throw new GatewayP2pError(
          "p2p_noise_protocol_error",
          "Gateway Noise key is invalid",
        );
      }
      const key = Uint8Array.from(rawKey);
      try {
        this.#responderStarted = true;
        const handshake = await this.#options.noiseEngine.startResponder({
          binding: this.#options.binding,
          gatewayX25519PrivateKey: key,
          signal: startAbort.signal,
        });
        if (this.#closed || this.#failed) {
          this.#handshake = handshake;
          try {
            await handshake.abort();
            if (this.#handshake === handshake) this.#handshake = null;
          } catch (error) {
            this.#recordCleanupFailure(error);
            throw this.#cleanupError;
          }
          throw this.#failureOrClosed();
        }
        this.#handshake = handshake;
        return handshake;
      } finally {
        key.fill(0);
      }
    })()
      .then(async (handshake) => {
        if (this.#closed || this.#failed) {
          this.#handshake = handshake;
          try {
            await handshake.abort();
            if (this.#handshake === handshake) this.#handshake = null;
          } catch (error) {
            this.#recordCleanupFailure(error);
            throw this.#cleanupError;
          }
          throw this.#failureOrClosed();
        }
        return handshake;
      })
      .catch((error) => {
        const normalized = error instanceof GatewayP2pError
          ? error
          : new GatewayP2pError("p2p_noise_unavailable", "P2P Noise responder failed", {
              cause: error,
            });
        if (!this.#closed && !this.#failed) this.#fail(normalized);
        throw normalized;
      });
    // Prevent an unhandled rejection when no DataChannel message arrives first.
    this.#handshakePromise.catch(() => {});
  }

  async sendLogical(kind: FragmentKind, payload: Uint8Array): Promise<void> {
    this.#assertOpen();
    if (!this.#authenticated || !this.#session) {
      throw new GatewayP2pError(
        "p2p_noise_protocol_error",
        "P2P Noise session is not authenticated",
      );
    }
    if (!(payload instanceof Uint8Array)) {
      throw new GatewayP2pError("p2p_invalid_request", "Logical payload must be bytes");
    }
    if (this.#nextOutboundMessageSeq >= Number.MAX_SAFE_INTEGER) {
      throw new GatewayP2pError("p2p_limit_exceeded", "P2P message sequence was exhausted");
    }
    const messageSeq = this.#nextOutboundMessageSeq;
    this.#nextOutboundMessageSeq += 1;
    let fragments;
    try {
      fragments = planFragments(kind, messageSeq, payload, sha256Hex(payload));
    } catch (error) {
      throw mapContractError(error, "p2p_limit_exceeded");
    }
    const operation = this.#sendChain.then(async () => {
      this.#assertOpen();
      await this.#options.authorize();
      this.#assertOpen();
      for (const fragment of fragments) {
        this.#assertOpen();
        await this.#options.authorize();
        this.#assertOpen();
        const session = this.#session;
        if (!session) {
          throw new GatewayP2pError(
            "p2p_noise_protocol_error",
            "P2P Noise session is unavailable",
          );
        }
        let sealed: Uint8Array;
        try {
          sealed = await session.seal(fragment.bytes);
        } catch (error) {
          throw new GatewayP2pError("p2p_noise_protocol_error", "P2P Noise seal failed", {
            cause: error,
          });
        }
        this.#assertOpen();
        this.#validateFrame(sealed);
        await this.#options.authorize();
        this.#assertOpen();
        this.#sendBinary(sealed);
        await this.#options.authorize();
        this.#assertOpen();
      }
    });
    this.#sendChain = operation.then(
      () => undefined,
      () => undefined,
    );
    try {
      await operation;
    } catch (error) {
      const normalized = mapContractError(error, "p2p_noise_protocol_error");
      this.#fail(normalized);
      throw normalized;
    }
  }

  async close(): Promise<void> {
    if (this.#cleanupComplete) return;
    if (this.#closePromise) return this.#closePromise;
    this.#closed = true;
    this.#cancelHandshakeTimeout?.();
    this.#cancelHandshakeTimeout = null;
    this.#startAbort?.abort();
    const operation = (async () => {
      if (this.#handshakePromise && this.#responderStarted) {
        await this.#handshakePromise.catch(() => {});
      }
      const handshake = this.#handshake;
      const session = this.#session;
      this.#reassembler = null;
      const results = await Promise.allSettled([
        handshake?.abort(),
        session?.close(),
      ]);
      const rejected = results.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      if (rejected) this.#recordCleanupFailure(rejected.reason);
      else this.#cleanupError = null;
      if (this.#cleanupError) {
        throw new GatewayP2pError("p2p_cleanup_failed", "P2P Noise cleanup failed", {
          cause: this.#cleanupError,
        });
      }
      this.#handshake = null;
      this.#session = null;
      this.#startAbort = null;
      this.#cleanupComplete = true;
    })();
    this.#closePromise = operation;
    try {
      await operation;
    } finally {
      if (this.#closePromise === operation) this.#closePromise = null;
    }
  }

  #recordCleanupFailure(error: unknown): void {
    if (this.#cleanupError) return;
    this.#cleanupError = new GatewayP2pError(
      "p2p_cleanup_failed",
      "P2P Noise cleanup failed",
      { cause: error },
    );
  }

  async #handleMessage(input: string | Buffer | ArrayBuffer): Promise<void> {
    if (this.#closed || this.#failed) return;
    const bytes = this.#toBytes(input);
    if (!this.#authenticated) {
      await this.#handleHandshakeFrame(bytes);
      return;
    }
    this.#validateFrame(bytes);
    await this.#options.authorize();
    this.#assertOpen();
    const session = this.#session;
    const reassembler = this.#reassembler;
    if (!session || !reassembler) {
      throw new GatewayP2pError("p2p_noise_protocol_error", "P2P Noise session is missing");
    }
    let plaintext: Uint8Array;
    try {
      plaintext = await session.open(bytes);
    } catch (error) {
      throw new GatewayP2pError("p2p_noise_protocol_error", "P2P Noise open failed", {
        cause: error,
      });
    }
    await this.#options.authorize();
    this.#assertOpen();
    let message: ReassembledMessage | undefined;
    try {
      message = reassembler.push(plaintext);
    } catch (error) {
      throw mapContractError(error, "p2p_fragment_protocol_error");
    }
    if (message) {
      await this.#options.authorize();
      this.#assertOpen();
      await this.#options.onMessage(message);
      await this.#options.authorize();
      this.#assertOpen();
    }
  }

  async #handleHandshakeFrame(bytes: Uint8Array): Promise<void> {
    try {
      validateNoiseHandshakeFrame(bytes);
    } catch (error) {
      throw mapContractError(error, "p2p_noise_protocol_error");
    }
    this.start();
    const pendingHandshake = this.#handshakePromise;
    if (!pendingHandshake) {
      throw new GatewayP2pError("p2p_noise_protocol_error", "P2P Noise responder did not start");
    }
    const handshake = await pendingHandshake;
    this.#assertActiveHandshake(handshake);
    await this.#options.authorize();
    this.#assertActiveHandshake(handshake);
    let initiatorPayload: Uint8Array;
    try {
      initiatorPayload = await handshake.readInitiatorMessage(bytes);
    } catch (error) {
      throw new GatewayP2pError("p2p_noise_protocol_error", "P2P Noise initiator failed", {
        cause: error,
      });
    }
    this.#assertActiveHandshake(handshake);
    if (initiatorPayload.byteLength !== 0) {
      throw new GatewayP2pError(
        "p2p_noise_protocol_error",
        "P2P Noise initiator message carried an unexpected payload",
      );
    }
    await this.#options.authorize();
    this.#assertActiveHandshake(handshake);
    let response: Uint8Array;
    try {
      response = await handshake.createResponderMessage();
    } catch (error) {
      throw new GatewayP2pError("p2p_noise_protocol_error", "P2P Noise responder failed", {
        cause: error,
      });
    }
    this.#assertActiveHandshake(handshake);
    try {
      validateNoiseHandshakeFrame(response);
    } catch (error) {
      throw mapContractError(error, "p2p_noise_protocol_error");
    }
    this.#sendBinary(response);
    const auth = await this.#options.authorize();
    this.#assertActiveHandshake(handshake);
    if (auth.expectedDeviceX25519PublicKey.byteLength !== 32) {
      throw new GatewayP2pError("p2p_noise_protocol_error", "Device Noise key is invalid");
    }
    let finished;
    try {
      finished = await handshake.finish(Uint8Array.from(auth.expectedDeviceX25519PublicKey));
    } catch (error) {
      throw new GatewayP2pError("p2p_noise_protocol_error", "P2P Noise finish failed", {
        cause: error,
      });
    }
    if (this.#closed || this.#failed || this.#handshake !== handshake) {
      await finished.session.close().catch(() => {});
      throw this.#failureOrClosed();
    }
    if (
      finished.p2pBindingDigest !== this.#options.binding.p2pBindingDigest ||
      !(finished.handshakeHash instanceof Uint8Array) ||
      finished.handshakeHash.byteLength !== 32
    ) {
      await finished.session.close().catch(() => {});
      throw new GatewayP2pError(
        "p2p_binding_mismatch",
        "P2P Noise session did not bind the final digest",
      );
    }
    this.#cancelHandshakeTimeout?.();
    this.#cancelHandshakeTimeout = null;
    this.#session = finished.session;
    this.#handshake = null;
    this.#reassembler = new FragmentReassembler({
      verifyLogicalMessageSha256: (logicalMessage, expected) =>
        sha256Hex(logicalMessage) === expected,
      maxFragmentCount: this.#options.profile.maxFragmentCount,
      maxLogicalMessageBytes: this.#options.profile.maxLogicalMessageBytes,
    });
    this.#authenticated = true;
    try {
      await this.#options.onAuthenticated({
        auth,
        session: finished.session,
        handshakeHash: finished.handshakeHash,
      });
      await this.#options.authorize();
      this.#assertOpen();
    } catch (error) {
      await finished.session.close().catch(() => {});
      throw normalizeGatewayP2pError(error, "p2p_noise_protocol_error");
    }
  }

  #validateFrame(frame: Uint8Array): void {
    try {
      const metadata = validateDataChannelNoiseFrame(frame, this.#options.profile);
      const actualMax = this.#options.channel.maxMessageSize();
      if (
        !Number.isSafeInteger(actualMax) ||
        actualMax < metadata.outerFrameLength
      ) {
        throw new GatewayP2pError(
          "p2p_noise_protocol_error",
          "Negotiated DataChannel maxMessageSize is too small",
        );
      }
    } catch (error) {
      throw mapContractError(error, "p2p_noise_protocol_error");
    }
  }

  #sendBinary(frame: Uint8Array): void {
    this.#assertOpen();
    if (!this.#options.channel.isOpen()) {
      throw new GatewayP2pError("p2p_closed", "P2P DataChannel is closed");
    }
    const actualMax = this.#options.channel.maxMessageSize();
    if (!Number.isSafeInteger(actualMax) || actualMax < frame.byteLength) {
      throw new GatewayP2pError(
        "p2p_noise_protocol_error",
        "DataChannel message exceeds negotiated maxMessageSize",
      );
    }
    if (!this.#options.channel.sendMessageBinary(Buffer.from(frame))) {
      throw new GatewayP2pError("p2p_webrtc_failed", "P2P DataChannel send was rejected");
    }
  }

  #toBytes(input: string | Buffer | ArrayBuffer): Uint8Array {
    if (typeof input === "string") {
      throw new GatewayP2pError(
        "p2p_noise_protocol_error",
        "P2P DataChannel only accepts binary Noise frames",
      );
    }
    if (input instanceof Uint8Array) return Uint8Array.from(input);
    if (input instanceof ArrayBuffer) return Uint8Array.from(new Uint8Array(input));
    throw new GatewayP2pError("p2p_noise_protocol_error", "P2P frame type is invalid");
  }

  #assertActiveHandshake(handshake: GatewayP2pNoiseHandshake): void {
    if (this.#closed || this.#failed || this.#handshake !== handshake) {
      void handshake.abort().catch(() => {});
      throw this.#failureOrClosed();
    }
  }

  #assertOpen(): void {
    if (this.#closed) throw new GatewayP2pError("p2p_closed", "P2P session is closed");
    if (this.#failed) throw this.#failed;
  }

  #failureOrClosed(): GatewayP2pError {
    return this.#failed ?? new GatewayP2pError("p2p_closed", "P2P session is closed");
  }

  #fail(error: GatewayP2pError): void {
    if (this.#closed || this.#failed) return;
    this.#failed = error;
    this.#cancelHandshakeTimeout?.();
    this.#cancelHandshakeTimeout = null;
    this.#options.onFailure(error);
  }
}

