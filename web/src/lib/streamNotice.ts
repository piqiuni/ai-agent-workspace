/**
 * Pure helpers that turn the raw detail string emitted by `sse.ts` into a
 * localisable notice model. Raw exception text is never a headline; it is only
 * exposed as `technical` for a muted, collapsible detail line.
 */
export const STREAM_DETAIL_ENDED = 'Stream ended';
export const STREAM_DETAIL_UNAVAILABLE = 'Stream unavailable';

export type StreamNoticeKind =
  | 'ended'
  | 'unavailable'
  | 'auth'
  | 'missing'
  | 'server'
  | 'network'
  | 'unknown';

export interface StreamNoticeModel {
  kind: StreamNoticeKind;
  /** i18n key for the one-line muted description. */
  descriptionKey: string;
  /** Sanitised raw detail for a collapsible technical line, or null. */
  technical: string | null;
}

const MAX_TECHNICAL_CHARS = 200;

export function sanitizeTechnicalDetail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TECHNICAL_CHARS);
  return cleaned || null;
}

export function classifyStreamDetail(detail: unknown): StreamNoticeKind {
  const text = sanitizeTechnicalDetail(detail);
  if (!text) return 'unknown';
  if (text === STREAM_DETAIL_ENDED) return 'ended';
  if (text === STREAM_DETAIL_UNAVAILABLE) return 'unavailable';
  const http = /^Stream HTTP (\d{3})/.exec(text);
  if (http) {
    const status = Number(http[1]);
    if (status === 401 || status === 403) return 'auth';
    if (status === 404 || status === 410) return 'missing';
    if (status >= 500) return 'server';
    return 'unknown';
  }
  if (/fetch|network|timeout|timed out|abort|ECONN|EAI_AGAIN|socket|SSH|offline/i.test(text)) {
    return 'network';
  }
  return 'unknown';
}

export function describeStreamDetail(detail: unknown): StreamNoticeModel {
  const kind = classifyStreamDetail(detail);
  return {
    kind,
    descriptionKey: `console.streamNotice.desc.${kind}`,
    technical: sanitizeTechnicalDetail(detail),
  };
}

/** Bounded, de-duplicated tail so per-session buffers cannot grow without limit. */
export function boundTail<T>(items: readonly T[], max: number): T[] {
  const limit = Math.max(0, Math.trunc(max));
  return items.length <= limit ? items.slice() : items.slice(items.length - limit);
}
