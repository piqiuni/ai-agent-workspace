import {
  MOBILE_CAPABILITIES,
  MOBILE_RESOURCE_KINDS,
  hasExactRecordSchema,
  isCanonicalHexDigest,
  isPlainRecord,
} from '../../security/contracts';
import type { ApprovedGatewayRecord } from './types';

const KEY = /^[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const GATEWAY_ID = new RegExp(`^gw:v1:${UUID.source.slice(1)}`);
const DEVICE_ID = new RegExp(`^dev:v1:${UUID.source.slice(1)}`);
const ROUTE_ID = /^[A-Za-z0-9_-]{16,128}$/;
const HOST_FINGERPRINT = /^(?:SHA256:)?[A-Za-z0-9+/=_-]{32,128}$/;
const SSH_USER = /^[A-Za-z0-9._-]{1,64}$/;
const HOST = /^(?:\[[0-9A-Fa-f:]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?)$/;

const REQUIRED_RECORD_KEYS = [
  'schemaVersion',
  'recordId',
  'gateway',
  'deviceId',
  'deviceKeyFingerprint',
  'deviceKeyEpoch',
  'hardwareBacked',
  'biometricRequired',
  'keyProtection',
  'routes',
  'grants',
  'grantRevision',
  'bootstrapDigest',
  'capabilitySetDigest',
  'approvedAt',
] as const;

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function lowerHexDigest(value: unknown): value is string {
  return typeof value === 'string' && isCanonicalHexDigest(value) && /^[0-9a-f]+$/.test(value);
}

function safeRelayOrigin(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 300) return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === 'wss:' &&
      Boolean(url.hostname) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      (url.pathname === '/' || url.pathname === '')
    );
  } catch {
    return false;
  }
}

function validGateway(value: unknown): boolean {
  if (
    !hasExactRecordSchema(value, ['id', 'displayName', 'keyFingerprint', 'publicBundle']) ||
    typeof value.id !== 'string' ||
    !GATEWAY_ID.test(value.id) ||
    typeof value.displayName !== 'string' ||
    !value.displayName.trim() ||
    value.displayName.length > 120 ||
    /[\u0000-\u001f\u007f]/.test(value.displayName) ||
    !lowerHexDigest(value.keyFingerprint) ||
    !hasExactRecordSchema(value.publicBundle, [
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
    return false;
  }
  const bundle = value.publicBundle;
  return (
    bundle.version === 'gateway-public-bundle-v1' &&
    bundle.gatewayId === value.id &&
    typeof bundle.ed25519PublicKey === 'string' &&
    KEY.test(bundle.ed25519PublicKey) &&
    typeof bundle.x25519PublicKey === 'string' &&
    KEY.test(bundle.x25519PublicKey) &&
    bundle.signingAlgorithm === 'Ed25519' &&
    bundle.encryptionAlgorithm === 'X25519' &&
    positiveInteger(bundle.keyEpoch) &&
    positiveInteger(bundle.createdAt)
  );
}

export function isSafeMobileRoute(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  if (value.kind === 'relay') {
    return (
      hasExactRecordSchema(value, ['kind', 'origin', 'routeId']) &&
      safeRelayOrigin(value.origin) &&
      typeof value.routeId === 'string' &&
      ROUTE_ID.test(value.routeId)
    );
  }
  if (value.kind === 'ssh') {
    return (
      hasExactRecordSchema(value, [
        'kind',
        'host',
        'port',
        'username',
        'hostKeyFingerprint',
        'mobileProtocolPort',
      ]) &&
      typeof value.host === 'string' &&
      HOST.test(value.host) &&
      positiveInteger(value.port) &&
      value.port <= 65_535 &&
      typeof value.username === 'string' &&
      SSH_USER.test(value.username) &&
      value.username.toLowerCase().startsWith('sovrel-mobile-') &&
      typeof value.hostKeyFingerprint === 'string' &&
      HOST_FINGERPRINT.test(value.hostKeyFingerprint) &&
      positiveInteger(value.mobileProtocolPort) &&
      value.mobileProtocolPort >= 1024 &&
      value.mobileProtocolPort <= 65_535 &&
      value.mobileProtocolPort !== 8060 &&
      value.mobileProtocolPort !== value.port
    );
  }
  return false;
}

export function isSafeMobileGrant(value: unknown): boolean {
  if (
    !isPlainRecord(value) ||
    !hasExactRecordSchema(value, ['capability', 'resource'], ['constraints']) ||
    typeof value.capability !== 'string' ||
    !(MOBILE_CAPABILITIES as readonly string[]).includes(value.capability) ||
    !hasExactRecordSchema(value.resource, ['kind', 'id']) ||
    typeof value.resource.kind !== 'string' ||
    !(MOBILE_RESOURCE_KINDS as readonly string[]).includes(value.resource.kind) ||
    typeof value.resource.id !== 'string' ||
    !value.resource.id ||
    value.resource.id.length > 200
  ) {
    return false;
  }
  if (value.constraints === undefined) return true;
  if (
    !hasExactRecordSchema(
      value.constraints,
      [],
      ['readOnly', 'noShell', 'expiresAt', 'maxAttachmentBytes'],
    )
  ) {
    return false;
  }
  const constraints = value.constraints;
  return (
    (constraints.readOnly === undefined || constraints.readOnly === true) &&
    (constraints.noShell === undefined || constraints.noShell === true) &&
    (constraints.expiresAt === undefined || positiveInteger(constraints.expiresAt)) &&
    (constraints.maxAttachmentBytes === undefined ||
      positiveInteger(constraints.maxAttachmentBytes))
  );
}

export function assertSafeApprovedGatewayRecord(
  value: unknown,
): asserts value is ApprovedGatewayRecord {
  if (
    !hasExactRecordSchema(value, REQUIRED_RECORD_KEYS, ['lastConnectedAt']) ||
    value.schemaVersion !== 'sovrel-mobile-gateway-v1' ||
    typeof value.recordId !== 'string' ||
    typeof value.deviceId !== 'string' ||
    !DEVICE_ID.test(value.deviceId) ||
    typeof value.gateway !== 'object' ||
    value.gateway === null ||
    !validGateway(value.gateway) ||
    value.recordId !==
      `mgw:v1:${(value.gateway as { id: string }).id}:${value.deviceId}` ||
    !lowerHexDigest(value.deviceKeyFingerprint) ||
    !positiveInteger(value.deviceKeyEpoch) ||
    typeof value.hardwareBacked !== 'boolean' ||
    typeof value.biometricRequired !== 'boolean' ||
    !['hardware-backed', 'os-keychain-software', 'os-keystore-wrapped-software'].includes(
      String(value.keyProtection),
    ) ||
    value.hardwareBacked !== (value.keyProtection === 'hardware-backed') ||
    !Array.isArray(value.routes) ||
    value.routes.length < 1 ||
    value.routes.length > 4 ||
    !value.routes.every(isSafeMobileRoute) ||
    !value.routes.some((route) => isPlainRecord(route) && (route.kind === 'relay' || route.kind === 'ssh')) ||
    !Array.isArray(value.grants) ||
    value.grants.length < 1 ||
    value.grants.length > 128 ||
    !value.grants.every(isSafeMobileGrant) ||
    !positiveInteger(value.grantRevision) ||
    !lowerHexDigest(value.bootstrapDigest) ||
    !lowerHexDigest(value.capabilitySetDigest) ||
    !positiveInteger(value.approvedAt) ||
    (value.lastConnectedAt !== undefined && !positiveInteger(value.lastConnectedAt))
  ) {
    throw new TypeError('unsafe_connection_record');
  }
}
