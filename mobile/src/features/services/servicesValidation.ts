import { sanitizeTemplateText } from '../templates/templateSanitizer';
import {
  MOBILE_SERVICES_MAX_ITEMS,
  MOBILE_SERVICE_HOST_AVAILABILITIES,
  MOBILE_SERVICE_STATES,
  type MobileServiceHostAvailability,
  type MobileServiceState,
  type MobileServiceSummary,
  type MobileServicesListPayload,
} from './types';

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;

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

function parseText(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string' || value.length > maxLength * 8) return null;
  const sanitized = sanitizeTemplateText(value).replace(/\s+/g, ' ').trim();
  if (sanitized.length === 0 || sanitized.length > maxLength) return null;
  return sanitized;
}

function parseTimestamp(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function parseServiceSummary(value: unknown): MobileServiceSummary | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, [
      'id',
      'label',
      'hostId',
      'hostName',
      'hostAvailability',
      'port',
      'canOpen',
      'state',
      'createdAt',
      'lastUsedAt',
    ])
  ) {
    return null;
  }
  if (
    typeof value.id !== 'string' ||
    !SAFE_ID.test(value.id) ||
    value.id.includes('..') ||
    typeof value.hostId !== 'string' ||
    !SAFE_ID.test(value.hostId) ||
    value.hostId.includes('..')
  ) {
    return null;
  }
  const label = parseText(value.label, 80);
  const hostName = parseText(value.hostName, 80);
  if (!label || !hostName) return null;
  if (
    typeof value.hostAvailability !== 'string' ||
    !(MOBILE_SERVICE_HOST_AVAILABILITIES as readonly string[]).includes(
      value.hostAvailability,
    )
  ) {
    return null;
  }
  if (
    typeof value.state !== 'string' ||
    !(MOBILE_SERVICE_STATES as readonly string[]).includes(value.state)
  ) {
    return null;
  }
  if (
    typeof value.port !== 'number' ||
    !Number.isSafeInteger(value.port) ||
    value.port < 1 ||
    value.port > 65_535
  ) {
    return null;
  }
  if (typeof value.canOpen !== 'boolean') return null;
  const createdAt = parseTimestamp(value.createdAt);
  if (createdAt === null) return null;
  let lastUsedAt: number | null = null;
  if (value.lastUsedAt !== null) {
    lastUsedAt = parseTimestamp(value.lastUsedAt);
    if (lastUsedAt === null) return null;
  }
  return Object.freeze({
    id: value.id,
    label,
    hostId: value.hostId,
    hostName,
    hostAvailability: value.hostAvailability as MobileServiceHostAvailability,
    port: value.port,
    canOpen: value.canOpen,
    state: value.state as MobileServiceState,
    createdAt,
    lastUsedAt,
  });
}

export function validateMobileServicesPayload(
  value: unknown,
): MobileServicesListPayload | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, ['services', 'totalCount', 'truncated'])
  ) {
    return null;
  }
  if (!Array.isArray(value.services) || value.services.length > MOBILE_SERVICES_MAX_ITEMS) {
    return null;
  }
  if (typeof value.truncated !== 'boolean') return null;
  if (
    typeof value.totalCount !== 'number' ||
    !Number.isSafeInteger(value.totalCount) ||
    value.totalCount < value.services.length
  ) {
    return null;
  }
  const parsed = value.services.map(parseServiceSummary);
  if (parsed.some((entry) => entry === null)) return null;
  const services = parsed as MobileServiceSummary[];
  if (new Set(services.map((entry) => entry.id)).size !== services.length) {
    return null;
  }
  return Object.freeze({
    services: Object.freeze(services),
    totalCount: value.totalCount,
    truncated: value.truncated,
  });
}
