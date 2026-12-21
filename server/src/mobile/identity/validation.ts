import crypto from "node:crypto";

import {
  canonicalJson,
  domainHash,
} from "./canonical.js";
import {
  MAX_PAIRING_CLOCK_SKEW_MS,
  MAX_ROUTE_DESCRIPTORS,
  MOBILE_GATEWAY_BUNDLE_VERSION,
  MOBILE_PAIRING_BOOTSTRAP_VERSION,
  type GatewayPublicBundle,
  type MobilePairingBootstrap,
  type MobileRoute,
} from "./types.js";

export const GATEWAY_FINGERPRINT_DOMAIN =
  "ai-agent-workspace/gateway-key-fingerprint/v1\0";
const MOBILE_PAIRING_CODE_DOMAIN = "ai-agent-workspace/mobile-pairing-code/v1\0";

const GATEWAY_ID_PATTERN =
  /^gw:v1:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INTENT_ID_PATTERN =
  /^mpi:v1:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const PAIRING_CODE_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;
const ROUTE_ID_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const HOST_FINGERPRINT_PATTERN = /^(?:SHA256:)?[A-Za-z0-9+/=_-]{32,128}$/;
const SSH_USER_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const HOST_PATTERN =
  /^(?:\[[0-9A-Fa-f:]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?)$/;
const GATEWAY_DEFAULT_HTTP_PORT = 8060;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function safePositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function canonicalPublicKey(value: unknown): value is string {
  if (typeof value !== "string" || !KEY_PATTERN.test(value)) return false;
  const decoded = Buffer.from(value, "base64url");
  return decoded.length === 32 && decoded.toString("base64url") === value;
}

export function isValidMobilePairingCode(value: unknown): value is string {
  if (typeof value !== "string" || !PAIRING_CODE_PATTERN.test(value)) return false;
  const decoded = Buffer.from(value, "base64url");
  return decoded.length >= 24 && decoded.length <= 96 && decoded.toString("base64url") === value;
}

export function hashMobilePairingCode(code: string): string {
  return domainHash(MOBILE_PAIRING_CODE_DOMAIN, code);
}

export function mobilePairingCodeHashMatches(left: string, right: string): boolean {
  const a = Buffer.from(left, "hex");
  const b = Buffer.from(right, "hex");
  return a.length === 32 && b.length === 32 && crypto.timingSafeEqual(a, b);
}

export function parseGatewayPublicBundle(input: unknown): GatewayPublicBundle | null {
  if (!isRecord(input)) return null;
  if (
    !exactKeys(input, [
      "version",
      "gatewayId",
      "ed25519PublicKey",
      "x25519PublicKey",
      "signingAlgorithm",
      "encryptionAlgorithm",
      "keyEpoch",
      "createdAt",
    ])
  ) {
    return null;
  }
  if (input.version !== MOBILE_GATEWAY_BUNDLE_VERSION) return null;
  if (typeof input.gatewayId !== "string" || !GATEWAY_ID_PATTERN.test(input.gatewayId)) {
    return null;
  }
  if (
    !canonicalPublicKey(input.ed25519PublicKey) ||
    !canonicalPublicKey(input.x25519PublicKey)
  ) {
    return null;
  }
  if (input.signingAlgorithm !== "Ed25519" || input.encryptionAlgorithm !== "X25519") {
    return null;
  }
  if (!safePositiveInteger(input.keyEpoch) || !safePositiveInteger(input.createdAt)) return null;
  return {
    version: MOBILE_GATEWAY_BUNDLE_VERSION,
    gatewayId: input.gatewayId,
    ed25519PublicKey: input.ed25519PublicKey,
    x25519PublicKey: input.x25519PublicKey,
    signingAlgorithm: "Ed25519",
    encryptionAlgorithm: "X25519",
    keyEpoch: input.keyEpoch,
    createdAt: input.createdAt,
  };
}

export function canonicalGatewayPublicBundleJson(bundle: GatewayPublicBundle): string {
  return JSON.stringify({
    version: bundle.version,
    gatewayId: bundle.gatewayId,
    ed25519PublicKey: bundle.ed25519PublicKey,
    x25519PublicKey: bundle.x25519PublicKey,
    signingAlgorithm: bundle.signingAlgorithm,
    encryptionAlgorithm: bundle.encryptionAlgorithm,
    keyEpoch: bundle.keyEpoch,
    createdAt: bundle.createdAt,
  });
}

export function gatewayKeyFingerprint(bundle: GatewayPublicBundle): string {
  return domainHash(GATEWAY_FINGERPRINT_DOMAIN, canonicalGatewayPublicBundleJson(bundle));
}

function parseRelayOrigin(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 300) return null;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "wss:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      (url.pathname !== "/" && url.pathname !== "")
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

function parseMobileRoute(input: unknown): MobileRoute | null {
  if (!isRecord(input) || typeof input.kind !== "string") return null;
  if (input.kind === "ssh") {
    if (
      !exactKeys(input, [
        "kind",
        "host",
        "port",
        "username",
        "hostKeyFingerprint",
        "mobileProtocolPort",
      ])
    ) {
      return null;
    }
    if (
      typeof input.host !== "string" ||
      !HOST_PATTERN.test(input.host) ||
      !safePositiveInteger(input.port) ||
      input.port > 65_535 ||
      typeof input.username !== "string" ||
      !SSH_USER_PATTERN.test(input.username) ||
      typeof input.hostKeyFingerprint !== "string" ||
      !HOST_FINGERPRINT_PATTERN.test(input.hostKeyFingerprint) ||
      !safePositiveInteger(input.mobileProtocolPort) ||
      input.mobileProtocolPort < 1024 ||
      input.mobileProtocolPort > 65_535 ||
      input.mobileProtocolPort === GATEWAY_DEFAULT_HTTP_PORT ||
      input.mobileProtocolPort === input.port
    ) {
      return null;
    }
    return {
      kind: "ssh",
      host: input.host,
      port: input.port,
      username: input.username,
      hostKeyFingerprint: input.hostKeyFingerprint,
      mobileProtocolPort: input.mobileProtocolPort,
    };
  }
  if (input.kind === "relay") {
    if (!exactKeys(input, ["kind", "origin", "routeId"])) return null;
    const origin = parseRelayOrigin(input.origin);
    if (
      !origin ||
      typeof input.routeId !== "string" ||
      !ROUTE_ID_PATTERN.test(input.routeId)
    ) {
      return null;
    }
    return { kind: "relay", origin, routeId: input.routeId };
  }
  return null;
}

export function normalizeMobileRoutes(input: unknown): MobileRoute[] | null {
  if (!Array.isArray(input) || input.length > MAX_ROUTE_DESCRIPTORS) return null;
  const seen = new Set<string>();
  const routes: MobileRoute[] = [];
  for (const raw of input) {
    const route = parseMobileRoute(raw);
    if (!route) return null;
    const key = route.kind === "ssh"
      ? `ssh:${route.username}@${route.host}:${route.port}:${route.hostKeyFingerprint}:${route.mobileProtocolPort}`
      : `relay:${route.origin}:${route.routeId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    routes.push(route);
  }
  routes.sort((left, right) => canonicalJson(left).localeCompare(canonicalJson(right)));
  return routes;
}

export function validateMobilePairingBootstrap(
  input: unknown,
  now?: number,
): MobilePairingBootstrap | null {
  if (!isRecord(input)) return null;
  if (
    !exactKeys(input, [
      "v",
      "intentId",
      "pairingCode",
      "expiresAt",
      "gateway",
      "routes",
    ])
  ) {
    return null;
  }
  if (input.v !== MOBILE_PAIRING_BOOTSTRAP_VERSION) return null;
  if (typeof input.intentId !== "string" || !INTENT_ID_PATTERN.test(input.intentId)) {
    return null;
  }
  if (!isValidMobilePairingCode(input.pairingCode)) return null;
  if (!safePositiveInteger(input.expiresAt)) return null;
  if (now !== undefined && input.expiresAt <= now) return null;
  if (
    !isRecord(input.gateway) ||
    !exactKeys(input.gateway, ["id", "displayName", "keyFingerprint", "publicBundle"])
  ) {
    return null;
  }
  const bundle = parseGatewayPublicBundle(input.gateway.publicBundle);
  if (!bundle) return null;
  const fingerprint = gatewayKeyFingerprint(bundle);
  if (
    input.gateway.id !== bundle.gatewayId ||
    input.gateway.keyFingerprint !== fingerprint ||
    typeof input.gateway.displayName !== "string" ||
    input.gateway.displayName.trim().length < 1 ||
    input.gateway.displayName.trim().length > 120 ||
    /[\u0000-\u001f\u007f]/.test(input.gateway.displayName)
  ) {
    return null;
  }
  const routes = normalizeMobileRoutes(input.routes);
  if (!routes) return null;
  return {
    v: MOBILE_PAIRING_BOOTSTRAP_VERSION,
    intentId: input.intentId,
    pairingCode: input.pairingCode,
    expiresAt: input.expiresAt,
    gateway: {
      id: input.gateway.id,
      displayName: input.gateway.displayName.trim(),
      keyFingerprint: fingerprint,
      publicBundle: bundle,
    },
    routes,
  };
}

export function validateSignedRequestTime(
  issuedAt: number,
  intentIssuedAt: number,
  now: number,
  expiresAt: number,
): boolean {
  return (
    Number.isSafeInteger(issuedAt) &&
    issuedAt >= intentIssuedAt - MAX_PAIRING_CLOCK_SKEW_MS &&
    issuedAt <= Math.min(expiresAt + MAX_PAIRING_CLOCK_SKEW_MS, now + MAX_PAIRING_CLOCK_SKEW_MS)
  );
}
