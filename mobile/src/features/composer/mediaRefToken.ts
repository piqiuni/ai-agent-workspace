const MEDIA_REF_TOKEN = /^[A-Za-z0-9_-]{32}$/;

export function isMediaRefToken(value: unknown): value is string {
  return typeof value === 'string' && MEDIA_REF_TOKEN.test(value);
}
