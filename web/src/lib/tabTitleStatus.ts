import { useEffect, useState } from 'react';
import { attentionBadgeCount } from './attention';
import { desktopBridge, type AttentionSnapshot } from './desktop';

export const DEFAULT_TAB_TITLE = 'Sovrel';
export const TAB_TITLE_STATUS_EVENT = 'sovrel:tab-title-status';

const MAX_DISPLAY_COUNT = 99;

export interface TabTitleStatusInput {
  attentionCount: number;
  runningCount?: number;
  baseTitle?: string;
}

function clampNonNegativeInt(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

/**
 * Formats the browser tab / desktop window title with live attention badge or
 * running indicator (inspired by DSH `dsh-tab-title`).
 *
 * - Attention > 0: `(2) ● Sovrel` (capped at `(99+) ● Sovrel`)
 * - Running > 0:   `◐ Sovrel`
 * - Idle:          `Sovrel`
 */
export function formatTabTitle(input: TabTitleStatusInput): string {
  const baseTitle = input.baseTitle?.trim() || DEFAULT_TAB_TITLE;
  const attention = clampNonNegativeInt(input.attentionCount);
  const running = clampNonNegativeInt(input.runningCount);

  if (attention > 0) {
    const label =
      attention > MAX_DISPLAY_COUNT ? `${MAX_DISPLAY_COUNT}+` : String(attention);
    return `(${label}) ● ${baseTitle}`;
  }
  if (running > 0) {
    return `◐ ${baseTitle}`;
  }
  return baseTitle;
}

export function tabTitleInputFromAttention(
  snapshot: AttentionSnapshot | null,
  baseTitle = DEFAULT_TAB_TITLE,
): TabTitleStatusInput {
  return {
    attentionCount: attentionBadgeCount(snapshot),
    runningCount: clampNonNegativeInt(snapshot?.running),
    baseTitle,
  };
}

/** Broadcasts live attention/running counts so browser tabs update title immediately. */
export function publishTabTitleStatus(status: Partial<TabTitleStatusInput>): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(TAB_TITLE_STATUS_EVENT, { detail: status }));
}

export interface UseTabTitleStatusOptions {
  enabled: boolean;
  baseTitle?: string;
}

export function useTabTitleStatus({
  enabled,
  baseTitle = DEFAULT_TAB_TITLE,
}: UseTabTitleStatusOptions): void {
  const [status, setStatus] = useState<TabTitleStatusInput>({
    attentionCount: 0,
    runningCount: 0,
    baseTitle,
  });

  useEffect(() => {
    if (!enabled) {
      setStatus({ attentionCount: 0, runningCount: 0, baseTitle });
      if (typeof document !== 'undefined') {
        document.title = baseTitle;
      }
      return;
    }

    let disposed = false;
    let unlistenAttention: (() => void) | null = null;

    const applySnapshot = (snapshot: AttentionSnapshot | null) => {
      if (disposed || !snapshot) return;
      setStatus(tabTitleInputFromAttention(snapshot, baseTitle));
    };

    void desktopBridge
      .serveAttention((snapshot) => applySnapshot(snapshot))
      .then((unlisten) => {
        if (disposed) unlisten();
        else unlistenAttention = unlisten;
      })
      .catch(() => undefined);

    void desktopBridge
      .attentionSnapshot()
      .then((snapshot) => applySnapshot(snapshot))
      .catch(() => undefined);

    const onCustomStatus = (event: Event) => {
      const detail = (event as CustomEvent<Partial<TabTitleStatusInput>>).detail;
      if (!detail || typeof detail !== 'object') return;
      setStatus((prev) => ({
        attentionCount:
          detail.attentionCount !== undefined
            ? clampNonNegativeInt(detail.attentionCount)
            : prev.attentionCount,
        runningCount:
          detail.runningCount !== undefined
            ? clampNonNegativeInt(detail.runningCount)
            : prev.runningCount,
        baseTitle: detail.baseTitle ?? baseTitle,
      }));
    };

    if (typeof window !== 'undefined') {
      window.addEventListener(TAB_TITLE_STATUS_EVENT, onCustomStatus);
    }

    return () => {
      disposed = true;
      unlistenAttention?.();
      if (typeof window !== 'undefined') {
        window.removeEventListener(TAB_TITLE_STATUS_EVENT, onCustomStatus);
      }
      if (typeof document !== 'undefined') {
        document.title = baseTitle;
      }
    };
  }, [enabled, baseTitle]);

  useEffect(() => {
    if (!enabled || typeof document === 'undefined') return;
    document.title = formatTabTitle({ ...status, baseTitle });
  }, [enabled, status, baseTitle]);
}
