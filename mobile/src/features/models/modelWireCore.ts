export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && keys.every((key) => expected.includes(key));
}

export function safeText(value: unknown, max = 256): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= max &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

export function parsePageToken(value: unknown): string | null {
  if (value === null) return null;
  if (!safeText(value, 512) || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error('model_page_token_invalid');
  }
  return value;
}
