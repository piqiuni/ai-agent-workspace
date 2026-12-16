import type { KeyValueStore } from './desktop';
import type {
  AgyMode,
  NewSessionPermission,
  ProviderId,
} from './api';
import { MAX_DRAFT_CHARS } from './composerDraft';

export const NEW_SESSION_DRAFT_KEY = 'codex.newSessionDraft';

export function newSessionDraftKey(userId?: string | null): string {
  const scope = userId?.trim();
  return scope ? `${NEW_SESSION_DRAFT_KEY}:${scope}` : NEW_SESSION_DRAFT_KEY;
}

export interface NewSessionComposerDraft {
  text: string;
  provider: ProviderId;
  model: string;
  effort: string;
  agyMode: AgyMode | '';
  permission: NewSessionPermission;
  updatedAt: number;
}

const PROVIDERS = new Set<ProviderId>(['codex', 'agy', 'claude-code']);
const PERMISSIONS = new Set<NewSessionPermission>([
  'default',
  'readonly',
  'workspace',
  'full',
]);
const AGY_MODES = new Set<AgyMode>(['accept-edits', 'auto', 'plan']);

function boundedString(value: unknown, max = 200): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

export function readNewSessionDraft(
  store: KeyValueStore,
  userId?: string | null,
): NewSessionComposerDraft | null {
  let raw: string | null;
  try {
    raw = store.getItem(newSessionDraftKey(userId));
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<NewSessionComposerDraft> | null;
    if (!parsed || typeof parsed.text !== 'string') return null;
    const provider =
      typeof parsed.provider === 'string' && PROVIDERS.has(parsed.provider as ProviderId)
        ? (parsed.provider as ProviderId)
        : 'codex';
    const permission =
      typeof parsed.permission === 'string' &&
      PERMISSIONS.has(parsed.permission as NewSessionPermission)
        ? (parsed.permission as NewSessionPermission)
        : 'default';
    const agyMode =
      typeof parsed.agyMode === 'string' &&
      AGY_MODES.has(parsed.agyMode as AgyMode)
        ? (parsed.agyMode as AgyMode)
        : '';
    return {
      text: parsed.text.slice(0, MAX_DRAFT_CHARS),
      provider,
      model: boundedString(parsed.model),
      effort: boundedString(parsed.effort, 40),
      agyMode,
      permission,
      updatedAt:
        typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
          ? parsed.updatedAt
          : 0,
    };
  } catch {
    return null;
  }
}

export function writeNewSessionDraft(
  store: KeyValueStore,
  draft: Omit<NewSessionComposerDraft, 'updatedAt'>,
  now = Date.now(),
  userId?: string | null,
): NewSessionComposerDraft {
  const next: NewSessionComposerDraft = {
    text: draft.text.slice(0, MAX_DRAFT_CHARS),
    provider: draft.provider,
    model: boundedString(draft.model),
    effort: boundedString(draft.effort, 40),
    agyMode: draft.agyMode,
    permission: draft.permission,
    updatedAt: now,
  };
  try {
    store.setItem(newSessionDraftKey(userId), JSON.stringify(next));
  } catch {
    /* local persistence is a convenience, never a send requirement */
  }
  return next;
}

export function clearNewSessionDraft(store: KeyValueStore, userId?: string | null): void {
  try {
    store.removeItem(newSessionDraftKey(userId));
  } catch {
    /* ignore storage privacy/quota failures */
  }
}
