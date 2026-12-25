import dns from "node:dns/promises";
import net from "node:net";
import { classifyIpAddress } from "../modelGateway/urlPolicy.js";
import { VoiceError } from "./types.js";

const CONTROL_OR_SPACE_RE = /[\u0000-\u0020\u007f]/;
const METADATA_HOSTNAMES = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.google.com",
  "instance-data",
  "instance-data.ec2.internal",
]);
const PRIVATE_DNS_SUFFIXES = [
  ".internal",
  ".lan",
  ".local",
  ".home",
  ".home.arpa",
  ".corp",
  ".intranet",
];

export type TtsDnsLookupFn = (
  hostname: string,
) => Promise<Array<{ address: string }>>;

export function isVoiceLoopbackHostname(hostname: string): boolean {
  const bare = hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (bare === "localhost") return true;
  return classifyIpAddress(bare) === "loopback";
}

function blocked(message: string): never {
  throw new VoiceError(400, "blocked_tts_url", message);
}

/**
 * Validates a user-configured TTS API base URL against SSRF rules:
 * - Only http/https schemes; embedded credentials and control chars rejected.
 * - Metadata hostnames and private/local DNS suffixes always rejected.
 * - Loopback hosts require explicit `allowLoopbackEndpoint === true`.
 * - Non-loopback hosts must use `https:` and cannot target private/reserved IPs.
 */
export function assertSafeTtsBaseUrl(
  rawUrl: string,
  allowLoopbackEndpoint: boolean,
): URL {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  if (!trimmed || trimmed.length > 2_048 || CONTROL_OR_SPACE_RE.test(trimmed)) {
    blocked("ttsApiBaseUrl is invalid");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new VoiceError(400, "invalid_tts_url", "ttsApiBaseUrl must be a valid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    blocked("ttsApiBaseUrl protocol must be http or https");
  }
  if (parsed.username || parsed.password) {
    blocked("ttsApiBaseUrl cannot embed credentials");
  }
  if (parsed.search || parsed.hash) {
    blocked("ttsApiBaseUrl cannot contain query strings or fragments");
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (!host) {
    blocked("ttsApiBaseUrl must specify a hostname");
  }
  if (
    METADATA_HOSTNAMES.has(host) ||
    PRIVATE_DNS_SUFFIXES.some((suffix) => host.endsWith(suffix))
  ) {
    blocked("Blocked TTS endpoint targeting private or metadata hostname");
  }

  const loopback = isVoiceLoopbackHostname(host);
  if (loopback) {
    if (!allowLoopbackEndpoint) {
      blocked("Loopback TTS endpoints require explicit opt-in");
    }
    return parsed;
  }

  if (parsed.protocol !== "https:") {
    blocked("Non-loopback TTS endpoints must use HTTPS");
  }

  if (net.isIP(host) !== 0) {
    const scope = classifyIpAddress(host);
    if (scope !== "public") {
      blocked("Blocked TTS endpoint targeting non-public IP address");
    }
  }

  return parsed;
}

/**
 * Resolves DNS for a TTS target URL right before dialing and verifies every
 * returned IP address conforms to the endpoint policy (blocking DNS rebinding
 * to private, link-local, metadata, or disallowed loopback addresses).
 */
export async function assertResolvedTtsAddresses(
  target: URL,
  allowLoopbackEndpoint: boolean,
  lookupFn?: TtsDnsLookupFn,
): Promise<string[]> {
  const host = target.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (net.isIP(host) !== 0) {
    const scope = classifyIpAddress(host);
    if (allowLoopbackEndpoint && scope === "loopback") return [host];
    if (scope === "public") return [host];
    blocked("Blocked TTS endpoint targeting non-public IP address");
  }

  const resolver: TtsDnsLookupFn =
    lookupFn ??
    (async (hostname) =>
      dns.lookup(hostname, { all: true, verbatim: true }));

  let records: Array<{ address: string }>;
  try {
    records = await resolver(host);
  } catch {
    throw new VoiceError(502, "tts_dns_failed", "Could not resolve TTS endpoint hostname");
  }

  if (!Array.isArray(records) || records.length === 0) {
    blocked("TTS endpoint hostname resolved to no addresses");
  }

  const expectLoopback = allowLoopbackEndpoint && host === "localhost";
  const verified: string[] = [];
  for (const record of records) {
    const addr = String(record?.address ?? "").trim();
    const scope = classifyIpAddress(addr);
    const allowed = expectLoopback ? scope === "loopback" : scope === "public";
    if (!allowed) {
      blocked("TTS endpoint hostname resolved to a disallowed IP address");
    }
    verified.push(addr);
  }
  return verified;
}
