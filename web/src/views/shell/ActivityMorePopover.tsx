import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { ArrowDown, ArrowUp, GripVertical, Pin, PinOff, X } from 'lucide-react';
import { useT } from '../../i18n/store';
import { moveIdByStep, reorderIds } from '../../lib/pluginPrefs';
import {
  activityRegistry,
  type ActivityId,
  type ActivityRegistration,
} from './activityRegistry';

export interface ActivityMorePopoverProps {
  pinned: readonly ActivityRegistration[];
  overflow: readonly ActivityRegistration[];
  activeActivity: ActivityId;
  formatShortcut?: (index: number) => string | undefined;
  style?: CSSProperties;
  onSelectActivity: (id: ActivityId) => void;
  onTogglePin: (id: ActivityId) => void;
  onReorderActivities?: (orderedIds: ActivityId[]) => void;
  onClose: () => void;
}

export function computeActivityMoreStepOrder(
  pinnedIds: readonly ActivityId[],
  overflowIds: readonly ActivityId[],
  targetId: ActivityId,
  direction: 'up' | 'down',
  isPinned: boolean,
): ActivityId[] {
  if (isPinned) {
    const nextPinned = moveIdByStep(
      pinnedIds.map(String),
      String(targetId),
      direction,
    ) as ActivityId[];
    return [...nextPinned, ...overflowIds];
  }
  const nextOverflow = moveIdByStep(
    overflowIds.map(String),
    String(targetId),
    direction,
  ) as ActivityId[];
  return [...pinnedIds, ...nextOverflow];
}

export function computeActivityMoreDropOrder(
  pinnedIds: readonly ActivityId[],
  overflowIds: readonly ActivityId[],
  draggedId: ActivityId,
  targetId: ActivityId,
  sourceIsPinned: boolean,
  targetIsPinned: boolean,
): { orderedIds: ActivityId[]; toggledPin: boolean } | null {
  if (draggedId === targetId) return null;
  if (sourceIsPinned === targetIsPinned) {
    const list = (targetIsPinned ? pinnedIds : overflowIds).map(String);
    const fromIndex = list.indexOf(String(draggedId));
    const toIndex = list.indexOf(String(targetId));
    if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return null;
    const nextList = reorderIds(list, fromIndex, toIndex) as ActivityId[];
    return {
      orderedIds: targetIsPinned ? [...nextList, ...overflowIds] : [...pinnedIds, ...nextList],
      toggledPin: false,
    };
  }
  const nextPinned = [...pinnedIds];
  const nextOverflow = [...overflowIds];
  if (sourceIsPinned) {
    const srcIdx = nextPinned.indexOf(draggedId);
    const dstIdx = nextOverflow.indexOf(targetId);
    if (srcIdx < 0 || dstIdx < 0) return null;
    nextPinned.splice(srcIdx, 1);
    nextOverflow.splice(dstIdx, 0, draggedId);
  } else {
    const srcIdx = nextOverflow.indexOf(draggedId);
    const dstIdx = nextPinned.indexOf(targetId);
    if (srcIdx < 0 || dstIdx < 0) return null;
    nextOverflow.splice(srcIdx, 1);
    nextPinned.splice(dstIdx, 0, draggedId);
  }
  return {
    orderedIds: [...nextPinned, ...nextOverflow],
    toggledPin: true,
  };
}

/**
 * Overflow popover for the Activity Bar `···` trigger. Lists secondary/overflow
 * domains and pinned domains with icon, localized label, Alt+N shortcut hint,
 * direct launch action, drag-and-drop + keyboard Move Up/Down reordering, and
 * pin/unpin toggle persisted to `sovrel.ui.pinnedActivities` and
 * `sovrel.prefs.activities.order.v1`.
 */
export function ActivityMorePopover({
  pinned,
  overflow,
  activeActivity,
  formatShortcut,
  style,
  onSelectActivity,
  onTogglePin,
  onReorderActivities,
  onClose,
}: ActivityMorePopoverProps) {
  const { t } = useT();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [dragState, setDragState] = useState<{
    id: ActivityId;
    isPinned: boolean;
  } | null>(null);
  const [dragOverId, setDragOverId] = useState<ActivityId | null>(null);

  useEffect(() => {
    const first = rootRef.current?.querySelector<HTMLButtonElement>('[data-more-launch="true"]');
    first?.focus();
  }, []);

  const pinnedIds = pinned.map((entry) => entry.id);
  const overflowIds = overflow.map((entry) => entry.id);

  const commitOrder = (orderedIds: ActivityId[]) => {
    if (onReorderActivities) {
      onReorderActivities(orderedIds);
    } else {
      activityRegistry.reorder(orderedIds);
    }
  };

  const handleMoveStep = (
    id: ActivityId,
    direction: 'up' | 'down',
    isPinned: boolean,
  ) => {
    const nextOrder = computeActivityMoreStepOrder(
      pinnedIds,
      overflowIds,
      id,
      direction,
      isPinned,
    );
    commitOrder(nextOrder);
  };

  const handleDropOn = (targetId: ActivityId, targetIsPinned: boolean) => {
    if (!dragState) return;
    const plan = computeActivityMoreDropOrder(
      pinnedIds,
      overflowIds,
      dragState.id,
      targetId,
      dragState.isPinned,
      targetIsPinned,
    );
    setDragState(null);
    setDragOverId(null);
    if (!plan) return;
    if (plan.toggledPin) {
      onTogglePin(dragState.id);
    }
    commitOrder(plan.orderedIds);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      const row = (event.target as HTMLElement | null)?.closest<HTMLElement>(
        '[data-more-activity-id]',
      );
      const id = row?.dataset.moreActivityId;
      if (id) {
        event.preventDefault();
        event.stopPropagation();
        handleMoveStep(
          id as ActivityId,
          event.key === 'ArrowUp' ? 'up' : 'down',
          row.dataset.pinned === 'true',
        );
      }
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
    indexInSection: number,
    sectionLength: number,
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
    const moveUpLabel = t('shell.activityBar.moveUpActivity', { name: label });
    const moveDownLabel = t('shell.activityBar.moveDownActivity', { name: label });
    const isDragging = dragState?.id === item.id;
    const isDragOver = dragOverId === item.id && dragState?.id !== item.id;

    return (
      <div
        key={item.id}
        className={`activity-more-popover__row${active ? ' is-active' : ''}${
          isDragging ? ' is-dragging' : ''
        }${isDragOver ? ' is-drag-over' : ''}`}
        data-more-activity-id={item.id}
        data-pinned={isPinned ? 'true' : 'false'}
        draggable
        onDragStart={(event) => {
          event.dataTransfer?.setData('text/plain', String(item.id));
          if (event.dataTransfer) {
            event.dataTransfer.effectAllowed = 'move';
          }
          setDragState({ id: item.id, isPinned });
        }}
        onDragOver={(event) => {
          event.preventDefault();
          if (dragOverId !== item.id) {
            setDragOverId(item.id);
          }
        }}
        onDrop={(event) => {
          event.preventDefault();
          handleDropOn(item.id, isPinned);
        }}
        onDragEnd={() => {
          setDragState(null);
          setDragOverId(null);
        }}
      >
        <span
          className="activity-more-popover__drag-handle"
          title={t('shell.extensions.dragHint')}
          aria-hidden="true"
        >
          <GripVertical size={13} />
        </span>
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
        <div className="activity-more-popover__reorder">
          <button
            type="button"
            className="activity-more-popover__move"
            data-activity-move-up={item.id}
            disabled={indexInSection === 0}
            aria-label={moveUpLabel}
            title={moveUpLabel}
            onClick={() => handleMoveStep(item.id, 'up', isPinned)}
          >
            <ArrowUp size={12} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="activity-more-popover__move"
            data-activity-move-down={item.id}
            disabled={indexInSection === sectionLength - 1}
            aria-label={moveDownLabel}
            title={moveDownLabel}
            onClick={() => handleMoveStep(item.id, 'down', isPinned)}
          >
            <ArrowDown size={12} aria-hidden="true" />
          </button>
        </div>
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
        <p className="activity-more-popover__hint" data-testid="activity-more-reorder-hint">
          {t('shell.activityBar.reorderHint')}
        </p>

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
              {pinned.map((item, idx) =>
                renderRow(item, idx, pinned.length, idx, true),
              )}
            </div>
          </section>
        ) : null}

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
              {overflow.map((item, idx) =>
                renderRow(item, idx, overflow.length, pinned.length + idx, false),
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
