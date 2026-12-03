import { desktopBridge, type AttentionSnapshot, type KeyValueStore } from './desktop';
import type { Translator } from '../i18n/store';

/** Per-device mute for native tray alerts. */
export const ATTENTION_MUTE_KEY = 'codex.prefs.attentionMuted';

const MAX_BADGE = 99;

export interface AttentionProjection {
  count: number;
  approvals: number;
  failures: number;
  completed: number;
  reliableCompletionProviders: string[];
  unknownCompletionProviders: string[];
  completionSourceSummary: string;
}

function boundedCount(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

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
 * Only a completion backed by a declared reliable terminal source contributes
 * to the badge. An old shell without provenance keeps its previous behavior:
 * approvals and failures count, completions stay unknown.
 */
export function projectAttention(snapshot: AttentionSnapshot | null): AttentionProjection {
  const approvals = boundedCount(snapshot?.approvals);
  const failures = boundedCount(snapshot?.failures);
  const sources = snapshot?.completionSources ?? [];
  const reliable = sources.filter((source) => source.reliable);
  const unknown = sources.filter((source) => !source.reliable);
  const completed = reliable.length > 0 ? boundedCount(snapshot?.completed) : 0;
  const reliableLabels = reliable.map(
    (source) => `${source.provider} (${source.source})`,
  );
  const unknownLabels = unknown.map((source) => source.provider);
  const parts = [
    reliableLabels.length > 0 ? reliableLabels.join(', ') : null,
    unknownLabels.length > 0 ? `unknown: ${unknownLabels.join(', ')}` : null,
  ].filter((part): part is string => Boolean(part));
  return {
    count: Math.min(approvals + failures + completed, MAX_BADGE),
    approvals,
    failures,
    completed,
    reliableCompletionProviders: reliable.map((source) => source.provider),
    unknownCompletionProviders: unknownLabels,
    completionSourceSummary: parts.length > 0 ? parts.join('; ') : 'unknown',
  };
}

/**
 * Inbox badge from native attention counts. Approvals are current; failures and
 * completions are those first observed after this app run started.
 */
export function attentionBadgeCount(snapshot: AttentionSnapshot | null): number {
  return projectAttention(snapshot).count;
}

export function attentionBadgeLabel(
  snapshot: AttentionSnapshot | null,
  t?: Translator['t'],
): string {
  const projection = projectAttention(snapshot);
  const count = projection.count >= MAX_BADGE ? `${MAX_BADGE}+` : projection.count;
  const base =
    projection.count > 0
      ? t
        ? t('common.label.approvalInboxCount', { count })
        : `Approval inbox, ${count} needing attention`
      : t
        ? t('common.label.approvalInbox')
        : 'Approval inbox';
  if ((snapshot?.completionSources?.length ?? 0) === 0) return base;
  const coverage = t
    ? t('common.label.completionCoverage')
    : 'Completion signals';
  const completed =
    projection.completed > 0
      ? ` · ${
          t
            ? t('common.label.completionCount', { count: projection.completed })
            : `${projection.completed} completed`
        }`
      : '';
  return `${base}${completed} · ${coverage}: ${projection.completionSourceSummary}`;
}
