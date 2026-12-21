import type { IncomingHttpHeaders } from "node:http";
import { isIP } from "node:net";

export type TrustedProxyClientIpHeader = "x-forwarded-for" | "cf-connecting-ip";

export type RelayClientAddressPolicy =
  | { readonly mode: "direct" }
  | {
      readonly mode: "trusted-loopback-proxy";
      readonly header: TrustedProxyClientIpHeader;
    };

export type RelayClientAddressResolver = (
  socketRemoteAddress: string | null,
  headers: IncomingHttpHeaders,
) => string | null;

function normalizeIpLiteral(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128 || isIP(trimmed) === 0) return null;
  const lowered = trimmed.toLowerCase();
  if (lowered.startsWith("::ffff:") && isIP(lowered.slice(7)) === 4) {
    return lowered.slice(7);
  }
  return lowered;
}

function isLoopbackPeer(value: string | null): boolean {
  const normalized = value === null ? null : normalizeIpLiteral(value);
  return normalized === "127.0.0.1" || normalized === "::1";
}

/**
 * Header values are trusted only from an explicitly configured reverse proxy
 * connected over loopback. A single strict IP literal avoids ambiguous
 * client-controlled X-Forwarded-For chains.
 */
export function createRelayClientAddressResolver(
  policy: RelayClientAddressPolicy,
): RelayClientAddressResolver {
  if (policy.mode === "direct") {
    return (socketRemoteAddress) => socketRemoteAddress;
  }
  const headerName = policy.header;
  return (socketRemoteAddress, headers) => {
    if (!isLoopbackPeer(socketRemoteAddress)) return socketRemoteAddress;
    const value = headers[headerName];
    if (typeof value !== "string" || value.includes(",")) return socketRemoteAddress;
    return normalizeIpLiteral(value) ?? socketRemoteAddress;
  };
}
