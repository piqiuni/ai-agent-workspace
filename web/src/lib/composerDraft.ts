import type { KeyValueStore } from './desktop';

export const MAX_DRAFT_CHARS = 32_000;

export interface ComposerDraft {
  text: string;
  updatedAt: number;
}

/**
 * Drafts are a per-device convenience. They never leave the browser/Tauri
 * storage and must not be treated as sent or queued messages.
 */
export function composerDraftKey(hostId: string, sessionId: string, userId?: string | null): string {
  if (!hostId || !sessionId) return '';
  if (userId) return `codex.draft.v2:${JSON.stringify([userId, hostId, sessionId])}`;
  return `codex.draft.${hostId}:${sessionId}`;
}

export function readComposerDraft(
  store: KeyValueStore,
  hostId: string,
  sessionId: string,
  userId?: string | null,
): ComposerDraft | null {
  const key = composerDraftKey(hostId, sessionId, userId);
  if (!key) return null;
  let raw: string | null;
  try {
    raw = store.getItem(key);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ComposerDraft> | null;
    if (!parsed || typeof parsed.text !== 'string' || !parsed.text) return null;
    return {
      text: parsed.text.slice(0, MAX_DRAFT_CHARS),
      updatedAt:
        typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
          ? parsed.updatedAt
          : 0,
    };
  } catch {
    return null;
  }
}

export function writeComposerDraft(
  store: KeyValueStore,
  hostId: string,
  sessionId: string,
  text: string,
  now = Date.now(),
  userId?: string | null,
): ComposerDraft | null {
  const key = composerDraftKey(hostId, sessionId, userId);
  if (!key) return null;
  const bounded = text.slice(0, MAX_DRAFT_CHARS);
  if (!bounded.trim()) {
    try {
      store.removeItem(key);
    } catch {
      /* storage is a convenience, not a requirement */
    }
    return null;
  }
  const draft: ComposerDraft = { text: bounded, updatedAt: now };
  try {
    store.setItem(key, JSON.stringify(draft));
  } catch {
    return draft;
  }
  return draft;
}

