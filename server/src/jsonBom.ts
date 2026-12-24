/**
 * Helpers for tolerating a leading UTF-8 Byte Order Mark (U+FEFF) when
 * reading JSON configuration files saved by Windows editors or scripts.
 */

export function stripUtf8Bom(text: string): string {
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

export function parseJsonStripBom<T = unknown>(text: string): T {
  return JSON.parse(stripUtf8Bom(text)) as T;
}
