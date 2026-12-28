import dns from "node:dns";
import net from "node:net";
import { ModelGatewayError } from "../modelGateway/errors.js";
import type { ModelNetworkClass } from "../modelGateway/types.js";
import {
  assertResolvedAddressesForNetworkClass,
  canonicalizeModelBaseUrl,
  classifyIpAddress,
  type CanonicalModelBaseUrl,
} from "../modelGateway/urlPolicy.js";
import { ProviderAccountError } from "./types.js";

export type RelayLookupFn = (hostname: string) => Promise<string[]>;

export const DISCOVER_TIMEOUT_MS = 6_000;
export const DISCOVER_MAX_BYTES = 256 * 1024;
export const MAX_DISCOVERED_MODELS = 200;

const PRIVATE_DNS_SUFFIXES = [
  ".internal",
  ".lan",
  ".local",
  ".home",
  ".home.arpa",
  ".corp",
  ".intranet",
];

function wrapUrlError(error: unknown): never {
  if (error instanceof ProviderAccountError) throw error;
  if (error instanceof ModelGatewayError) {
    throw new ProviderAccountError(error.status, error.code, error.message);
  }
  throw new ProviderAccountError(400, "invalid_base_url", "Relay base URL is invalid");
}

function isPrivateDnsSuffix(hostname: string): boolean {
  return PRIVATE_DNS_SUFFIXES.some(
    (suffix) => hostname === suffix.slice(1) || hostname.endsWith(suffix),
  );
}

/** Auto-classify a candidate URL into loopback, owner-private, or public-https. */
export function classifyRelayNetworkClass(rawUrl: string): ModelNetworkClass {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new ProviderAccountError(400, "invalid_base_url", "Relay base URL is not a valid URL");
  }
  let hostname = parsed.hostname.toLowerCase();
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    hostname = hostname.slice(1, -1);
  } else {
    hostname = hostname.replace(/\.$/, "");
  }
  if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1") {
    return "loopback";
  }
  if (net.isIP(hostname)) {
    const scope = classifyIpAddress(hostname);
    if (scope === "loopback") return "loopback";
    if (scope === "private") return "owner-private";
    if (scope === "blocked" || scope === "invalid") {
      throw new ProviderAccountError(
        400,
        "unsafe_base_url",
        "Base URL uses a blocked or reserved address",
      );
    }
    return "public-https";
  }
  if (isPrivateDnsSuffix(hostname)) {
    return "owner-private";
  }
  return "public-https";
}

/**
 * Validate and canonicalize a relay URL reusing modelGateway's strict URL policy.
 * Rejects metadata hosts, link-local, 0.0.0.0, multicast, userinfo, query, fragment,
 * traversal segments, and non-HTTPS public URLs.
 */
export function validateAndClassifyRelayUrl(
  raw: unknown,
  explicitNetworkClass?: ModelNetworkClass,
): CanonicalModelBaseUrl {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new ProviderAccountError(400, "invalid_base_url", "Please provide a valid relay base URL");
  }
  const trimmed = raw.trim();
  const networkClass = explicitNetworkClass ?? classifyRelayNetworkClass(trimmed);
  try {
    const canonical = canonicalizeModelBaseUrl(trimmed, networkClass);
    return canonical;
  } catch (error) {
    wrapUrlError(error);
  }
}

export function normalizeRelayRootUrl(
  raw: unknown,
  explicitNetworkClass?: ModelNetworkClass,
): string {
  const canonical = validateAndClassifyRelayUrl(raw, explicitNetworkClass);
  return canonical.baseUrl.replace(/\/v1$/i, "").replace(/\/+$/, "");
}

export function normalizeRelayCodexUrl(raw: unknown): string {
  return `${normalizeRelayRootUrl(raw)}/v1`;
}

export function normalizeRelayClaudeUrl(raw: unknown): string {
  return normalizeRelayRootUrl(raw);
}

export function normalizeRelayAgyUrl(raw: unknown): string {
  return normalizeRelayRootUrl(raw);
}

async function defaultDnsLookup(hostname: string): Promise<string[]> {
  const records = await dns.promises.lookup(hostname, { all: true });
  return records.map((rec) => rec.address);
}

export async function assertRelayHostAllowed(
  canonical: CanonicalModelBaseUrl,
  lookupFn?: RelayLookupFn,
): Promise<void> {
  if (!canonical.requiresRuntimeDnsVerification && !lookupFn) return;
  const resolve = lookupFn ?? defaultDnsLookup;
  let addresses: string[];
  try {
    addresses = await resolve(canonical.hostname);
  } catch {
    throw new ProviderAccountError(
      400,
      "unsafe_base_url",
      "Relay hostname could not be resolved safely",
    );
  }
  try {
    assertResolvedAddressesForNetworkClass(canonical.networkClass, addresses);
  } catch (error) {
    wrapUrlError(error);
  }
}

export function assertRelayPathUrlSafe(
  rawPathUrl: string,
  explicitNetworkClass?: ModelNetworkClass,
): CanonicalModelBaseUrl {
  return validateAndClassifyRelayUrl(rawPathUrl, explicitNetworkClass);
}

export async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`response exceeded ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

function sanitizeDiscoveredModels(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") return [];
  const rec = payload as Record<string, unknown>;
  const list = Array.isArray(rec.data)
    ? rec.data
    : Array.isArray(rec.models)
      ? rec.models
      : [];
  const out = new Set<string>();
  for (const item of list) {
    let rawId = "";
    if (typeof item === "string") rawId = item;
    else if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      if (typeof obj.id === "string") rawId = obj.id;
      else if (typeof obj.name === "string") rawId = obj.name.replace(/^models\//, "");
    }
    const clean = rawId.trim();
    if (!clean || clean.length > 128 || /[\u0000-\u001f\u007f]/.test(clean)) continue;
    out.add(clean);
    if (out.size >= MAX_DISCOVERED_MODELS) break;
  }
  return [...out].sort((a, b) => a.localeCompare(b));
}

export async function fetchRelayModelsSafe(input: {
  modelsUrl: string;
  apiKey: string;
  networkClass?: ModelNetworkClass;
  fetchFn?: typeof fetch;
  lookupFn?: RelayLookupFn;
  timeoutMs?: number;
  maxBytes?: number;
}): Promise<{ ok: boolean; models: string[]; error: string | null }> {
  const canonical = validateAndClassifyRelayUrl(input.modelsUrl, input.networkClass);
  const usingDefaultFetch = input.fetchFn === undefined;
  if (usingDefaultFetch || input.lookupFn !== undefined) {
    await assertRelayHostAllowed(canonical, input.lookupFn);
  }

  const fetchFn = input.fetchFn ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = input.timeoutMs ?? DISCOVER_TIMEOUT_MS;
  const maxBytes = input.maxBytes ?? DISCOVER_MAX_BYTES;
  try {
    const response = await fetchFn(canonical.baseUrl, {
      method: "GET",
      redirect: "error",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${input.apiKey}`,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      return { ok: false, models: [], error: `HTTP ${response.status}` };
    }
    const bodyText = await readBoundedText(response, maxBytes);
    const payload = JSON.parse(bodyText) as unknown;
    return { ok: true, models: sanitizeDiscoveredModels(payload), error: null };
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "request failed";
    return {
      ok: false,
      models: [],
      error: message.replaceAll(input.apiKey, "***").slice(0, 160),
    };
  }
}
