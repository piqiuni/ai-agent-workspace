import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { Inbox, MoreHorizontal, Settings } from 'lucide-react';
import { useT } from '../../i18n/store';
import {
  activityRegistry,
  orderActivitiesForShortcuts,
  partitionActivitiesByPinned,
  usePinnedActivities,
  type ActivityId,
  type ActivityRegistration,
} from './activityRegistry';
import { ActivityMorePopover } from './ActivityMorePopover';
import {
  SettingsQuickPopover,
  computeSettingsPopoverPosition,
  type SettingsPopoverPosition,
} from './SettingsQuickPopover';
import type { SettingsGroupId } from '../settings/groups';

export type ActivityNavOrientation = 'vertical' | 'horizontal' | 'both';

export interface ActivityShortcutInput {
  key: string;
  code?: string;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
}

const MAX_SHORTCUT_SLOTS = 9;
const TOOLTIP_ID = 'activity-bar-tooltip-popover';
const TOOLTIP_SHOW_DELAY_MS = 180;

interface ActiveTooltipState {
  id: string;
  label: string;
  description: string;
  shortcut?: string;
  top: number;
  left: number;
}

/** Format standard Alt+1..Alt+9 shortcut hint for top-level Activity domains. */
export function formatActivityShortcut(index: number): string | undefined {
  if (!Number.isInteger(index) || index < 0 || index >= MAX_SHORTCUT_SLOTS) {
    return undefined;
  }
  return `Alt+${index + 1}`;
}

/** Combine localized activity label with its keyboard shortcut hint for tooltip display. */
export function formatActivityTooltip(label: string, shortcut?: string): string {
  return shortcut ? `${label} (${shortcut})` : label;
}

/**
 * Compute the next focus target index for roving keyboard navigation across
 * Activity Bar buttons (ArrowUp/ArrowDown on desktop vertical bar,
 * ArrowLeft/ArrowRight on horizontal/mobile bars, plus Home/End).
 */
export function computeActivityNavIndex(
  currentIndex: number,
  total: number,
  key: string,
  orientation: ActivityNavOrientation = 'vertical',
): number | null {
  if (total <= 0) return null;
  const clamped = Math.min(total - 1, Math.max(0, currentIndex));

  if (key === 'Home') return 0;
  if (key === 'End') return total - 1;

  const allowVertical = orientation === 'vertical' || orientation === 'both';
  const allowHorizontal = orientation === 'horizontal' || orientation === 'both';

  if (
    (allowVertical && key === 'ArrowDown') ||
    (allowHorizontal && key === 'ArrowRight')
  ) {
    return (clamped + 1) % total;
  }
  if (
    (allowVertical && key === 'ArrowUp') ||
    (allowHorizontal && key === 'ArrowLeft')
  ) {
    return (clamped - 1 + total) % total;
  }
  return null;
}

/** Resolve Alt+1..Alt+9 domain switching shortcut index (0-based). */
export function resolveActivityShortcutIndex(
  input: ActivityShortcutInput,
  total: number,
): number | null {
  if (total <= 0) return null;
  if (
    input.altKey !== true ||
    input.ctrlKey === true ||
    input.metaKey === true ||
    input.shiftKey === true
  ) {
    return null;
  }

  let slot: number | null = null;
  if (/^[1-9]$/.test(input.key)) {
    slot = Number(input.key) - 1;
  } else if (input.code && /^Digit[1-9]$/.test(input.code)) {
    slot = Number(input.code.slice(5)) - 1;
  }

  if (slot === null || slot < 0 || slot >= Math.min(total, MAX_SHORTCUT_SLOTS)) {
    return null;
  }
  return slot;
}

function isEditableShortcutTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as {
    tagName?: string;
    isContentEditable?: boolean;
    closest?: (selector: string) => unknown;
  };
  if (el.isContentEditable) return true;
  const tag = (el.tagName ?? '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (typeof el.closest === 'function') {
    return Boolean(el.closest('[contenteditable="true"], [contenteditable=""]'));
  }
  return false;
}

function hasBlockingModalOverlay(): boolean {
  if (typeof document === 'undefined') return false;
  return Boolean(
    document.querySelector(
      '.dialog-layer, .settings-layer, [role="dialog"][aria-modal="true"]',
    ),
  );
}

export interface ActivityBarProps {
  activities: readonly ActivityRegistration[];
  activeActivity: ActivityId;
  onSelectActivity: (id: ActivityId) => void;
  attentionCount: number;
  inboxLabel: string;
  inboxOpen?: boolean;
  settingsOpen?: boolean;
  pinnedIds?: readonly string[];
  defaultMoreOpen?: boolean;
  defaultSettingsMenuOpen?: boolean;
  onTogglePin?: (id: ActivityId) => void;
  onReorderActivities?: (orderedIds: ActivityId[]) => void;
  onOpenInbox: () => void;
  onOpenSettings: (group?: SettingsGroupId, section?: string) => void;
  onOpenCommandPalette?: () => void;
}

/**
 * Desktop 48px leftmost Activity Bar (>= 768px). Hosts pinned primary domains
 * plus a `··· More` overflow popover for secondary/custom domains, and keeps
 * the footer strictly to Approval inbox + Settings.
 */
export function ActivityBar({
  activities,
  activeActivity,
  onSelectActivity,
  attentionCount,
  inboxLabel,
  inboxOpen = false,
  settingsOpen = false,
  pinnedIds,
  defaultMoreOpen = false,
  defaultSettingsMenuOpen = false,
  onTogglePin,
  onReorderActivities,
  onOpenInbox,
  onOpenSettings,
  onOpenCommandPalette,
}: ActivityBarProps) {
  const { t } = useT();
  const [storedPinnedIds, toggleStoredPin] = usePinnedActivities();
  const effectivePinnedIds = pinnedIds ?? storedPinnedIds;
  const handleTogglePin = onTogglePin ?? toggleStoredPin;
  const handleReorderActivities = useCallback(
    (orderedIds: ActivityId[]) => {
      if (onReorderActivities) {
        onReorderActivities(orderedIds);
      } else {
        activityRegistry.reorder(orderedIds);
      }
    },
    [onReorderActivities],
  );
  const { pinned, overflow, activeOverflow } = partitionActivitiesByPinned(
    activities,
    effectivePinnedIds,
    activeActivity,
  );
  const shortcutActivities = orderActivitiesForShortcuts(activities, effectivePinnedIds);
  const navRef = useRef<HTMLElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const moreButtonRef = useRef<HTMLButtonElement | null>(null);
  const morePopoverRef = useRef<HTMLDivElement | null>(null);
  const settingsButtonRef = useRef<HTMLButtonElement | null>(null);
  const settingsPopoverRef = useRef<HTMLDivElement | null>(null);
  const shortcutActivitiesRef = useRef(shortcutActivities);
  shortcutActivitiesRef.current = shortcutActivities;
  const onSelectRef = useRef(onSelectActivity);
  onSelectRef.current = onSelectActivity;
  const tooltipTimerRef = useRef<number | null>(null);
  const [activeTooltip, setActiveTooltip] = useState<ActiveTooltipState | null>(null);
  const [moreOpen, setMoreOpen] = useState(defaultMoreOpen);
  const [morePosition, setMorePosition] = useState<{ top: number; left: number }>({
    top: 48,
    left: 56,
  });
  const [settingsMenuOpen, setSettingsMenuOpen] = useState(defaultSettingsMenuOpen);
  const [settingsMenuPosition, setSettingsMenuPosition] = useState<SettingsPopoverPosition>({
    left: 56,
    bottom: 8,
    maxHeight: 640,
  });
  const hasUnpinnedExtension = overflow.some((item) => item.builtIn === false);
  const visibleButtons: Array<{
    key: string;
    kind: 'pinned' | 'transient' | 'more';
    item?: ActivityRegistration;
    shortcutIndex?: number;
  }> = [
    ...pinned.map((item, idx) => ({
      key: String(item.id),
      kind: 'pinned' as const,
      item,
      shortcutIndex: idx,
    })),
    ...(activeOverflow
      ? [
          {
            key: `transient:${activeOverflow.id}`,
            kind: 'transient' as const,
            item: activeOverflow,
            shortcutIndex: shortcutActivities.findIndex((entry) => entry.id === activeOverflow.id),
          },
        ]
      : []),
    { key: 'action:more', kind: 'more' as const },
  ];

  const clearTooltipTimer = useCallback(() => {
    if (tooltipTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(tooltipTimerRef.current);
      tooltipTimerRef.current = null;
    }
  }, []);

  const hideTooltip = useCallback(() => {
    clearTooltipTimer();
    setActiveTooltip(null);
  }, [clearTooltipTimer]);

  const showTooltip = useCallback(
    (
      target: HTMLElement,
      info: { id: string; label: string; description: string; shortcut?: string },
      immediate = false,
    ) => {
      if (typeof window === 'undefined') return;
      clearTooltipTimer();
      const apply = () => {
        const rect = target.getBoundingClientRect();
        const centerY = rect.top + rect.height / 2;
        const clampedTop = Math.min(Math.max(44, centerY), Math.max(44, window.innerHeight - 44));
        setActiveTooltip({
          id: info.id,
          label: info.label,
          description: info.description,
          shortcut: info.shortcut,
          top: Math.round(clampedTop),
          left: Math.round(rect.right + 10),
        });
      };
      if (immediate || activeTooltip !== null) {
        apply();
      } else {
        tooltipTimerRef.current = window.setTimeout(() => {
          tooltipTimerRef.current = null;
          apply();
        }, TOOLTIP_SHOW_DELAY_MS);
      }
    },
    [activeTooltip, clearTooltipTimer],
  );

  useEffect(() => {
    if (!activeTooltip || typeof window === 'undefined') return;
    const onDismiss = () => hideTooltip();
    const onEsc = (event: KeyboardEvent) => {
      if (event.key === 'Escape') hideTooltip();
    };
    window.addEventListener('scroll', onDismiss, true);
    window.addEventListener('resize', onDismiss);
    window.addEventListener('keydown', onEsc);
    return () => {
      window.removeEventListener('scroll', onDismiss, true);
      window.removeEventListener('resize', onDismiss);
      window.removeEventListener('keydown', onEsc);
    };
  }, [activeTooltip, hideTooltip]);

  useEffect(() => () => clearTooltipTimer(), [clearTooltipTimer]);

  useEffect(() => {
    const nav = navRef.current;
    if (!nav || typeof ResizeObserver === 'undefined') return;
    const revealActive = () => {
      const item = nav.querySelector<HTMLElement>('[aria-current="page"]');
      if (!item || nav.scrollHeight <= nav.clientHeight) return;
      item.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    };
    const observer = new ResizeObserver(revealActive);
    observer.observe(nav);
    return () => observer.disconnect();
  }, [activeActivity, activities]);

  const closeMore = useCallback((restoreFocus = false) => {
    setMoreOpen(false);
    if (restoreFocus) moreButtonRef.current?.focus();
  }, []);

  const closeSettingsMenu = useCallback((restoreFocus = false) => {
    setSettingsMenuOpen(false);
    if (restoreFocus) settingsButtonRef.current?.focus();
  }, []);

  const updateSettingsMenuPosition = useCallback(() => {
    if (typeof window === 'undefined' || !settingsButtonRef.current) return;
    const rect = settingsButtonRef.current.getBoundingClientRect();
    setSettingsMenuPosition(
      computeSettingsPopoverPosition(rect, {
        width: window.innerWidth,
        height: window.innerHeight,
      }),
    );
  }, []);

  useEffect(() => {
    if (!settingsMenuOpen || typeof window === 'undefined') return;
    updateSettingsMenuPosition();
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (settingsButtonRef.current?.contains(target)) return;
      if (settingsPopoverRef.current?.contains(target)) return;
      setSettingsMenuOpen(false);
    };
    const onEsc = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      closeSettingsMenu(true);
    };
    const onResize = () => updateSettingsMenuPosition();
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onEsc, true);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onEsc, true);
      window.removeEventListener('resize', onResize);
    };
  }, [closeSettingsMenu, settingsMenuOpen, updateSettingsMenuPosition]);

  const updateMorePosition = useCallback(() => {
    if (typeof window === 'undefined' || !moreButtonRef.current) return;
    const rect = moreButtonRef.current.getBoundingClientRect();
    const maxHeight = Math.min(640, window.innerHeight - 64);
    const maxTop = Math.max(48, window.innerHeight - Math.min(480, maxHeight) - 16);
    setMorePosition({
      top: Math.round(Math.min(Math.max(48, rect.top - 120), maxTop)),
      left: Math.round(Math.min(rect.right + 10, Math.max(52, window.innerWidth - 332))),
    });
  }, []);

  useEffect(() => {
    if (!moreOpen || typeof window === 'undefined') return;
    updateMorePosition();
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (moreButtonRef.current?.contains(target)) return;
      if (morePopoverRef.current?.contains(target)) return;
      setMoreOpen(false);
    };
    const onEsc = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      closeMore(true);
    };
    const onResize = () => updateMorePosition();
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onEsc, true);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onEsc, true);
      window.removeEventListener('resize', onResize);
    };
  }, [closeMore, moreOpen, updateMorePosition]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat) return;
      if (isEditableShortcutTarget(event.target) || hasBlockingModalOverlay()) return;
      const list = shortcutActivitiesRef.current;
      const slot = resolveActivityShortcutIndex(event, list.length);
      if (slot === null) return;
      const target = list[slot];
      if (!target) return;
      event.preventDefault();
      onSelectRef.current(target.id);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const handleDomainKeyDown = (
    index: number,
    event: ReactKeyboardEvent<HTMLButtonElement>,
  ) => {
    let orientation: ActivityNavOrientation = 'both';
    if (typeof window !== 'undefined' && navRef.current) {
      const direction = window.getComputedStyle(navRef.current).flexDirection;
      if (direction === 'row' || direction === 'row-reverse') {
        orientation = 'horizontal';
      }
    }
    const nextIndex = computeActivityNavIndex(
      index,
      visibleButtons.length,
      event.key,
      orientation,
    );
    if (nextIndex === null) return;
    event.preventDefault();
    itemRefs.current[nextIndex]?.focus();
  };

  const morePopoverNode = moreOpen ? (
    <div ref={morePopoverRef} className="activity-more-popover__portal">
      <ActivityMorePopover
        pinned={pinned}
        overflow={overflow}
        activeActivity={activeActivity}
        formatShortcut={formatActivityShortcut}
        style={{
          top: `${morePosition.top}px`,
          left: `${morePosition.left}px`,
          maxHeight: 'calc(100vh - 64px)',
        }}
        onSelectActivity={onSelectActivity}
        onTogglePin={handleTogglePin}
        onReorderActivities={handleReorderActivities}
        onClose={() => closeMore(true)}
      />
    </div>
  ) : null;

  const settingsPopoverNode = settingsMenuOpen ? (
    <div ref={settingsPopoverRef} className="settings-quick-popover__portal">
      <SettingsQuickPopover
        style={{
          left: `${settingsMenuPosition.left}px`,
          bottom: `${settingsMenuPosition.bottom}px`,
          maxHeight: `${settingsMenuPosition.maxHeight}px`,
        }}
        onOpenSettings={(group, section) => {
          setSettingsMenuOpen(false);
          onOpenSettings(group, section);
        }}
        onOpenCommandPalette={onOpenCommandPalette}
        onClose={() => closeSettingsMenu(true)}
      />
    </div>
  ) : null;

  return (
    <aside
      className="activity-bar"
      aria-label={t('shell.activityBar.label')}
      data-tauri-drag-region=""
    >
      <nav
        ref={navRef}
        className="activity-bar__nav"
        aria-label={t('shell.activityBar.domains')}
        data-tauri-drag-region="false"
      >
        {visibleButtons.map((entry, index) => {
          if (entry.kind === 'more') {
            const moreLabel = activeOverflow
              ? `${t('shell.activityBar.more')} · ${t('shell.activityBar.activeOverflowHint', {
                  name: activeOverflow.labelKey
                    ? t(activeOverflow.labelKey)
                    : activeOverflow.label ?? String(activeOverflow.id),
                })}`
              : t('shell.activityBar.more');
            const tipActive = activeTooltip?.id === 'nav:more';
            return (
              <button
                key={entry.key}
                ref={(node) => {
                  itemRefs.current[index] = node;
                  moreButtonRef.current = node;
                }}
                type="button"
                className={`activity-bar__item activity-bar__more${
                  moreOpen ? ' is-active' : ''
                }${activeOverflow ? ' has-active-overflow' : ''}`}
                data-activity-action="more"
                data-testid="activity-bar-more"
                data-active-overflow={activeOverflow ? String(activeOverflow.id) : undefined}
                data-tauri-drag-region="false"
                aria-label={moreLabel}
                aria-haspopup="dialog"
                aria-expanded={moreOpen}
                aria-controls="activity-more-popover"
                aria-describedby={tipActive ? TOOLTIP_ID : undefined}
                title={tipActive ? undefined : moreLabel}
                onMouseEnter={(event) =>
                  !moreOpen &&
                  showTooltip(event.currentTarget, {
                    id: 'nav:more',
                    label: t('shell.activityBar.more'),
                    description: t('shell.activityBar.moreDesc'),
                  })
                }
                onMouseLeave={hideTooltip}
                onFocus={(event) => {
                  if (!moreOpen && event.currentTarget.matches?.(':focus-visible')) {
                    showTooltip(
                      event.currentTarget,
                      {
                        id: 'nav:more',
                        label: t('shell.activityBar.more'),
                        description: t('shell.activityBar.moreDesc'),
                      },
                      true,
                    );
                  }
                }}
                onBlur={hideTooltip}
                onClick={() => {
                  hideTooltip();
                  setSettingsMenuOpen(false);
                  if (!moreOpen) updateMorePosition();
                  setMoreOpen((open) => !open);
                }}
                onKeyDown={(event) => handleDomainKeyDown(index, event)}
              >
                <MoreHorizontal size={18} aria-hidden="true" />
                {activeOverflow || hasUnpinnedExtension ? (
                  <span className="activity-bar__more-dot" aria-hidden="true" />
                ) : null}
              </button>
            );
          }

          const item = entry.item!;
          const Glyph = item.icon;
          const active = item.id === activeActivity;
          const label = item.labelKey
            ? t(item.labelKey)
            : item.label ?? String(item.id);
          const description = item.descriptionKey
            ? t(item.descriptionKey)
            : item.description ?? '';
          const shortcut =
            entry.shortcutIndex !== undefined && entry.shortcutIndex >= 0
              ? formatActivityShortcut(entry.shortcutIndex)
              : undefined;
          const tooltip = formatActivityTooltip(label, shortcut);
          const tipId = `domain:${item.id}`;
          const tipActive = activeTooltip?.id === tipId;
          return (
            <div key={entry.key} className="activity-bar__slot">
              {entry.kind === 'transient' ? (
                <div className="activity-bar__divider" aria-hidden="true" />
              ) : null}
              <button
                ref={(node) => {
                  itemRefs.current[index] = node;
                }}
                type="button"
                className={`activity-bar__item${active ? ' is-active' : ''}`}
                data-activity-id={item.id}
                data-activity-transient={entry.kind === 'transient' ? 'true' : undefined}
                data-shortcut={shortcut}
                data-tauri-drag-region="false"
                aria-label={label}
                aria-current={active ? 'page' : undefined}
                aria-keyshortcuts={shortcut}
                aria-describedby={tipActive ? TOOLTIP_ID : undefined}
                title={tipActive ? undefined : tooltip}
                onMouseEnter={(event) =>
                  showTooltip(event.currentTarget, { id: tipId, label, description, shortcut })
                }
                onMouseLeave={hideTooltip}
                onFocus={(event) => {
                  if (event.currentTarget.matches?.(':focus-visible')) {
                    showTooltip(
                      event.currentTarget,
                      { id: tipId, label, description, shortcut },
                      true,
                    );
                  }
                }}
                onBlur={hideTooltip}
                onClick={() => {
                  hideTooltip();
                  setMoreOpen(false);
                  setSettingsMenuOpen(false);
                  onSelectActivity(item.id);
                }}
                onKeyDown={(event) => handleDomainKeyDown(index, event)}
              >
                <Glyph size={18} aria-hidden="true" />
              </button>
            </div>
          );
        })}
      </nav>

      <div className="activity-bar__spacer" data-tauri-drag-region="" />

      <div className="activity-bar__footer" data-tauri-drag-region="false">
        <button
          type="button"
          className={`activity-bar__item${inboxOpen ? ' is-active' : ''}`}
          data-activity-action="inbox"
          data-tauri-drag-region="false"
          aria-label={inboxLabel}
          aria-pressed={inboxOpen || undefined}
          aria-describedby={activeTooltip?.id === 'footer:inbox' ? TOOLTIP_ID : undefined}
          title={activeTooltip?.id === 'footer:inbox' ? undefined : inboxLabel}
          onMouseEnter={(event) =>
            showTooltip(event.currentTarget, {
              id: 'footer:inbox',
              label: inboxLabel,
              description: t('shell.activityBar.inboxDesc'),
            })
          }
          onMouseLeave={hideTooltip}
          onFocus={(event) => {
            if (event.currentTarget.matches?.(':focus-visible')) {
              showTooltip(
                event.currentTarget,
                {
                  id: 'footer:inbox',
                  label: inboxLabel,
                  description: t('shell.activityBar.inboxDesc'),
                },
                true,
              );
            }
          }}
          onBlur={hideTooltip}
          onClick={() => {
            hideTooltip();
            onOpenInbox();
          }}
        >
          <Inbox size={18} aria-hidden="true" />
          {attentionCount > 0 ? (
            <span className="activity-bar__badge" aria-hidden="true">
              {attentionCount > 99 ? '99+' : attentionCount}
            </span>
          ) : null}
        </button>

        <button
          ref={settingsButtonRef}
          type="button"
          className={`activity-bar__item${settingsOpen || settingsMenuOpen ? ' is-active' : ''}`}
          data-activity-action="settings"
          data-tauri-drag-region="false"
          aria-label={t('common.label.settings')}
          aria-haspopup="menu"
          aria-expanded={settingsMenuOpen}
          aria-controls={settingsMenuOpen ? 'settings-quick-popover' : undefined}
          aria-describedby={activeTooltip?.id === 'footer:settings' ? TOOLTIP_ID : undefined}
          title={activeTooltip?.id === 'footer:settings' ? undefined : t('common.label.settings')}
          onMouseEnter={(event) =>
            !settingsMenuOpen &&
            showTooltip(event.currentTarget, {
              id: 'footer:settings',
              label: t('common.label.settings'),
              description: t('shell.activityBar.settingsDesc'),
            })
          }
          onMouseLeave={hideTooltip}
          onFocus={(event) => {
            if (!settingsMenuOpen && event.currentTarget.matches?.(':focus-visible')) {
              showTooltip(
                event.currentTarget,
                {
                  id: 'footer:settings',
                  label: t('common.label.settings'),
                  description: t('shell.activityBar.settingsDesc'),
                },
                true,
              );
            }
          }}
          onBlur={hideTooltip}
          onClick={() => {
            hideTooltip();
            setMoreOpen(false);
            if (!settingsMenuOpen) updateSettingsMenuPosition();
            setSettingsMenuOpen((open) => !open);
          }}
        >
          <Settings size={18} aria-hidden="true" />
        </button>
      </div>

      {morePopoverNode
        ? typeof document !== 'undefined'
          ? createPortal(morePopoverNode, document.body)
          : morePopoverNode
        : null}

      {settingsPopoverNode
        ? typeof document !== 'undefined'
          ? createPortal(settingsPopoverNode, document.body)
          : settingsPopoverNode
        : null}

      {activeTooltip && typeof document !== 'undefined'
        ? createPortal(
            <div
              id={TOOLTIP_ID}
              role="tooltip"
              className="activity-bar-tooltip"
              data-testid="activity-bar-tooltip"
              style={{ top: `${activeTooltip.top}px`, left: `${activeTooltip.left}px` }}
            >
              <div className="activity-bar-tooltip__head">
                <span className="activity-bar-tooltip__label">{activeTooltip.label}</span>
                {activeTooltip.shortcut ? (
                  <kbd className="activity-bar-tooltip__kbd">{activeTooltip.shortcut}</kbd>
                ) : null}
              </div>
              {activeTooltip.description ? (
                <p className="activity-bar-tooltip__desc">{activeTooltip.description}</p>
              ) : null}
            </div>,
            document.body,
          )
        : null}
    </aside>
  );
}
