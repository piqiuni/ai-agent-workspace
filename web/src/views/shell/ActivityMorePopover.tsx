import {
  useEffect,
  useRef,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { Pin, PinOff, X } from 'lucide-react';
import { useT } from '../../i18n/store';
import type { ActivityId, ActivityRegistration } from './activityRegistry';

export interface ActivityMorePopoverProps {
  pinned: readonly ActivityRegistration[];
  overflow: readonly ActivityRegistration[];
  activeActivity: ActivityId;
  formatShortcut?: (index: number) => string | undefined;
  style?: CSSProperties;
  onSelectActivity: (id: ActivityId) => void;
  onTogglePin: (id: ActivityId) => void;
  onClose: () => void;
}

/**
 * Overflow popover for the Activity Bar `···` trigger. Lists secondary/overflow
 * domains and pinned domains with icon, localized label, Alt+N shortcut hint,
 * direct launch action, and pin/unpin toggle persisted to `sovrel.ui.pinnedActivities`.
 */
export function ActivityMorePopover({
  pinned,
  overflow,
  activeActivity,
  formatShortcut,
  style,
  onSelectActivity,
  onTogglePin,
  onClose,
}: ActivityMorePopoverProps) {
  const { t } = useT();
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const first = rootRef.current?.querySelector<HTMLButtonElement>('[data-more-launch="true"]');
    first?.focus();
  }, []);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const container = rootRef.current;
    if (!container) return;
    const buttons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button:not([disabled])'),
    );
    if (buttons.length === 0) return;
    const currentIndex = buttons.indexOf(document.activeElement as HTMLButtonElement);
    let nextIndex = 0;
    if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = buttons.length - 1;
    else if (event.key === 'ArrowDown') {
      nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % buttons.length;
    } else if (event.key === 'ArrowUp') {
      nextIndex = currentIndex <= 0 ? buttons.length - 1 : currentIndex - 1;
    }
    event.preventDefault();
    buttons[nextIndex]?.focus();
  };

  const resolveLabel = (item: ActivityRegistration) =>
    item.labelKey ? t(item.labelKey) : item.label ?? String(item.id);

  const renderRow = (
    item: ActivityRegistration,
    shortcutIndex: number,
    isPinned: boolean,
  ) => {
    const Glyph = item.icon;
    const label = resolveLabel(item);
    const active = item.id === activeActivity;
    const shortcut = formatShortcut?.(shortcutIndex);
    const pinLabel = isPinned
      ? t('shell.activityBar.unpinActivity', { name: label })
      : t('shell.activityBar.pinActivity', { name: label });

    return (
      <div
        key={item.id}
        className={`activity-more-popover__row${active ? ' is-active' : ''}`}
        data-more-activity-id={item.id}
        data-pinned={isPinned ? 'true' : 'false'}
      >
        <button
          type="button"
          className="activity-more-popover__launch"
          data-more-launch="true"
          data-activity-id={item.id}
          aria-current={active ? 'page' : undefined}
          onClick={() => {
            onSelectActivity(item.id);
            onClose();
          }}
        >
          <span className="activity-more-popover__icon" aria-hidden="true">
            <Glyph size={16} />
          </span>
          <span className="activity-more-popover__label">{label}</span>
          {item.builtIn === false ? (
            <span className="activity-more-popover__ext-badge">
              {t('shell.activityBar.extensionBadge')}
            </span>
          ) : null}
          {shortcut ? (
            <kbd className="activity-more-popover__kbd">{shortcut}</kbd>
          ) : null}
        </button>
        <button
          type="button"
          className={`activity-more-popover__pin${isPinned ? ' is-pinned' : ''}`}
          data-activity-pin-toggle={item.id}
          data-activity-pinned-state={isPinned ? 'pinned' : 'unpinned'}
          aria-label={pinLabel}
          title={pinLabel}
          aria-pressed={isPinned}
          onClick={() => onTogglePin(item.id)}
        >
          {isPinned ? (
            <PinOff size={14} aria-hidden="true" />
          ) : (
            <Pin size={14} aria-hidden="true" />
          )}
        </button>
      </div>
    );
  };

  return (
    <div
      ref={rootRef}
      id="activity-more-popover"
      className="activity-more-popover"
      role="dialog"
      aria-label={t('shell.activityBar.moreTitle')}
      data-testid="activity-more-popover"
      style={style}
      onKeyDown={handleKeyDown}
    >
      <div className="activity-more-popover__head">
        <span className="activity-more-popover__title">
          {t('shell.activityBar.moreTitle')}
        </span>
        <button
          type="button"
          className="activity-more-popover__close"
          aria-label={t('shell.mobileMore.close')}
          onClick={onClose}
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>

      <div className="activity-more-popover__body">
        <section
          className="activity-more-popover__section"
          aria-label={t('shell.activityBar.moreSection')}
          data-testid="activity-more-overflow-section"
        >
          <div className="activity-more-popover__section-title">
            {t('shell.activityBar.moreSection')}
          </div>
          {overflow.length === 0 ? (
            <p className="activity-more-popover__empty">
              {t('shell.activityBar.emptyOverflow')}
            </p>
          ) : (
            <div className="activity-more-popover__list">
              {overflow.map((item, idx) => renderRow(item, pinned.length + idx, false))}
            </div>
          )}
        </section>

        {pinned.length > 0 ? (
          <section
            className="activity-more-popover__section"
            aria-label={t('shell.activityBar.pinnedSection')}
            data-testid="activity-more-pinned-section"
          >
            <div className="activity-more-popover__section-title">
              {t('shell.activityBar.pinnedSection')}
            </div>
            <div className="activity-more-popover__list">
              {pinned.map((item, idx) => renderRow(item, idx, true))}
            </div>
          </section>
        ) : null}
      </div>
    </div>
  );
}
