import { createHmac } from "node:crypto";
import { PublicRelayError } from "./validation.js";

export type ControlReferenceDomain = "account" | "credential" | "device" | "route";

export interface ControlReferences {
  ip(remoteAddress: string | null): string;
  ref(domain: ControlReferenceDomain, value: string): string;
}

function normalizeRemoteAddress(remoteAddress: string | null): string {
  if (!remoteAddress) return "unknown";
  const trimmed = remoteAddress.trim().slice(0, 128);
  if (trimmed.startsWith("::ffff:") && trimmed.includes(".")) return trimmed.slice(7);
  return trimmed || "unknown";
}

export function uniqueControlId(
  generator: () => string,
  exists: (value: string) => boolean,
): string {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const value = generator();
    if (!exists(value)) return value;
  }
  throw new PublicRelayError("internal_error", "could not allocate a unique identifier");
}

export function createControlReferences(metadataKey: Buffer): ControlReferences {
  return Object.freeze({
    ip(remoteAddress: string | null): string {
      return createHmac("sha256", metadataKey)
        .update("sovrel-relay-ip-ref-v1\0", "utf8")
        .update(normalizeRemoteAddress(remoteAddress), "utf8")
        .digest("hex")
        .slice(0, 24);
    },
    ref(domain: ControlReferenceDomain, value: string): string {
      return createHmac("sha256", metadataKey)
        .update(`sovrel-relay-${domain}-ref-v1\0`, "utf8")
        .update(value, "utf8")
        .digest("hex")
        .slice(0, 16);
    },
  });
}
