import { sanitizeTemplateText } from '../templates/templateSanitizer';
import {
  MOBILE_DIAGNOSTICS_MAX_CAPABILITIES,
  MOBILE_DIAGNOSTICS_MAX_HOSTS,
  MOBILE_GATEWAY_HEALTH_STATUSES,
  MOBILE_HOST_DIAGNOSTIC_KINDS,
  type MobileDiagnosticsCapabilitySummary,
  type MobileDiagnosticsHostSummary,
  type MobileDiagnosticsSnapshot,
  type MobileGatewayHealthStatus,
  type MobileHostDiagnosticKind,
} from './types';

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const SAFE_CAPABILITY_ID = /^[a-z][a-z0-9._-]{1,63}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && expected.every((key) => keys.includes(key));
}

function nonNegativeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function parseText(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string' || value.length > maxLength * 8) return null;
  const sanitized = sanitizeTemplateText(value).replace(/\s+/g, ' ').trim();
  if (sanitized.length === 0 || sanitized.length > maxLength) return null;
  return sanitized;
}

function parseHost(value: unknown): MobileDiagnosticsHostSummary | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, ['id', 'name', 'kind', 'availability', 'enabled'])
  ) {
    return null;
  }
  if (
    typeof value.id !== 'string' ||
    !SAFE_ID.test(value.id) ||
    value.id.includes('..')
  ) {
    return null;
  }
  const name = parseText(value.name, 80);
  if (!name) return null;
  if (
    typeof value.kind !== 'string' ||
    !(MOBILE_HOST_DIAGNOSTIC_KINDS as readonly string[]).includes(value.kind)
  ) {
    return null;
  }
  if (
    value.availability !== 'reachable' &&
    value.availability !== 'offline' &&
    value.availability !== 'unknown'
  ) {
    return null;
  }
  if (typeof value.enabled !== 'boolean') return null;
  return Object.freeze({
    id: value.id,
    name,
    kind: value.kind as MobileHostDiagnosticKind,
    availability: value.availability,
    enabled: value.enabled,
  });
}

function parseCapability(value: unknown): MobileDiagnosticsCapabilitySummary | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, ['id', 'revision', 'support', 'methodCount'])
  ) {
    return null;
  }
  if (typeof value.id !== 'string' || !SAFE_CAPABILITY_ID.test(value.id)) {
    return null;
  }
  if (
    typeof value.revision !== 'number' ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 1
  ) {
    return null;
  }
  if (
    value.support !== 'supported' &&
    value.support !== 'unsupported' &&
    value.support !== 'unknown'
  ) {
    return null;
  }
  const methodCount = nonNegativeInt(value.methodCount);
  if (methodCount === null) return null;
  return Object.freeze({
    id: value.id,
    revision: value.revision,
    support: value.support,
    methodCount,
  });
}

export function validateMobileDiagnosticsSnapshot(
  value: unknown,
): MobileDiagnosticsSnapshot | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, [
      'gatewayVersion',
      'health',
      'uptimeSeconds',
      'checkedAt',
      'transport',
      'hostSummary',
      'hosts',
      'hostsTruncated',
      'capabilities',
      'capabilitiesTruncated',
      'serviceCount',
      'activeDeviceCount',
      'truncated',
    ])
  ) {
    return null;
  }
  const gatewayVersion = parseText(value.gatewayVersion, 48);
  if (!gatewayVersion) return null;
  if (
    typeof value.health !== 'string' ||
    !(MOBILE_GATEWAY_HEALTH_STATUSES as readonly string[]).includes(value.health)
  ) {
    return null;
  }
  const uptimeSeconds = nonNegativeInt(value.uptimeSeconds);
  const checkedAt = nonNegativeInt(value.checkedAt);
  const serviceCount = nonNegativeInt(value.serviceCount);
  const activeDeviceCount = nonNegativeInt(value.activeDeviceCount);
  if (
    uptimeSeconds === null ||
    checkedAt === null ||
    serviceCount === null ||
    activeDeviceCount === null
  ) {
    return null;
  }
  if (
    !isRecord(value.transport) ||
    !exactKeys(value.transport, [
      'relayConfigured',
      'relayActiveRoutes',
      'sshEnabled',
      'p2pEnabled',
      'noiseReady',
    ])
  ) {
    return null;
  }
  const relayActiveRoutes = nonNegativeInt(value.transport.relayActiveRoutes);
  if (
    typeof value.transport.relayConfigured !== 'boolean' ||
    relayActiveRoutes === null ||
    typeof value.transport.sshEnabled !== 'boolean' ||
    typeof value.transport.p2pEnabled !== 'boolean' ||
    typeof value.transport.noiseReady !== 'boolean'
  ) {
    return null;
  }
  if (
    !isRecord(value.hostSummary) ||
    !exactKeys(value.hostSummary, ['total', 'reachable', 'offline', 'unknown'])
  ) {
    return null;
  }
  const total = nonNegativeInt(value.hostSummary.total);
  const reachable = nonNegativeInt(value.hostSummary.reachable);
  const offline = nonNegativeInt(value.hostSummary.offline);
  const unknown = nonNegativeInt(value.hostSummary.unknown);
  if (
    total === null ||
    reachable === null ||
    offline === null ||
    unknown === null ||
    reachable + offline + unknown !== total
  ) {
    return null;
  }
  if (
    !Array.isArray(value.hosts) ||
    value.hosts.length > MOBILE_DIAGNOSTICS_MAX_HOSTS ||
    !Array.isArray(value.capabilities) ||
    value.capabilities.length > MOBILE_DIAGNOSTICS_MAX_CAPABILITIES ||
    typeof value.hostsTruncated !== 'boolean' ||
    typeof value.capabilitiesTruncated !== 'boolean' ||
    typeof value.truncated !== 'boolean'
  ) {
    return null;
  }
  const hostsParsed = value.hosts.map(parseHost);
  const capsParsed = value.capabilities.map(parseCapability);
  if (hostsParsed.some((entry) => entry === null) || capsParsed.some((entry) => entry === null)) {
    return null;
  }
  const hosts = hostsParsed as MobileDiagnosticsHostSummary[];
  const capabilities = capsParsed as MobileDiagnosticsCapabilitySummary[];
  if (new Set(hosts.map((entry) => entry.id)).size !== hosts.length) return null;
  if (new Set(capabilities.map((entry) => entry.id)).size !== capabilities.length) return null;

  return Object.freeze({
    gatewayVersion,
    health: value.health as MobileGatewayHealthStatus,
    uptimeSeconds,
    checkedAt,
    transport: Object.freeze({
      relayConfigured: value.transport.relayConfigured,
      relayActiveRoutes,
      sshEnabled: value.transport.sshEnabled,
      p2pEnabled: value.transport.p2pEnabled,
      noiseReady: value.transport.noiseReady,
    }),
    hostSummary: Object.freeze({ total, reachable, offline, unknown }),
    hosts: Object.freeze(hosts),
    hostsTruncated: value.hostsTruncated,
    capabilities: Object.freeze(capabilities),
    capabilitiesTruncated: value.capabilitiesTruncated,
    serviceCount,
    activeDeviceCount,
    truncated: value.truncated,
  });
}
