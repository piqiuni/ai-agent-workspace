export const MOBILE_MODEL_CHUNK_CHARS = 8_192;
export const MOBILE_MODEL_PROMPT_MAX_CHARS = 64_000;
export const MOBILE_MODEL_PROMPT_MAX_CHUNKS = 8;
export const MOBILE_MODEL_CATALOG_PAGE_ITEMS = 24;
export const MOBILE_MODEL_CATALOG_MAX_PAGES = 64;
export const MOBILE_MODEL_RECOVERY_MAX_PAGE_PARTS = 64;
export const MOBILE_MODEL_RECOVERY_PAGE_JSON_BYTES = 44_000;
export const MOBILE_MODEL_RECOVERY_MAX_CHARS = 4_000_000;
export const MOBILE_MODEL_RECOVERY_MAX_PAGES = 2_048;
export const MOBILE_MODEL_RECOVERY_MAX_MESSAGES = 2_000;
export const MOBILE_MODEL_MESSAGE_MAX_CHARS = 2_000_000;

/** Split on code-point boundaries so every chunk remains valid JSON text. */
export function splitModelText(
  value: string,
  chunkChars = MOBILE_MODEL_CHUNK_CHARS,
): string[] {
  if (!Number.isSafeInteger(chunkChars) || chunkChars < 1) {
    throw new RangeError("chunkChars must be a positive safe integer");
  }
  if (value.length === 0) return [""];
  const chunks: string[] = [];
  let start = 0;
  while (start < value.length) {
    let end = Math.min(value.length, start + chunkChars);
    if (end < value.length && end - start > 1) {
      const previous = value.charCodeAt(end - 1);
      const next = value.charCodeAt(end);
      if (
        previous >= 0xd800 &&
        previous <= 0xdbff &&
        next >= 0xdc00 &&
        next <= 0xdfff
      ) {
        end -= 1;
      }
    }
    chunks.push(value.slice(start, end));
    start = end;
  }
  return chunks;
}

export function sanitizeModelText(value: string): string {
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "\ufffd");
}
