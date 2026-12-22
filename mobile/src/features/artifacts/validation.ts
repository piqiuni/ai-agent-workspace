export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function hasExactKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === allowed.length && keys.every((key) => allowed.includes(key));
}

export function hasAllowedKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const keys = Object.keys(value);
  const allowed = new Set([...required, ...optional]);
  return required.every((key) => key in value) && keys.every((key) => allowed.has(key));
}

export function isSafeText(
  value: unknown,
  max: number,
  options: { readonly multiline?: boolean } = {},
): value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > max) return false;
  const forbidden = options.multiline
    ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/
    : /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
  return !forbidden.test(value);
}

export function isSafeIdentifier(value: unknown, max = 160): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= max &&
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)
  );
}

export function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

export function isOpaqueArtifactResource(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^artifact:v1:[A-Za-z0-9_-]{12,128}$/.test(value)
  );
}

export function isOpaqueServiceResource(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^service:v1:[A-Za-z0-9_-]{12,128}$/.test(value)
  );
}

export function isOpaqueLocalHandle(value: unknown): value is string {
  return typeof value === 'string' && /^local:v1:[A-Za-z0-9_-]{16,128}$/.test(value);
}

export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
  }
  return bytes;
}

export function truncateUtf8(
  value: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
  if (maxBytes <= 0) return { text: '', truncated: value.length > 0 };
  let bytes = 0;
  let end = 0;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    const size = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
    if (bytes + size > maxBytes) break;
    bytes += size;
    end += char.length;
  }
  if (end >= value.length) return { text: value, truncated: false };
  return { text: value.slice(0, end), truncated: true };
}

export function clipCharacters(
  value: string,
  max: number,
): { readonly text: string; readonly truncated: boolean } {
  if (value.length <= max) return { text: value, truncated: false };
  if (max <= 3) return { text: value.slice(0, max), truncated: true };
  let end = max - 3;
  if (end > 0 && /[\ud800-\udbff]/.test(value[end - 1] ?? '')) end -= 1;
  return { text: `${value.slice(0, end)}...`, truncated: true };
}

export function truncateCodePoints(
  value: string,
  max: number,
): { readonly text: string; readonly truncated: boolean } {
  if (value.length <= max) return { text: value, truncated: false };
  let count = 0;
  let end = 0;
  for (const char of value) {
    if (count >= max) break;
    count += 1;
    end += char.length;
  }
  return { text: value.slice(0, end), truncated: true };
}
