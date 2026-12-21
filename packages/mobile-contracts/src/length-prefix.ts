import { HARD_PROTOCOL_LIMITS } from "./limits.js";

export const LENGTH_PREFIX_BYTES = 4;

export type LengthPrefixedMessageErrorCode =
  | "invalid_options"
  | "invalid_payload"
  | "invalid_chunk"
  | "message_too_large"
  | "truncated_message"
  | "decoder_finished";

export class LengthPrefixedMessageError extends Error {
  readonly code: LengthPrefixedMessageErrorCode;

  constructor(code: LengthPrefixedMessageErrorCode, message?: string) {
    super(message ?? code);
    this.name = "LengthPrefixedMessageError";
    this.code = code;
  }
}

function resolveMaxMessageBytes(value: number | undefined): number {
  const resolved = value ?? HARD_PROTOCOL_LIMITS.maxControlBytes;
  if (!Number.isSafeInteger(resolved) || resolved < 1 || resolved > HARD_PROTOCOL_LIMITS.maxControlBytes) {
    throw new LengthPrefixedMessageError(
      "invalid_options",
      "maxMessageBytes must be between 1 and the protocol hard limit",
    );
  }
  return resolved;
}

export function encodeLengthPrefixedMessage(
  payload: Uint8Array,
  maxMessageBytes = HARD_PROTOCOL_LIMITS.maxControlBytes,
): Uint8Array {
  const limit = resolveMaxMessageBytes(maxMessageBytes);
  if (!(payload instanceof Uint8Array)) {
    throw new LengthPrefixedMessageError("invalid_payload", "payload must be a Uint8Array");
  }
  if (payload.length > limit) {
    throw new LengthPrefixedMessageError("message_too_large");
  }
  const output = new Uint8Array(LENGTH_PREFIX_BYTES + payload.length);
  const length = payload.length;
  output[0] = (length >>> 24) & 0xff;
  output[1] = (length >>> 16) & 0xff;
  output[2] = (length >>> 8) & 0xff;
  output[3] = length & 0xff;
  output.set(payload, LENGTH_PREFIX_BYTES);
  return output;
}

function concat(left: Uint8Array, right: Uint8Array): Uint8Array {
  if (left.length === 0) return right.slice();
  const result = new Uint8Array(left.length + right.length);
  result.set(left, 0);
  result.set(right, left.length);
  return result;
}

function readLength(bytes: Uint8Array): number {
  return (
    ((bytes[0] ?? 0) * 0x1000000) +
    ((bytes[1] ?? 0) << 16) +
    ((bytes[2] ?? 0) << 8) +
    (bytes[3] ?? 0)
  );
}

/**
 * Incremental decoder for the u32be length-prefixed byte-stream adapter.
 * A chunk may contain zero, one, or several complete messages and may split
 * a message at any byte boundary.
 */
export class LengthPrefixedMessageDecoder {
  readonly #maxMessageBytes: number;
  #buffer: Uint8Array = new Uint8Array(0);
  #finished = false;

  constructor(maxMessageBytes = HARD_PROTOCOL_LIMITS.maxControlBytes) {
    this.#maxMessageBytes = resolveMaxMessageBytes(maxMessageBytes);
  }

  get bufferedBytes(): number {
    return this.#buffer.length;
  }

  push(chunk: Uint8Array): Uint8Array[] {
    if (this.#finished) {
      throw new LengthPrefixedMessageError("decoder_finished");
    }
    if (!(chunk instanceof Uint8Array)) {
      throw new LengthPrefixedMessageError("invalid_chunk", "chunk must be a Uint8Array");
    }
    if (chunk.length > this.#maxMessageBytes + LENGTH_PREFIX_BYTES) {
      throw new LengthPrefixedMessageError("invalid_chunk", "Chunk exceeds one bounded protocol frame");
    }
    this.#buffer = concat(this.#buffer, chunk);
    const messages: Uint8Array[] = [];

    while (this.#buffer.length >= LENGTH_PREFIX_BYTES) {
      const length = readLength(this.#buffer);
      if (length > this.#maxMessageBytes) {
        throw new LengthPrefixedMessageError("message_too_large");
      }
      const total = LENGTH_PREFIX_BYTES + length;
      if (this.#buffer.length < total) break;
      messages.push(this.#buffer.slice(LENGTH_PREFIX_BYTES, total));
      this.#buffer = this.#buffer.slice(total);
    }
    return messages;
  }

  finish(): void {
    if (this.#finished) return;
    if (this.#buffer.length !== 0) {
      throw new LengthPrefixedMessageError("truncated_message");
    }
    this.#finished = true;
  }
}
