import {
  MOBILE_CAPABILITIES,
  MOBILE_RESOURCE_KINDS,
  isCanonicalHexDigest,
  type GatewayIdentity,
  type GatewayPublicBundle,
  type MobileCapability,
  type MobileGrant,
  type MobilePairingBootstrap,
  type MobileResourceKind,
  type MobileRouteDescriptor,
  type RelayRouteDescriptor,
} from '../../security/contracts';
import { parseStrictPairingJson } from './strictPairingJson';

export const MAX_PAIRING_BOOTSTRAP_CHARS = 16_384;
export const MAX_PAIRING_ROUTES = 4;
export const PAIRING_BOOTSTRAP_MAX_FUTURE_MS = 15 * 60_000;

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const GATEWAY_ID_PATTERN =
  /^gw:v1:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INTENT_ID_PATTERN =
  /^mpi:v1:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ROUTE_ID_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const HOST_FINGERPRINT_PATTERN = /^(?:SHA256:)?[A-Za-z0-9+/=_-]{32,128}$/;
const SSH_USER_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const HOST_PATTERN =
  /^(?:\[[0-9A-Fa-f:]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?)$/;

export type PairingBootstrapErrorCode =
  | 'payload_too_large'
  | 'invalid_json'
  | 'duplicate_key'
  | 'unsupported_version'
  | 'invalid_bootstrap'
  | 'legacy_ssh_route_upgrade_required'
  | 'mobile_protocol_port_conflict'
  | 'bootstrap_expired'
  | 'bootstrap_ttl_invalid';

export type PairingBootstrapParseResult =
  | { readonly ok: true; readonly value: MobilePairingBootstrap }
  | { readonly ok: false; readonly error: PairingBootstrapErrorCode };

export interface PairingBootstrapParseOptions {
  readonly gatewayHttpPort: number | undefined;
}

type PairingPortValidationStrategy = {
  readonly localValidation: boolean;
  rejectsMobileProtocolPort(port: number): boolean;
};

/**
 * An explicit undefined port delegates custom-port conflicts to the Gateway.
 * Omitting the property is a configuration bug and fails fast.
 */
export function createPairingPortValidationStrategy(
  config: PairingBootstrapParseOptions,
): PairingPortValidationStrategy {
  if (!config || !Object.prototype.hasOwnProperty.call(config, 'gatewayHttpPort')) {
    throw new TypeError('gatewayHttpPort must be explicitly configured or undefined');
  }
  const gatewayHttpPort = config.gatewayHttpPort;
  if (
    gatewayHttpPort !== undefined &&
    (!isPositiveInteger(gatewayHttpPort) || gatewayHttpPort > 65_535)
  ) {
    throw new RangeError('gatewayHttpPort must be an integer in 1-65535');
  }
  return Object.freeze({
    localValidation: gatewayHttpPort !== undefined,
    rejectsMobileProtocolPort(port: number) {
      return port === 8060 || (gatewayHttpPort !== undefined && port === gatewayHttpPort);
    },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function decodeBase64Url(value: string): Uint8Array | null {
  if (!value || value.length % 4 === 1 || !BASE64URL_PATTERN.test(value)) return null;
  const output: number[] = [];
  let accumulator = 0;
  let bits = 0;
  for (const char of value) {
    const digit = BASE64URL_ALPHABET.indexOf(char);
    if (digit < 0) return null;
    accumulator = (accumulator << 6) | digit;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      output.push((accumulator >> bits) & 0xff);
      accumulator &= (1 << bits) - 1;
    }
  }
  if (bits > 0 && accumulator !== 0) return null;
  return Uint8Array.from(output);
}

function canonicalPublicKey(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 43) return false;
  const decoded = decodeBase64Url(value);
  return decoded !== null && decoded.byteLength === 32;
}

export function decodeCanonicalPublicKey(value: string): Uint8Array | null {
  if (!canonicalPublicKey(value)) return null;
  return decodeBase64Url(value);
}

function canonicalPairingCode(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 32 || value.length > 128) return false;
  const decoded = decodeBase64Url(value);
  return decoded !== null && decoded.byteLength >= 24 && decoded.byteLength <= 96;
}

function parseGatewayBundle(value: unknown): GatewayPublicBundle | null {
  if (!isRecord(value)) return null;
  if (
    !exactKeys(value, [
      'version',
      'gatewayId',
      'ed25519PublicKey',
      'x25519PublicKey',
      'signingAlgorithm',
      'encryptionAlgorithm',
      'keyEpoch',
      'createdAt',
    ])
  ) {
    return null;
  }
  if (
    value.version !== 'gateway-public-bundle-v1' ||
    typeof value.gatewayId !== 'string' ||
    !GATEWAY_ID_PATTERN.test(value.gatewayId) ||
    !canonicalPublicKey(value.ed25519PublicKey) ||
    !canonicalPublicKey(value.x25519PublicKey) ||
    value.signingAlgorithm !== 'Ed25519' ||
    value.encryptionAlgorithm !== 'X25519' ||
    !isPositiveInteger(value.keyEpoch) ||
    !isPositiveInteger(value.createdAt)
  ) {
    return null;
  }
  return Object.freeze({
    version: 'gateway-public-bundle-v1',
    gatewayId: value.gatewayId,
    ed25519PublicKey: value.ed25519PublicKey,
    x25519PublicKey: value.x25519PublicKey,
    signingAlgorithm: 'Ed25519',
    encryptionAlgorithm: 'X25519',
    keyEpoch: value.keyEpoch,
    createdAt: value.createdAt,
  });
}

function parseRelayOrigin(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 300) return null;
  try {
    const url = new URL(value);
    if (
      url.protocol !== 'wss:' ||
      !url.hostname ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      (url.pathname !== '/' && url.pathname !== '')
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

type RouteParseResult =
  | { readonly ok: true; readonly value: MobileRouteDescriptor }
  | {
      readonly ok: false;
      readonly error: 'invalid_bootstrap' | 'legacy_ssh_route_upgrade_required' | 'mobile_protocol_port_conflict';
    };

function parseRoute(
  value: unknown,
  portValidation: PairingPortValidationStrategy,
): RouteParseResult {
  if (!isRecord(value) || typeof value.kind !== 'string') {
    return { ok: false, error: 'invalid_bootstrap' };
  }
  if (value.kind === 'relay') {
    if (!exactKeys(value, ['kind', 'origin', 'routeId'])) {
      return { ok: false, error: 'invalid_bootstrap' };
    }
    const origin = parseRelayOrigin(value.origin);
    if (
      !origin ||
      typeof value.routeId !== 'string' ||
      !ROUTE_ID_PATTERN.test(value.routeId)
    ) {
      return { ok: false, error: 'invalid_bootstrap' };
    }
    return { ok: true, value: Object.freeze({ kind: 'relay', origin, routeId: value.routeId }) };
  }
  if (value.kind === 'ssh') {
    if (
      !('mobileProtocolPort' in value) &&
      exactKeys(value, ['kind', 'host', 'port', 'username', 'hostKeyFingerprint'])
    ) {
      return { ok: false, error: 'legacy_ssh_route_upgrade_required' };
    }
    if (
      !exactKeys(value, [
        'kind',
        'host',
        'port',
        'username',
        'hostKeyFingerprint',
        'mobileProtocolPort',
      ])
    ) {
      return { ok: false, error: 'invalid_bootstrap' };
    }
    if (
      typeof value.host !== 'string' ||
      !HOST_PATTERN.test(value.host) ||
      !isPositiveInteger(value.port) ||
      value.port > 65_535 ||
      typeof value.username !== 'string' ||
      !SSH_USER_PATTERN.test(value.username) ||
      !value.username.toLowerCase().startsWith('sovrel-mobile-') ||
      typeof value.hostKeyFingerprint !== 'string' ||
      !HOST_FINGERPRINT_PATTERN.test(value.hostKeyFingerprint) ||
      !isPositiveInteger(value.mobileProtocolPort)
    ) {
      return { ok: false, error: 'invalid_bootstrap' };
    }
    if (portValidation.rejectsMobileProtocolPort(value.mobileProtocolPort)) {
      return { ok: false, error: 'mobile_protocol_port_conflict' };
    }
    if (
      value.mobileProtocolPort < 1024 ||
      value.mobileProtocolPort > 65_535 ||
      value.mobileProtocolPort === value.port
    ) {
      return { ok: false, error: 'invalid_bootstrap' };
    }
    return {
      ok: true,
      value: Object.freeze({
        kind: 'ssh',
        host: value.host,
        port: value.port,
        username: value.username,
        hostKeyFingerprint: value.hostKeyFingerprint,
        mobileProtocolPort: value.mobileProtocolPort,
      }),
    };
  }
  return { ok: false, error: 'invalid_bootstrap' };
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }
  throw new TypeError('canonical_json_value');
}

type RouteNormalizeResult =
  | { readonly ok: true; readonly routes: MobileRouteDescriptor[] }
  | Extract<RouteParseResult, { readonly ok: false }>;

function normalizeRoutes(
  value: unknown,
  portValidation: PairingPortValidationStrategy,
): RouteNormalizeResult {
  if (!Array.isArray(value) || value.length > MAX_PAIRING_ROUTES) {
    return { ok: false, error: 'invalid_bootstrap' };
  }
  const byKey = new Map<string, MobileRouteDescriptor>();
  for (const raw of value) {
    const parsed = parseRoute(raw, portValidation);
    if (!parsed.ok) return parsed;
    const route = parsed.value;
    const key = route.kind === 'relay'
      ? `relay:${route.origin}:${route.routeId}`
      : `ssh:${route.username}@${route.host}:${route.port}:${route.hostKeyFingerprint}:${route.mobileProtocolPort}`;
    byKey.set(key, route);
  }
  const routes = [...byKey.values()].sort((left, right) => {
    const leftKey = canonicalJson(left);
    const rightKey = canonicalJson(right);
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
  return { ok: true, routes };
}

function parseGatewayIdentity(value: unknown): GatewayIdentity | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, ['id', 'displayName', 'keyFingerprint', 'publicBundle'])
  ) {
    return null;
  }
  const publicBundle = parseGatewayBundle(value.publicBundle);
  if (
    !publicBundle ||
    value.id !== publicBundle.gatewayId ||
    typeof value.keyFingerprint !== 'string' ||
    !isCanonicalHexDigest(value.keyFingerprint) ||
    value.keyFingerprint !== value.keyFingerprint.toLowerCase() ||
    typeof value.displayName !== 'string'
  ) {
    return null;
  }
  const displayName = value.displayName.trim();
  if (
    displayName.length < 1 ||
    displayName.length > 120 ||
    /[\u0000-\u001f\u007f]/.test(displayName)
  ) {
    return null;
  }
  return Object.freeze({
    id: value.id,
    displayName,
    keyFingerprint: value.keyFingerprint,
    publicBundle,
  });
}

export function parsePairingBootstrapValue(
  input: unknown,
  now: number,
  options: PairingBootstrapParseOptions,
): PairingBootstrapParseResult {
  const portValidation = createPairingPortValidationStrategy(options);
  if (!isRecord(input)) return { ok: false, error: 'invalid_bootstrap' };
  if (input.v !== 'mobile-pairing-v1') {
    return { ok: false, error: 'unsupported_version' };
  }
  if (
    !exactKeys(input, ['v', 'intentId', 'pairingCode', 'expiresAt', 'gateway', 'routes'])
  ) {
    return { ok: false, error: 'invalid_bootstrap' };
  }
  if (
    typeof input.intentId !== 'string' ||
    !INTENT_ID_PATTERN.test(input.intentId) ||
    !canonicalPairingCode(input.pairingCode) ||
    !isPositiveInteger(input.expiresAt)
  ) {
    return { ok: false, error: 'invalid_bootstrap' };
  }
  if (input.expiresAt <= now) return { ok: false, error: 'bootstrap_expired' };
  if (input.expiresAt > now + PAIRING_BOOTSTRAP_MAX_FUTURE_MS) {
    return { ok: false, error: 'bootstrap_ttl_invalid' };
  }
  const gateway = parseGatewayIdentity(input.gateway);
  const routeResult = normalizeRoutes(input.routes, portValidation);
  if (!routeResult.ok) return { ok: false, error: routeResult.error };
  if (!gateway) return { ok: false, error: 'invalid_bootstrap' };
  return {
    ok: true,
    value: Object.freeze({
      v: 'mobile-pairing-v1',
      intentId: input.intentId,
      pairingCode: input.pairingCode,
      expiresAt: input.expiresAt,
      gateway,
      routes: Object.freeze(routeResult.routes),
    }),
  };
}

export function parsePairingPayload(
  rawPayload: string,
  now: number,
  options: PairingBootstrapParseOptions,
): PairingBootstrapParseResult {
  const parsed = parseStrictPairingJson(rawPayload);
  if (!parsed.ok) {
    if (parsed.error === 'duplicate_key') return { ok: false, error: 'duplicate_key' };
    if (parsed.error === 'payload_too_large') return { ok: false, error: 'payload_too_large' };
    return { ok: false, error: 'invalid_json' };
  }
  return parsePairingBootstrapValue(parsed.value, now, options);
}

export function selectRelayRoute(
  routes: readonly MobileRouteDescriptor[],
): RelayRouteDescriptor | null {
  return routes.find((route): route is RelayRouteDescriptor => route.kind === 'relay') ?? null;
}

export function selectTransportRoute(
  routes: readonly MobileRouteDescriptor[],
): MobileRouteDescriptor | null {
  return selectRelayRoute(routes) ?? routes.find((route) => route.kind === 'ssh') ?? null;
}

export function minimalReadOnlyGrants(gatewayId: string): readonly MobileGrant[] {
  const capabilities: readonly MobileCapability[] = [
    'gateway.status.read',
    'hosts.read',
    'projects.read',
    'sessions.read',
    'transcripts.read',
    'approvals.read',
    'tasks.read',
    'models.read',
    'usage.read',
    'templates.read',
    'services.read',
  ];
  return Object.freeze(
    capabilities.map((capability) =>
      Object.freeze({
        capability,
        resource: Object.freeze({ kind: 'gateway' as const, id: gatewayId }),
        constraints: Object.freeze({ readOnly: true as const }),
      }),
    ),
  );
}

export function minimalPairingGrants(gatewayId: string): readonly MobileGrant[] {
  return Object.freeze([
    ...minimalReadOnlyGrants(gatewayId),
    Object.freeze({
      capability: 'models.chat' as const,
      resource: Object.freeze({ kind: 'gateway' as const, id: gatewayId }),
      constraints: Object.freeze({}),
    }),
  ]);
}

export function isKnownCapability(value: unknown): value is MobileCapability {
  return typeof value === 'string' &&
    (MOBILE_CAPABILITIES as readonly string[]).includes(value);
}

export function isKnownResourceKind(value: unknown): value is MobileResourceKind {
  return typeof value === 'string' &&
    (MOBILE_RESOURCE_KINDS as readonly string[]).includes(value);
}
