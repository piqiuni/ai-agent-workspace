import type { MessageKey } from '../i18n/types';
import { parseApiError } from './api/core';
import { MEMORY_TRIM_EVENT } from './transcriptWindow';

export interface MediaErrorDiagnosis {
  key: MessageKey;
  status: number | null;
  code: string | null;
}

export const MAX_MEDIA_ERROR_CACHE_ENTRIES = 256;

const resolvedCache = new Map<string, MediaErrorDiagnosis>();
const inFlightCache = new Map<string, Promise<MediaErrorDiagnosis>>();
let trimListenerAttached = false;

function ensureTrimListener(): void {
  if (trimListenerAttached || typeof window === 'undefined') return;
  trimListenerAttached = true;
  window.addEventListener(MEMORY_TRIM_EVENT, () => {
    clearMediaErrorCache();
  });
}

ensureTrimListener();

function rememberMediaError(url: string, diagnosis: MediaErrorDiagnosis): void {
  resolvedCache.delete(url);
  resolvedCache.set(url, diagnosis);
  while (resolvedCache.size > MAX_MEDIA_ERROR_CACHE_ENTRIES) {
    const oldest = resolvedCache.keys().next().value;
    if (oldest === undefined) break;
    resolvedCache.delete(oldest);
  }
}

export function mediaErrorCacheSize(): number {
  return resolvedCache.size;
}

export function clearMediaErrorCache(): void {
  resolvedCache.clear();
  inFlightCache.clear();
}

export function isSameOriginApiUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/api/')) return true;
  if (typeof window === 'undefined') return false;
  try {
    const parsed = new URL(trimmed, window.location.origin);
    return parsed.origin === window.location.origin && parsed.pathname.startsWith('/api/');
  } catch {
    return false;
  }
}

export function mediaErrorKeyFor(status: number | null, code: string | null): MessageKey {
  switch (code) {
    case 'media_not_found':
    case 'not_found':
      return 'console.item.imageError.notFound';
    case 'media_empty':
      return 'console.item.imageError.empty';
    case 'media_too_large':
      return 'console.item.imageError.tooLarge';
    case 'media_permission_denied':
      return 'console.item.imageError.permissionDenied';
    case 'path_outside_scope':
    case 'path_unverified':
      return 'console.item.imageError.outsideScope';
    case 'media_is_directory':
      return 'console.item.imageError.isDirectory';
    case 'invalid_path':
    case 'media_path_ambiguous':
      return 'console.item.imageError.invalidPath';
    case 'media_token_required':
      return 'console.item.imageError.tokenMissing';
    case 'unsupported_media_type':
      return 'console.item.imageError.unsupported';
    case 'host_disabled':
      return 'console.item.imageError.hostUnavailable';
    case 'media_unreadable':
      return 'console.item.imageError.unreadable';
    default:
      break;
  }
  if (status === 404) return 'console.item.imageError.notFound';
  if (status === 403) return 'console.item.imageError.permissionDenied';
  if (status === 409) return 'console.item.imageError.hostUnavailable';
  if (status === 413) return 'console.item.imageError.tooLarge';
  if (status === 415) return 'console.item.imageError.unsupported';
  if (status === 422) return 'console.item.imageError.empty';
  if (status === 400) return 'console.item.imageError.invalidPath';
  if (status === 502 || status === 503 || status === 504) {
    return 'console.item.imageError.unreadable';
  }
  if (status !== null && status >= 400) return 'console.item.imageError.http';
  return 'console.item.imageError.network';
}

export function diagnoseImageFailure(url: string): Promise<MediaErrorDiagnosis> {
  const cached = resolvedCache.get(url);
  if (cached) return Promise.resolve(cached);
  const existing = inFlightCache.get(url);
  if (existing) return existing;

  if (!isSameOriginApiUrl(url)) {
    const diagnosis: MediaErrorDiagnosis = {
      key: url.trim().startsWith('/')
        ? 'console.item.imageError.notFound'
        : 'console.item.imageError.external',
      status: null,
      code: null,
    };
    rememberMediaError(url, diagnosis);
    return Promise.resolve(diagnosis);
  }

  const task = (async (): Promise<MediaErrorDiagnosis> => {
    const controller = new AbortController();
    try {
      const response = await fetch(url, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
        cache: 'no-store',
      });
      if (response.ok) {
        // The endpoint returned 2xx (likely corrupt/undecodable image bytes).
        // Abort immediately so we never re-download the full binary payload.
        controller.abort();
        return {
          key: 'console.item.imageError.decode',
          status: response.status,
          code: null,
        };
      }
      const apiError = await parseApiError(response);
      return {
        key: mediaErrorKeyFor(apiError.status, apiError.code),
        status: apiError.status,
        code: apiError.code,
      };
    } catch {
      return {
        key: 'console.item.imageError.network',
        status: null,
        code: null,
      };
    }
  })();

  inFlightCache.set(url, task);
  return task.then((result) => {
    inFlightCache.delete(url);
    rememberMediaError(url, result);
    return result;
  });
}

export function formatMediaError(
  diagnosis: MediaErrorDiagnosis | undefined,
  t: (key: MessageKey, params?: Record<string, string | number>) => string,
): string | null {
  if (!diagnosis) return null;
  const label = t(diagnosis.key, diagnosis.status !== null ? { status: diagnosis.status } : undefined);
  return diagnosis.status !== null && diagnosis.key !== 'console.item.imageError.http'
    ? `${label} (${diagnosis.status})`
    : label;
}
