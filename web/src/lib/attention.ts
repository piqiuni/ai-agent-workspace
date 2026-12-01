import { desktopBridge, type AttentionSnapshot, type KeyValueStore } from './desktop';

/** Per-device mute for native tray alerts. */
export const ATTENTION_MUTE_KEY = 'codex.prefs.attentionMuted';

const MAX_BADGE = 99;

export function loadAttentionMuted(
  store: KeyValueStore = desktopBridge.storage,
): boolean {
  try {
    return store.getItem(ATTENTION_MUTE_KEY) === '1';
  } catch {
    /* private mode */
    return false;
  }
}

export function saveAttentionMuted(
  muted: boolean,
  store: KeyValueStore = desktopBridge.storage,
): void {
  try {
    store.setItem(ATTENTION_MUTE_KEY, muted ? '1' : '0');
  } catch {
    /* private mode */
  }
}

/**
 * Inbox badge from native attention counts. Approvals are current; failures are
 * those first observed after this app run started.
 */
export function attentionBadgeCount(snapshot: AttentionSnapshot | null): number {
  if (!snapshot) return 0;
  const total = Math.max(0, snapshot.approvals) + Math.max(0, snapshot.failures);
  return Math.min(total, MAX_BADGE);
}

export function attentionBadgeLabel(count: number): string {
  if (count <= 0) return 'Approval inbox';
  return count >= MAX_BADGE
    ? `Approval inbox, ${MAX_BADGE}+ needing attention`
    : `Approval inbox, ${count} needing attention`;
}
