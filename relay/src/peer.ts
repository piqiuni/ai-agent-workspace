import { WebSocket } from "ws";
import { P2P_SIGNALING_MAX_FRAME_BYTES } from "./p2p/constants.js";
import { RelayCloseCode } from "./router.js";

export interface RelayPeerLimits {
  readonly maxFrameBytes: number;
  readonly maxQueuedBytes: number;
  readonly maxQueuedFrames: number;
}

export type RelayQueueResult =
  | "queued"
  | "closed"
  | "slow_consumer"
  | "too_large"
  | "invalid";

export interface RelaySocketLike {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(
    data: Buffer,
    options: { binary: true },
    callback: (error?: Error) => void,
  ): void;
  close(code: number, reason?: string): void;
  terminate(): void;
}

function safeCloseReason(reason: string): string {
  return reason.replace(/[^\x20-\x7e]/g, " ").slice(0, 120);
}

/**
 * Owns the send queue window for one authenticated relay peer. A slow peer is
 * disconnected instead of allowing unbounded memory or blocking other routes.
 */
export class BoundedWebSocketPeer {
  readonly id: string;
  readonly #socket: RelaySocketLike;
  readonly #limits: RelayPeerLimits;
  #queuedBytes = 0;
  #queuedFrames = 0;
  #accepting = true;
  #terminated = false;

  constructor(id: string, socket: RelaySocketLike, limits: RelayPeerLimits) {
    if (!id) throw new TypeError("peer id is required");
    if (!Number.isSafeInteger(limits.maxFrameBytes) || limits.maxFrameBytes < 1) {
      throw new RangeError("maxFrameBytes must be a positive integer");
    }
    if (!Number.isSafeInteger(limits.maxQueuedBytes) || limits.maxQueuedBytes < 1) {
      throw new RangeError("maxQueuedBytes must be a positive integer");
    }
    if (!Number.isSafeInteger(limits.maxQueuedFrames) || limits.maxQueuedFrames < 1) {
      throw new RangeError("maxQueuedFrames must be a positive integer");
    }
    this.id = id;
    this.#socket = socket;
    this.#limits = limits;
  }

  isOpen(): boolean {
    return this.#accepting && !this.#terminated && this.#socket.readyState === WebSocket.OPEN;
  }

  bufferedBytes(): number {
    return Math.max(this.#queuedBytes, this.#socket.bufferedAmount);
  }

  sendAccepted(frame: Buffer): boolean {
    if (!this.isOpen()) return false;
    try {
      this.#socket.send(frame, { binary: true }, (error) => {
        if (error) this.close(RelayCloseCode.InternalError, "send_failed");
      });
      return true;
    } catch {
      this.close(RelayCloseCode.InternalError, "send_failed");
      return false;
    }
  }

  sendData(frame: Buffer): RelayQueueResult {
    return this.#send(frame, this.#limits.maxFrameBytes);
  }

  sendSignalingData(frame: Buffer): RelayQueueResult {
    return this.#send(
      frame,
      Math.max(this.#limits.maxFrameBytes, P2P_SIGNALING_MAX_FRAME_BYTES),
    );
  }

  #send(frame: Buffer, maxFrameBytes: number): RelayQueueResult {
    if (!this.isOpen()) return "closed";
    if (frame.byteLength === 0) return "invalid";
    if (frame.byteLength > maxFrameBytes) {
      this.close(RelayCloseCode.MessageTooLarge, "frame_too_large");
      return "too_large";
    }

    const projectedBytes = Math.max(this.#queuedBytes, this.#socket.bufferedAmount) + frame.byteLength;
    if (
      projectedBytes > this.#limits.maxQueuedBytes ||
      this.#queuedFrames >= this.#limits.maxQueuedFrames
    ) {
      this.#markSlowConsumer();
      return "slow_consumer";
    }

    this.#queuedBytes += frame.byteLength;
    this.#queuedFrames += 1;
    try {
      this.#socket.send(frame, { binary: true }, (error) => {
        this.#queuedBytes = Math.max(0, this.#queuedBytes - frame.byteLength);
        this.#queuedFrames = Math.max(0, this.#queuedFrames - 1);
        if (error) this.close(RelayCloseCode.InternalError, "send_failed");
      });
      return "queued";
    } catch {
      this.#queuedBytes = Math.max(0, this.#queuedBytes - frame.byteLength);
      this.#queuedFrames = Math.max(0, this.#queuedFrames - 1);
      this.close(RelayCloseCode.InternalError, "send_failed");
      return "closed";
    }
  }

  close(code: number, reason: string): void {
    if (!this.#accepting) return;
    this.#accepting = false;
    if (this.#socket.readyState === WebSocket.CLOSED) return;
    try {
      this.#socket.close(code, safeCloseReason(reason));
    } catch {
      this.terminate();
    }
  }

  terminate(): void {
    if (this.#terminated) return;
    this.#accepting = false;
    this.#terminated = true;
    try {
      this.#socket.terminate();
    } catch {
      /* already closed */
    }
  }

  #markSlowConsumer(): void {
    this.#accepting = false;
    try {
      this.#socket.close(RelayCloseCode.SlowConsumer, "slow_consumer");
    } catch {
      this.terminate();
    }
  }
}
