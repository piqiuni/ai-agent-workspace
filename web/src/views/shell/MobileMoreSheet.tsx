import { useEffect, useRef, type RefObject } from 'react';
import { BarChart3, ChevronRight, Puzzle, Settings, X, type LucideIcon } from 'lucide-react';
import { useT } from '../../i18n/store';
import type { ActivityId, ActivityRegistration } from './activityRegistry';

export interface MobileMoreSheetItem {
  id: string;
  kind: 'activity' | 'settings';
  activityId?: ActivityId;
  icon: LucideIcon;
  title: string;
  description: string;
  active: boolean;
}

export interface MobileMoreSheetProps {
  open: boolean;
  activities: readonly ActivityRegistration[];
  activeActivity: ActivityId;
  settingsOpen?: boolean;
  onSelectActivity: (id: ActivityId) => void;
  onOpenSettings: () => void;
  onClose: () => void;
  returnFocusRef?: RefObject<HTMLButtonElement | null>;
}

const PRIMARY_MOBILE_TAB_IDS = new Set<string>(['sessions', 'orchestrate', 'nodes']);

/**
 * Resolves the ordered list of items rendered inside the mobile "More" sheet.
 * Includes Usage automatically once the `usage` domain is registered in
 * `activities`, keeping `#97` decoupled and zero-error before/after `#96`.
 */
export function buildMobileMoreItems(
  activities: readonly ActivityRegistration[],
  activeActivity: ActivityId,
  settingsOpen: boolean,
  t: ReturnType<typeof useT>['t'],
): MobileMoreSheetItem[] {
  const items: MobileMoreSheetItem[] = [];
  const usageActivity = activities.find((entry) => entry.id === 'usage');
  const extensionsActivity = activities.find((entry) => entry.id === 'extensions');

  if (usageActivity) {
    items.push({
      id: 'usage',
      kind: 'activity',
      activityId: usageActivity.id,
      icon: usageActivity.icon ?? BarChart3,
      title: usageActivity.labelKey
        ? t(usageActivity.labelKey)
        : usageActivity.label ?? t('shell.mobileMore.usageTitle'),
      description: usageActivity.descriptionKey
        ? t(usageActivity.descriptionKey)
        : usageActivity.description ?? t('shell.mobileMore.usageDesc'),
      active: !settingsOpen && activeActivity === usageActivity.id,
    });
  }

  items.push({
    id: 'extensions',
    kind: 'activity',
    activityId: 'extensions',
    icon: extensionsActivity?.icon ?? Puzzle,
    title: t('shell.mobileMore.extensionsTitle'),
    description: t('shell.mobileMore.extensionsDesc'),
    active: !settingsOpen && activeActivity === 'extensions',
  });

  for (const entry of activities) {
    const id = String(entry.id);
    if (PRIMARY_MOBILE_TAB_IDS.has(id) || id === 'usage' || id === 'extensions') {
      continue;
    }
    items.push({
      id,
      kind: 'activity',
      activityId: entry.id,
      icon: entry.icon ?? Puzzle,
      title: entry.labelKey ? t(entry.labelKey) : entry.label ?? id,
      description: entry.descriptionKey
        ? t(entry.descriptionKey)
        : entry.description ?? '',
      active: !settingsOpen && activeActivity === entry.id,
    });
  }

  items.push({
    id: 'settings',
    kind: 'settings',
    icon: Settings,
    title: t('shell.mobileMore.settingsTitle'),
    description: t('shell.mobileMore.settingsDesc'),
    active: settingsOpen,
  });

  return items;
}

/**
 * Bottom navigation sheet for mobile viewports (< 768px). Houses Usage & Quota
 * (when registered), Plugins & Collab, any dynamic extension domains, and
 * Settings with >= 48px touch rows, Escape/scrim dismissal, and focus return.
 */
export function MobileMoreSheet({
  open,
  activities,
  activeActivity,
  settingsOpen = false,
  onSelectActivity,
  onOpenSettings,
  onClose,
  returnFocusRef,
}: MobileMoreSheetProps) {
  const { t } = useT();
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const firstItemRef = useRef<HTMLButtonElement | null>(null);
  const wasOpenRef = useRef(false);
  const skipReturnFocusRef = useRef(false);

  useEffect(() => {
    if (open) {
      skipReturnFocusRef.current = false;
      wasOpenRef.current = true;
      firstItemRef.current?.focus();
      return;
    }

    if (wasOpenRef.current) {
      wasOpenRef.current = false;
      if (!skipReturnFocusRef.current && !settingsOpen) {
        returnFocusRef?.current?.focus();
      }
      skipReturnFocusRef.current = false;
    }
  }, [open, settingsOpen, returnFocusRef]);

  useEffect(() => {
    if (!open) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }

      if (event.key !== 'Tab') return;
      const container = sheetRef.current;
      if (!container) return;
      const focusable = Array.from(
        container.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
        ),
      );
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) return;
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !container.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !container.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open, onClose]);

  if (!open) return null;

  const items = buildMobileMoreItems(activities, activeActivity, settingsOpen, t);

  return (
    <div
      className="mobile-more-sheet__scrim"
      data-testid="mobile-more-sheet-scrim"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={sheetRef}
        id="mobile-more-sheet"
        className="mobile-more-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="mobile-more-sheet-title"
        data-testid="mobile-more-sheet"
      >
        <div className="mobile-more-sheet__grabber" aria-hidden="true" />
        <header className="mobile-more-sheet__head">
          <h2 id="mobile-more-sheet-title" className="mobile-more-sheet__title">
            {t('shell.mobileMore.title')}
          </h2>
          <button
            type="button"
            className="mobile-more-sheet__close"
            data-mobile-more-close="true"
            aria-label={t('shell.mobileMore.close')}
            title={t('shell.mobileMore.close')}
            onClick={onClose}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </header>

        <div className="mobile-more-sheet__list" role="group" aria-label={t('shell.mobileMore.title')}>
          {items.map((item, index) => {
            const Glyph = item.icon;
            return (
              <button
                key={item.id}
                ref={index === 0 ? firstItemRef : undefined}
                type="button"
                className={`mobile-more-sheet__item${item.active ? ' is-active' : ''}`}
                data-mobile-more-item={item.id}
                aria-current={item.kind === 'activity' && item.active ? 'page' : undefined}
                aria-pressed={item.kind === 'settings' && item.active ? true : undefined}
                onClick={() => {
                  if (item.kind === 'settings') {
                    skipReturnFocusRef.current = true;
                    onClose();
                    onOpenSettings();
                    return;
                  }
                  if (item.activityId) {
                    onSelectActivity(item.activityId);
                  }
                  onClose();
                }}
              >
                <span className="mobile-more-sheet__icon" aria-hidden="true">
                  <Glyph size={18} />
                </span>
                <span className="mobile-more-sheet__copy">
                  <span className="mobile-more-sheet__label">{item.title}</span>
                  {item.description ? (
                    <span className="mobile-more-sheet__desc">{item.description}</span>
                  ) : null}
                </span>
                {item.active ? (
                  <span className="mobile-more-sheet__badge">
                    {t('shell.mobileMore.activeBadge')}
                  </span>
                ) : (
                  <ChevronRight
                    size={16}
                    className="mobile-more-sheet__chevron"
                    aria-hidden="true"
                  />
                )}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
