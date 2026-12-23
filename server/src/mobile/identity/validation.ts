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

export type MobileRouteValidationErrorCode =
  | "invalid_route"
  | "legacy_ssh_route_upgrade_required"
  | "mobile_protocol_port_conflict";

export type MobileRouteValidationResult =
  | { readonly ok: true; readonly routes: MobileRoute[] }
  | { readonly ok: false; readonly code: MobileRouteValidationErrorCode };

export class MobileRouteCompatibilityError extends Error {
  constructor(readonly code: Exclude<MobileRouteValidationErrorCode, "invalid_route">) {
    super(code);
    this.name = "MobileRouteCompatibilityError";
  }
}

function routeFailure(
  code: MobileRouteValidationErrorCode,
): Extract<MobileRouteValidationResult, { ok: false }> {
  return { ok: false, code };
}

type MobileRouteParseResult =
  | { readonly ok: true; readonly route: MobileRoute }
  | Extract<MobileRouteValidationResult, { ok: false }>;

function parseMobileRoute(
  input: unknown,
  gatewayHttpPort: number,
): MobileRouteParseResult {
  if (!isRecord(input) || typeof input.kind !== "string") {
    return routeFailure("invalid_route");
  }
  if (input.kind === "ssh") {
    if (
      !("mobileProtocolPort" in input) &&
      exactKeys(input, ["kind", "host", "port", "username", "hostKeyFingerprint"])
    ) {
      return routeFailure("legacy_ssh_route_upgrade_required");
    }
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
      return routeFailure("invalid_route");
    }
    if (
      typeof input.host !== "string" ||
      !HOST_PATTERN.test(input.host) ||
      !safePositiveInteger(input.port) ||
      input.port > 65_535 ||
      typeof input.username !== "string" ||
      !SSH_USER_PATTERN.test(input.username) ||
      !input.username.toLowerCase().startsWith("sovrel-mobile-") ||
      typeof input.hostKeyFingerprint !== "string" ||
      !HOST_FINGERPRINT_PATTERN.test(input.hostKeyFingerprint) ||
      !safePositiveInteger(input.mobileProtocolPort)
    ) {
      return routeFailure("invalid_route");
    }
    if (
      input.mobileProtocolPort === GATEWAY_DEFAULT_HTTP_PORT ||
      input.mobileProtocolPort === gatewayHttpPort
    ) {
      return routeFailure("mobile_protocol_port_conflict");
    }
    if (
      input.mobileProtocolPort < 1024 ||
      input.mobileProtocolPort > 65_535 ||
      input.mobileProtocolPort === input.port
    ) {
      return routeFailure("invalid_route");
    }
    return {
      ok: true,
      route: {
        kind: "ssh",
        host: input.host,
        port: input.port,
        username: input.username,
        hostKeyFingerprint: input.hostKeyFingerprint,
        mobileProtocolPort: input.mobileProtocolPort,
      },
    };
  }
  if (input.kind === "relay") {
    if (!exactKeys(input, ["kind", "origin", "routeId"])) {
      return routeFailure("invalid_route");
    }
    const origin = parseRelayOrigin(input.origin);
    if (
      !origin ||
      typeof input.routeId !== "string" ||
      !ROUTE_ID_PATTERN.test(input.routeId)
    ) {
      return routeFailure("invalid_route");
    }
    return { ok: true, route: { kind: "relay", origin, routeId: input.routeId } };
  }
  return routeFailure("invalid_route");
}

export function normalizeMobileRoutesResult(
  input: unknown,
  gatewayHttpPort = GATEWAY_DEFAULT_HTTP_PORT,
): MobileRouteValidationResult {
  if (
    !Array.isArray(input) ||
    input.length > MAX_ROUTE_DESCRIPTORS ||
    !safePositiveInteger(gatewayHttpPort) ||
    gatewayHttpPort > 65_535
  ) {
    return routeFailure("invalid_route");
  }
  const seen = new Set<string>();
  const routes: MobileRoute[] = [];
  for (const raw of input) {
    const parsed = parseMobileRoute(raw, gatewayHttpPort);
    if (!parsed.ok) return parsed;
    const route = parsed.route;
    const key = route.kind === "ssh"
      ? `ssh:${route.username}@${route.host}:${route.port}:${route.hostKeyFingerprint}:${route.mobileProtocolPort}`
      : `relay:${route.origin}:${route.routeId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    routes.push(route);
  }
  routes.sort((left, right) => {
    const leftKey = canonicalJson(left);
    const rightKey = canonicalJson(right);
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
  return { ok: true, routes };
}

export function normalizeMobileRoutes(input: unknown): MobileRoute[] | null {
  const result = normalizeMobileRoutesResult(input);
  return result.ok ? result.routes : null;
}

export function validateMobilePairingBootstrap(
  input: unknown,
  now?: number,
  gatewayHttpPort = GATEWAY_DEFAULT_HTTP_PORT,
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
  const routeValidation = normalizeMobileRoutesResult(input.routes, gatewayHttpPort);
  if (!routeValidation.ok) return null;
  const routes = routeValidation.routes;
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

export function mobilePairingRouteValidationError(
  input: unknown,
  gatewayHttpPort = GATEWAY_DEFAULT_HTTP_PORT,
): MobileRouteValidationErrorCode | null {
  if (!isRecord(input) || !Array.isArray(input.routes)) return null;
  const result = normalizeMobileRoutesResult(input.routes, gatewayHttpPort);
  return result.ok ? null : result.code;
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
