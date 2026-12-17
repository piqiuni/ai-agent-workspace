import { formatExpiry, formatRelativeTime } from '../i18n/format';
import { getLocale } from '../i18n/store';

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return '';
  }
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  const precision = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(precision)} ${units[index]}`;
}

/**
 * The app-server reports some timestamps in seconds while the hub reports
 * milliseconds. Normalize both without assuming a specific epoch scale.
 */
export function normalizeTimestamp(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return value < 1e11 ? Math.round(value * 1000) : value;
}

export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const seconds = total % 60;
  const minutes = Math.floor(total / 60) % 60;
  const hours = Math.floor(total / 3600);
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

export function formatRelative(timestamp: number | null | undefined): string {
  const normalized = normalizeTimestamp(timestamp);
  if (normalized === null) {
    return '';
  }
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) return '';
  const delta = Date.now() - normalized;
  return formatRelativeTime(delta);
}

export function formatClock(timestamp: number | null | undefined): string {
  const normalized = normalizeTimestamp(timestamp);
  if (normalized === null) return '';
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString(getLocale(), { hour: '2-digit', minute: '2-digit' });
}

/** Full local date-time for hover titles and audit evidence. */
export function formatAbsoluteTimestamp(
  timestamp: number | null | undefined,
): string {
  const normalized = normalizeTimestamp(timestamp);
  if (normalized === null) return '';
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(getLocale(), {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

/** Human label for a telemetry cache window. Empty when the host never sampled. */
export function formatTelemetryExpiry(
  expiresAt: number | null | undefined,
  now = Date.now(),
): string {
  const normalized = normalizeTimestamp(expiresAt);
  if (normalized === null) return '';
  const remaining = normalized - now;
  return formatExpiry(remaining);
}

export function shortId(id: string, length = 8): string {
  if (id.length <= length) return id;
  return id.slice(0, length);
}

export function clampText(value: string, length: number): string {
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (normalized.length <= length) return normalized;
  return `${normalized.slice(0, Math.max(0, length - 3))}...`;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function readString(
  record: Record<string, unknown> | null,
  key: string,
): string | null {
  if (!record) return null;
  const value = record[key];
  return typeof value === 'string' ? value : null;
}

export function readNumber(
  record: Record<string, unknown> | null,
  key: string,
): number | null {
  if (!record) return null;
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function readBoolean(
  record: Record<string, unknown> | null,
  key: string,
): boolean | null {
  if (!record) return null;
  const value = record[key];
  return typeof value === 'boolean' ? value : null;
}

export function serializeUnknown(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function basename(path: string): string {
  const normalized = path.replace(/\\/g, '/');
  const index = normalized.lastIndexOf('/');
  return index >= 0 ? normalized.slice(index + 1) : normalized;
}

export function secondsSince(timestamp: number | null, now = Date.now()): number {
  if (timestamp === null) return 0;
  return Math.max(0, now - timestamp);
}

