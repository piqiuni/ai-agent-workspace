import type { MediaRef } from './api';

export const TEXTUAL_FILE_RE =
  /\.(txt|md|markdown|json|jsonl|log|py|ts|tsx|js|jsx|mjs|cjs|css|html|htm|sh|bash|zsh|ps1|yml|yaml|toml|ini|cfg|conf|csv|tsv|xml|svg|sql|go|rs|c|cc|cpp|h|hpp|java|rb|php|env)$/i;

export const IMAGE_FILE_RE = /\.(png|jpe?g|gif|webp|bmp|svg|avif)(?:[?#].*)?$/i;

export function normalizeComparableMediaPath(value: string): string {
  return value.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

export function mediaTabIdOf(media: Pick<MediaRef, 'media' | 'path' | 'url'>): string {
  if (media.media && media.media.trim()) return `token:${media.media.trim()}`;
  if (media.path && media.path.trim()) return `path:${normalizeComparableMediaPath(media.path)}`;
  return `url:${media.url}`;
}

export function sameMediaTarget(left: MediaRef, right: MediaRef): boolean {
  if (mediaTabIdOf(left) === mediaTabIdOf(right)) return true;
  if (left.media && right.media && left.media === right.media) return true;
  if (
    left.path &&
    right.path &&
    normalizeComparableMediaPath(left.path) === normalizeComparableMediaPath(right.path)
  ) {
    return true;
  }
  return Boolean(left.url && right.url && left.url === right.url);
}

export function upsertMediaTab(
  tabs: readonly MediaRef[],
  next: MediaRef,
): { tabs: MediaRef[]; activeTabId: string } {
  const existingIndex = tabs.findIndex((entry) => sameMediaTarget(entry, next));
  if (existingIndex >= 0) {
    const existing = tabs[existingIndex]!;
    const merged: MediaRef = {
      ...existing,
      ...next,
      path: next.path || existing.path,
      name: next.name || existing.name,
      mime: next.mime || existing.mime,
      bytes: next.bytes ?? existing.bytes,
      workspaceId: next.workspaceId ?? existing.workspaceId,
    };
    const updated = tabs.slice();
    updated[existingIndex] = merged;
    return { tabs: updated, activeTabId: mediaTabIdOf(merged) };
  }
  return { tabs: [...tabs, next], activeTabId: mediaTabIdOf(next) };
}

export function removeMediaTab(
  tabs: readonly MediaRef[],
  activeTabId: string | null,
  removeId: string,
): { tabs: MediaRef[]; activeTabId: string | null } {
  const index = tabs.findIndex((entry) => mediaTabIdOf(entry) === removeId);
  if (index < 0) return { tabs: [...tabs], activeTabId };
  const nextTabs = tabs.filter((_, idx) => idx !== index);
  if (nextTabs.length === 0) {
    return { tabs: [], activeTabId: null };
  }
  if (activeTabId && activeTabId !== removeId) {
    const stillPresent = nextTabs.some((entry) => mediaTabIdOf(entry) === activeTabId);
    if (stillPresent) return { tabs: nextTabs, activeTabId };
  }
  const fallback = nextTabs[Math.min(index, nextTabs.length - 1)]!;
  return { tabs: nextTabs, activeTabId: mediaTabIdOf(fallback) };
}

export function removeOtherMediaTabs(
  tabs: readonly MediaRef[],
  keepId: string,
): { tabs: MediaRef[]; activeTabId: string | null } {
  const kept = tabs.find((entry) => mediaTabIdOf(entry) === keepId);
  if (!kept) return { tabs: [], activeTabId: null };
  return { tabs: [kept], activeTabId: mediaTabIdOf(kept) };
}

export function fileExtensionOf(value?: string | null): string {
  if (!value) return '';
  const match = /\.([A-Za-z0-9]{1,10})(?:[?#].*)?$/.exec(value.trim());
  return match ? match[1]!.toLowerCase() : '';
}

export function isImageMedia(media: Pick<MediaRef, 'kind' | 'name' | 'path' | 'mime'>): boolean {
  if (media.kind === 'image') return true;
  if (media.mime?.startsWith('image/')) return true;
  return IMAGE_FILE_RE.test(media.name ?? media.path ?? '');
}

export function isTextualMedia(media: Pick<MediaRef, 'kind' | 'name' | 'path' | 'mime'>): boolean {
  const target = media.name ?? media.path ?? '';
  if (isImageMedia(media) && fileExtensionOf(target) !== 'svg') return false;
  if (media.kind === 'video' || media.kind === 'audio') return false;
  if (TEXTUAL_FILE_RE.test(target)) return true;
  return Boolean(
    media.mime &&
      (media.mime.startsWith('text/') ||
        media.mime === 'application/json' ||
        media.mime === 'application/x-ndjson' ||
        media.mime === 'application/xml' ||
        media.mime === 'application/toml' ||
        media.mime === 'application/sql'),
  );
}

export function codeLanguageForMedia(media: Pick<MediaRef, 'name' | 'path' | 'mime'>): string {
  const ext = fileExtensionOf(media.name ?? media.path ?? '');
  if (ext === 'markdown') return 'md';
  if (ext === 'yml') return 'yaml';
  if (ext) return ext;
  if (media.mime === 'application/json') return 'json';
  return 'txt';
}

export function formatPreviewText(
  rawText: string,
  language: string,
): { text: string; lines: string[]; formattedJson: boolean } {
  let text = rawText;
  let formattedJson = false;
  if (language === 'json') {
    try {
      const parsed = JSON.parse(rawText) as unknown;
      text = JSON.stringify(parsed, null, 2);
      formattedJson = true;
    } catch {
      /* keep raw text if JSON is invalid or partial */
    }
  }
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  return { text, lines, formattedJson };
}

export function mediaDownloadUrl(url: string): string {
  if (!url) return '';
  if (/[?&]download=1\b/.test(url)) return url;
  return `${url}${url.includes('?') ? '&' : '?'}download=1`;
}
