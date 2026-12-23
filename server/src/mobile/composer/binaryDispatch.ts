import {
  BINARY_TRANSFER_FRAME_HEADER_BYTES,
  parseStrictJson,
  type LengthPrefixedMessageDecoder,
} from "@sovrel/mobile-contracts";

import type { MobileProtocolConnection } from "../protocol/connection.js";

export interface MobileBinaryCapableConnection {
  receive(input: unknown): Promise<void>;
  receiveBinary?(frame: Uint8Array): Promise<void>;
}

export function isBinaryTransferPlaintext(payload: Uint8Array): boolean {
  return (
    payload.byteLength >= BINARY_TRANSFER_FRAME_HEADER_BYTES &&
    payload[0] === 1 &&
    (payload[1] === 1 || payload[1] === 2)
  );
}

/**
 * The only bridge from transport plaintext into the mobile protocol for binary
 * frames. It never passes arbitrary bytes through: receiveBinary validates the
 * ADR 0038 header and dispatches to the registered attachment transfer handler.
 */
export async function dispatchMobileProtocolBinary(input: {
  readonly connection: MobileBinaryCapableConnection;
  readonly frame: Uint8Array;
  readonly acceptBinary?: () => void | Promise<void>;
}): Promise<void> {
  if (!isBinaryTransferPlaintext(input.frame)) {
    throw new Error("mobile_binary_frame_invalid");
  }
  await input.acceptBinary?.();
  if (typeof input.connection.receiveBinary !== "function") {
    throw new Error("mobile_binary_receive_unavailable");
  }
  await input.connection.receiveBinary(input.frame);
}

export async function dispatchMobileProtocolPlaintext(input: {
  readonly connection:
    | MobileProtocolConnection
    | MobileBinaryCapableConnection;
  readonly decoder: LengthPrefixedMessageDecoder;
  readonly plaintext: Uint8Array;
  readonly maxBinaryFrameBytes?: number;
  readonly acceptBinary?: () => void | Promise<void>;
  readonly acceptJson?: (message: Record<string, unknown>) => void | Promise<void>;
}): Promise<"binary" | "json"> {
  if (isBinaryTransferPlaintext(input.plaintext)) {
    if (
      input.maxBinaryFrameBytes !== undefined &&
      input.plaintext.byteLength >
        BINARY_TRANSFER_FRAME_HEADER_BYTES + input.maxBinaryFrameBytes
    ) {
      throw new Error("mobile_binary_frame_too_large");
    }
    await dispatchMobileProtocolBinary({
      connection: input.connection,
      frame: input.plaintext,
      ...(input.acceptBinary ? { acceptBinary: input.acceptBinary } : {}),
    });
    return "binary";
  }
  for (const payload of input.decoder.push(input.plaintext)) {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(payload);
    const message = parseStrictJson(text);
    if (typeof message !== "object" || message === null || Array.isArray(message)) {
      throw new Error("mobile_protocol_message_invalid");
    }
    const record = message as Record<string, unknown>;
    if (input.acceptJson) await input.acceptJson(record);
    else await input.connection.receive(record);
  }
  return "json";
}

export function validateP2pJsonLogicalFrame(
  decoder: LengthPrefixedMessageDecoder,
  logicalMessage: Uint8Array,
): Record<string, unknown> {
  const frames = decoder.push(logicalMessage);
  decoder.finish();
  if (frames.length !== 1) {
    throw new Error("one logical P2P message must contain one protocol frame");
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(frames[0]);
  const parsed = parseStrictJson(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("P2P logical JSON message must be an object");
  }
  return parsed as Record<string, unknown>;
}
