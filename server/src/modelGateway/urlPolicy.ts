import net from "node:net";
import { ModelGatewayError } from "./errors.js";
import type { ModelAuthMode, ModelNetworkClass, ModelProtocol } from "./types.js";

const MAX_BASE_URL_LENGTH = 2_048;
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
const LOOPBACK_LITERAL_HOSTS = new Set(["127.0.0.1", "::1"]);
const ID_RE = /^[^\u0000-\u001f\u007f]{1,256}$/;

export type IpScope = "public" | "private" | "loopback" | "blocked" | "invalid";

export interface CanonicalModelBaseUrl {
  baseUrl: string;
  origin: string;
  hostname: string;
  scheme: "http" | "https";
  networkClass: ModelNetworkClass;
  requiresRuntimeDnsVerification: boolean;
}

function unsafe(message = "Base URL violates the endpoint network policy"): never {
  throw new ModelGatewayError(400, "unsafe_base_url", message);
}

function invalid(message = "Base URL is invalid"): never {
  throw new ModelGatewayError(400, "invalid_base_url", message);
}

function parseIpv4Loose(address: string): [number, number, number, number] | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => Number(part));
  if (
    octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255) ||
    parts.some((part) => !/^(?:0|[1-9]\d{0,2})$/.test(part))
  ) {
    return null;
  }
  return octets as [number, number, number, number];
}

function classifyIpv4(octets: [number, number, number, number]): Exclude<IpScope, "invalid"> {
  const [a, b, c] = octets;
  if (a === 0 || a >= 224 || a === 255) return "blocked";
  if (a === 127) return "loopback";
  if (a === 10) return "private";
  if (a === 172 && b >= 16 && b <= 31) return "private";
  if (a === 192 && b === 168) return "private";
  if (a === 100 && b >= 64 && b <= 127) return "private";
  if (a === 169 && b === 254) return "blocked";
  if (
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    (a === 192 && b === 88 && c === 99)
  ) {
    return "blocked";
  }
  return "public";
}

function parseIpv4SuffixToWords(address: string): string | null {
  const lastColon = address.lastIndexOf(":");
  if (lastColon < 0) return null;
  const suffix = address.slice(lastColon + 1);
  if (!suffix.includes(".")) return address;
  const ipv4 = parseIpv4Loose(suffix);
  if (!ipv4) return null;
  const high = ((ipv4[0] << 8) | ipv4[1]).toString(16);
  const low = ((ipv4[2] << 8) | ipv4[3]).toString(16);
  return `${address.slice(0, lastColon + 1)}${high}:${low}`;
}

function parseIpv6(address: string): Uint8Array | null {
  let input = address.toLowerCase();
  if (input.startsWith("[") && input.endsWith("]")) input = input.slice(1, -1);
  if (!input || input.includes("%") || net.isIPv6(input) !== true) return null;
  input = parseIpv4SuffixToWords(input) ?? "";
  if (!input) return null;

  const doubleColon = input.split("::");
  if (doubleColon.length > 2) return null;
  const head = doubleColon[0] ? doubleColon[0].split(":") : [];
  const tail = doubleColon.length === 2 && doubleColon[1] ? doubleColon[1].split(":") : [];
  let words: string[];
  if (doubleColon.length === 1) {
    if (head.length !== 8) return null;
    words = head;
  } else {
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return null;
    words = [...head, ...Array.from({ length: missing }, () => "0"), ...tail];
  }
  const bytes = new Uint8Array(16);
  for (let index = 0; index < 8; index += 1) {
    const word = words[index]!;
    if (!/^[0-9a-f]{1,4}$/.test(word)) return null;
    const value = Number.parseInt(word, 16);
    bytes[index * 2] = (value >>> 8) & 0xff;
    bytes[index * 2 + 1] = value & 0xff;
  }
  return bytes;
}

function classifyIpv6Bytes(bytes: Uint8Array): Exclude<IpScope, "invalid"> {
  const allZeroPrefix = (length: number) =>
    Array.from({ length }, (_, index) => bytes[index]).every((value) => value === 0);
  if (allZeroPrefix(10) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return classifyIpv4([bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!]);
  }
  if (allZeroPrefix(16)) return "blocked";
  if (allZeroPrefix(15) && bytes[15] === 1) return "loopback";
  if ((bytes[0]! & 0xfe) === 0xfc) return "private";
  if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) === 0x80) return "blocked";
  if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) === 0xc0) return "blocked";
  if (bytes[0] === 0xff) return "blocked";
  if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b) {
    return "blocked"; // NAT64 can encode private IPv4 and must not bypass the policy.
  }
  const isGlobalUnicast = (bytes[0]! & 0xe0) === 0x20;
  if (!isGlobalUnicast) return "blocked";
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) {
    return "blocked";
  }
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return "blocked"; // 6to4 embeds IPv4.
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x00) {
    return "blocked"; // Teredo.
  }
  if (
    bytes[0] === 0x20 &&
    bytes[1] === 0x01 &&
    bytes[2] === 0x00 &&
    (bytes[3] === 0x00 ||
      bytes[3] === 0x02 ||
      (bytes[3]! >= 0x10 && bytes[3]! <= 0x2f))
  ) {
    return "blocked";
  }
  return "public";
}

export function classifyIpAddress(rawAddress: string): IpScope {
  if (typeof rawAddress !== "string" || CONTROL_OR_SPACE_RE.test(rawAddress)) return "invalid";
  const address = rawAddress.trim();
  const ipVersion = net.isIP(address);
  if (ipVersion === 4) {
    const octets = parseIpv4Loose(address);
    return octets ? classifyIpv4(octets) : "invalid";
  }
  if (ipVersion === 6) {
    const bytes = parseIpv6(address);
    return bytes ? classifyIpv6Bytes(bytes) : "invalid";
  }
  return "invalid";
}

/**
 * Runtime guard for the addresses returned by DNS for an owner-configured URL.
 * Call it for every connect because the DNS answer can change after creation.
 */
export function assertResolvedAddressesForNetworkClass(
  networkClass: ModelNetworkClass,
  addresses: readonly string[],
): void {
  if (!Array.isArray(addresses) || addresses.length === 0) {
    unsafe("Endpoint DNS did not resolve to a permitted address");
  }
  for (const address of addresses) {
    const scope = classifyIpAddress(address);
    const permitted =
      (networkClass === "loopback" && scope === "loopback") ||
      (networkClass === "owner-private" && scope === "private") ||
      (networkClass === "public-https" && scope === "public");
    if (!permitted) {
      unsafe("Resolved address is outside the declared endpoint network class");
    }
  }
}

export function assertProtocolAuthCompatibility(
  protocol: ModelProtocol,
  authMode: ModelAuthMode,
  networkClass: ModelNetworkClass,
): void {
  const expected: Record<ModelProtocol, Exclude<ModelAuthMode, "none">> = {
    "openai-compatible-chat": "bearer",
    "openai-responses": "bearer",
    "anthropic-messages": "anthropic-api-key",
    "gemini-generate-content": "gemini-api-key",
  };
  if (networkClass === "public-https" && authMode === "none") {
    throw new ModelGatewayError(
      400,
      "protocol_auth_mismatch",
      "Public model endpoints require authentication",
    );
  }
  if (authMode !== "none" && authMode !== expected[protocol]) {
    throw new ModelGatewayError(
      400,
      "protocol_auth_mismatch",
      "Authentication mode does not match the model protocol",
    );
  }
}

function validateHostnameLabel(hostname: string): void {
  if (hostname.length > 253) unsafe("Base URL hostname is too long");
  const labels = hostname.split(".");
  if (labels.some((label) => label.length < 1 || label.length > 63)) {
    invalid("Base URL hostname is invalid");
  }
  if (
    labels.some(
      (label) =>
        label.startsWith("-") ||
        label.endsWith("-") ||
        !/^[a-z0-9_-]+$/.test(label),
    )
  ) {
    invalid("Base URL hostname is invalid");
  }
}

function validateRawPath(rawPath: string): void {
  if (
    /%(?:0[0-9a-f]|1[0-9a-f]|7f|2e|2f|5c)/i.test(rawPath) ||
    /%(?![0-9a-f]{2})/i.test(rawPath)
  ) {
    unsafe("Base URL path contains a forbidden encoded segment");
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    invalid("Base URL path encoding is invalid");
  }
  if (CONTROL_OR_SPACE_RE.test(decoded) || /[\\?#]/.test(decoded)) {
    unsafe("Base URL path contains forbidden characters");
  }
  let trimmed = rawPath;
  if (trimmed.endsWith("/")) trimmed = trimmed.slice(0, -1);
  if (!trimmed) return;
  if (!trimmed.startsWith("/") || trimmed.includes("//")) {
    invalid("Base URL path must be normalized");
  }
  const segments = trimmed.slice(1).split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    unsafe("Base URL path contains traversal segments");
  }
}

function isPrivateDnsName(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    PRIVATE_DNS_SUFFIXES.some(
      (suffix) => hostname === suffix.slice(1) || hostname.endsWith(suffix),
    )
  );
}

export function canonicalizeModelBaseUrl(
  rawValue: unknown,
  networkClass: ModelNetworkClass,
): CanonicalModelBaseUrl {
  if (typeof rawValue !== "string") invalid("Base URL must be text");
  const raw = rawValue.trim();
  if (!raw || raw.length > MAX_BASE_URL_LENGTH) invalid();
  if (CONTROL_OR_SPACE_RE.test(raw) || raw.includes("\\")) {
    unsafe("Base URL contains forbidden characters");
  }
  if (raw.includes("?") || raw.includes("#")) {
    unsafe("Base URL cannot contain query parameters or fragments");
  }
  const schemeMatch = /^(https?):\/\/([^/]+)(\/.*)?$/i.exec(raw);
  if (!schemeMatch) invalid();
  const authority = schemeMatch[2]!;
  if (authority.includes("@") || authority === "") {
    unsafe("Base URL cannot contain embedded credentials");
  }
  const rawPath = schemeMatch[3] ?? "";
  validateRawPath(rawPath);

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    invalid();
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    unsafe();
  }
  if (parsed.port === "0") invalid("Base URL port is invalid");

  let hostname = parsed.hostname.toLowerCase();
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    hostname = hostname.slice(1, -1);
  } else {
    hostname = hostname.replace(/\.$/, "");
  }
  if (!hostname || METADATA_HOSTNAMES.has(hostname)) {
    unsafe("Cloud metadata and special hostnames are forbidden");
  }

  const ipVersion = net.isIP(hostname);
  const ipScope = ipVersion ? classifyIpAddress(hostname) : "invalid";
  if (ipVersion && (ipScope === "invalid" || ipScope === "blocked")) {
    unsafe("Base URL uses a blocked or reserved address");
  }
  if (!ipVersion) {
    if (hostname === "localhost." || hostname === "localhost") {
      // handled as loopback below
    } else if (hostname.endsWith(".localhost")) {
      unsafe("Localhost aliases are forbidden");
    } else {
      validateHostnameLabel(hostname);
    }
  }

  let requiresRuntimeDnsVerification = false;
  if (networkClass === "loopback") {
    const allowed = hostname === "localhost" || LOOPBACK_LITERAL_HOSTS.has(hostname);
    if (!allowed) {
      throw new ModelGatewayError(
        400,
        "network_policy_mismatch",
        "Loopback endpoints must use localhost, 127.0.0.1, or ::1",
      );
    }
  } else if (networkClass === "owner-private") {
    if (ipVersion) {
      if (ipScope !== "private") {
        throw new ModelGatewayError(
          400,
          "network_policy_mismatch",
          "Owner-private endpoints require a private address",
        );
      }
    } else {
      if (hostname === "localhost" || hostname.endsWith(".localhost")) {
        throw new ModelGatewayError(
          400,
          "network_policy_mismatch",
          "Loopback names must use the loopback network class",
        );
      }
      if (isPrivateDnsName(hostname)) {
        // Explicitly declared local names still get runtime DNS verification.
      }
      requiresRuntimeDnsVerification = true;
    }
  } else {
    if (parsed.protocol !== "https:") {
      throw new ModelGatewayError(
        400,
        "network_policy_mismatch",
        "Public endpoints require HTTPS",
      );
    }
    if (ipVersion) {
      if (ipScope !== "public") {
        throw new ModelGatewayError(
          400,
          "network_policy_mismatch",
          "Public endpoints require a globally routable address",
        );
      }
    } else {
      if (isPrivateDnsName(hostname)) {
        throw new ModelGatewayError(
          400,
          "network_policy_mismatch",
          "Private DNS names cannot be used as public endpoints",
        );
      }
      requiresRuntimeDnsVerification = true;
    }
  }

  if (!ipVersion) parsed.hostname = hostname;
  let pathname = parsed.pathname;
  if (pathname !== "/") pathname = pathname.replace(/\/+$/, "");
  parsed.pathname = pathname || "/";
  let baseUrl = parsed.toString();
  if (baseUrl.endsWith("/")) baseUrl = baseUrl.slice(0, -1);

  return {
    baseUrl,
    origin: parsed.origin,
    hostname,
    scheme: parsed.protocol === "https:" ? "https" : "http",
    networkClass,
    requiresRuntimeDnsVerification,
  };
}

export function assertCredentialBindingIds(userId: string, endpointId: string): void {
  if (!ID_RE.test(userId) || !ID_RE.test(endpointId)) {
    throw new ModelGatewayError(400, "invalid_request", "Invalid credential binding identity");
  }
}
