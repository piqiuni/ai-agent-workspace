export const MEDIA_REF_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32}$/;

export function isMediaRefToken(value: unknown): value is string {
  return typeof value === "string" && MEDIA_REF_TOKEN_PATTERN.test(value);
}
