import {
  canonicalPublicBundleJson,
  type DevicePublicBundle,
} from "../../deviceTranscript.js";
import { canonicalMobileGrantsJson } from "./capabilities.js";
import type { MobileGrant } from "./types.js";

export const MOBILE_PAIRING_TRANSCRIPT_DOMAIN =
  "ai-agent-workspace/mobile-pairing/v1\0";
export const MOBILE_PAIRING_TRANSCRIPT_KIND = "mobile-device-pairing-redeem";

function u8(value: number): Buffer {
  const buffer = Buffer.alloc(1);
  buffer.writeUInt8(value, 0);
  return buffer;
}

function u32(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value, 0);
  return buffer;
}

function u64(value: number): Buffer {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("mobile pairing transcript integer is out of range");
  }
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(value), 0);
  return buffer;
}

function field(id: number, value: string | Buffer): Buffer {
  const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : value;
  return Buffer.concat([u8(id), u32(bytes.length), bytes]);
}

export interface MobilePairingTranscriptInput {
  gatewayId: string;
  gatewayFingerprint: string;
  intentId: string;
  pairingCodeHash: string;
  deviceBundle: DevicePublicBundle;
  deviceFingerprint: string;
  grants: readonly MobileGrant[];
  nonce: string;
  issuedAt: number;
}

/**
 * The field order is frozen for the mobile pairing domain. It is intentionally
 * distinct from ADR 0016's SecretBundle pairing transcript.
 */
export function buildMobilePairingTranscript(input: MobilePairingTranscriptInput): Buffer {
  const fields = [
    field(1, MOBILE_PAIRING_TRANSCRIPT_KIND),
    field(2, input.gatewayId),
    field(3, input.gatewayFingerprint),
    field(4, input.intentId),
    field(5, input.pairingCodeHash),
    field(6, input.deviceBundle.deviceId),
    field(7, input.deviceFingerprint),
    field(8, canonicalPublicBundleJson(input.deviceBundle)),
    field(9, canonicalMobileGrantsJson(input.grants)),
    field(10, input.nonce),
    field(11, u64(input.issuedAt)),
  ];
  return Buffer.concat([
    Buffer.from(MOBILE_PAIRING_TRANSCRIPT_DOMAIN, "utf8"),
    u32(fields.length),
    ...fields,
  ]);
}
