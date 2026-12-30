import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { X } from 'lucide-react';
import { useT } from '../i18n/store';

export const TAB_MIN_WIDTH_PX = 156;
export const TAB_MAX_WIDTH_PX = 224;
export const TAB_GAP_PX = 3;
export const TAB_OVERFLOW_TRIGGER_WIDTH_PX = 44;
export const TAB_STRIP_PADDING_X_PX = 12;

export interface TabOverflowLayout {
  visibleCount: number;
  overflowCount: number;
}

/**
 * Computes how many tabs fit at `minTabWidth` inside `containerWidth`.
 * When all tabs fit, overflowCount is 0 and CSS flex shrinks each tab evenly
 * from max-width down to min-width. Once they cannot all fit at min-width,
 * space is reserved for the `+n` overflow trigger.
 */
export function computeTabOverflowLayout(
  totalTabs: number,
  containerWidth: number,
  options: {
    minTabWidth?: number;
    gap?: number;
    overflowTriggerWidth?: number;
    horizontalPadding?: number;
  } = {},
): TabOverflowLayout {
  if (totalTabs <= 0 || containerWidth <= 0) {
    return { visibleCount: Math.max(0, totalTabs), overflowCount: 0 };
  }
  const minTabWidth = options.minTabWidth ?? TAB_MIN_WIDTH_PX;
  const gap = options.gap ?? TAB_GAP_PX;
  const overflowTriggerWidth = options.overflowTriggerWidth ?? TAB_OVERFLOW_TRIGGER_WIDTH_PX;
  const horizontalPadding = options.horizontalPadding ?? TAB_STRIP_PADDING_X_PX;

  const usable = Math.max(0, containerWidth - horizontalPadding);
  const allFitWidth = totalTabs * minTabWidth + Math.max(0, totalTabs - 1) * gap;
  if (allFitWidth <= usable) {
    return { visibleCount: totalTabs, overflowCount: 0 };
  }
  const budget = Math.max(0, usable - overflowTriggerWidth - gap);
  const maxVisible = Math.max(1, Math.floor((budget + gap) / (minTabWidth + gap)));
  const visibleCount = Math.min(totalTabs - 1, maxVisible);
  return {
    visibleCount,
    overflowCount: Math.max(0, totalTabs - visibleCount),
  };
}

/**
 * Splits `items` into visible strip tabs and `+n` overflow tabs while always
 * keeping the currently active tab visible in the strip.
 */
export function partitionTabsWithOverflow<T extends { id: string }>(
  items: readonly T[],
  activeId: string | null,
  visibleCount: number,
): { visible: T[]; overflow: T[] } {
  if (visibleCount >= items.length) {
    return { visible: [...items], overflow: [] };
  }
  const safeCount = Math.max(1, Math.min(items.length, visibleCount));
  const visible = items.slice(0, safeCount);
  const overflow = items.slice(safeCount);
  if (!activeId) return { visible, overflow };
  const activeOverflowIdx = overflow.findIndex((item) => item.id === activeId);
  if (activeOverflowIdx === -1) return { visible, overflow };
  const [activeItem] = overflow.splice(activeOverflowIdx, 1);
  const displaced = visible.pop();
  if (activeItem) visible.push(activeItem);
  if (displaced) overflow.unshift(displaced);
  return { visible, overflow };
}

export function useTabStripOverflow<T extends { id: string }>(
  scrollRef: RefObject<HTMLElement | null>,
  items: readonly T[],
  activeId: string | null,
  compact: boolean,
): { visibleItems: T[]; overflowItems: T[] } {
  const [stripWidth, setStripWidth] = useState(0);
  const overflowCountRef = useRef(0);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || compact) {
      setStripWidth(0);
      return;
    }
    const measure = () => {
      const raw = el.clientWidth || Math.round(el.getBoundingClientRect().width);
      // When the +n overflow trigger is already mounted next to scrollRef, add
      // its reserved width back so computeTabOverflowLayout does not subtract it twice.
      const next =
        raw > 0 && overflowCountRef.current > 0
          ? raw + TAB_OVERFLOW_TRIGGER_WIDTH_PX + TAB_GAP_PX
          : raw;
      setStripWidth((prev) => (prev === next ? prev : next));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    if (el.parentElement) observer.observe(el.parentElement);
    return () => observer.disconnect();
  }, [compact, scrollRef, items.length]);

  const layout = useMemo(() => {
    if (compact || stripWidth <= 0) {
      return { visibleItems: [...items], overflowItems: [] };
    }
    const { visibleCount } = computeTabOverflowLayout(items.length, stripWidth);
    const { visible, overflow } = partitionTabsWithOverflow(items, activeId, visibleCount);
    return { visibleItems: visible, overflowItems: overflow };
  }, [activeId, compact, items, stripWidth]);

  overflowCountRef.current = layout.overflowItems.length;
  return layout;
}

export interface TabOverflowMenuItem {
  id: string;
  title: string;
  active: boolean;
  dormant?: boolean;
  glyph: ReactNode;
  statusClass: string;
  statusLabel: string;
}

export function WorkspaceTabOverflowMenu({
  items,
  onSelect,
  onClose,
}: {
  items: readonly TabOverflowMenuItem[];
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
}) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setOpen(false);
      triggerRef.current?.focus();
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      if (target && rootRef.current?.contains(target)) return;
      setOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('pointerdown', onPointerDown);
    };
  }, [open]);

  if (items.length === 0) return null;
  const triggerLabel = t('workspace.tabs.overflowTitle', { count: items.length });

  return (
    <div className="workspace-tabs__overflow" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`workspace-tabs__overflow-trigger${open ? ' is-open' : ''}`}
        data-testid="workspace-tabs-overflow-trigger"
        data-header-tooltip={triggerLabel}
        aria-label={triggerLabel}
        title={triggerLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        +{items.length}
      </button>
      {open ? (
        <div
          className="workspace-tabs__overflow-popover"
          role="menu"
          data-testid="workspace-tabs-overflow-popover"
          aria-label={t('workspace.tabs.overflowHeading', { count: items.length })}
        >
          <div className="workspace-tabs__overflow-head">
            {t('workspace.tabs.overflowHeading', { count: items.length })}
          </div>
          <div className="workspace-tabs__overflow-list">
            {items.map((item) => (
              <div
                key={item.id}
                className={`workspace-tabs__overflow-row${item.active ? ' is-active' : ''}${
                  item.dormant ? ' is-dormant' : ''
                }`}
              >
                <button
                  type="button"
                  role="menuitem"
                  className="workspace-tabs__overflow-main"
                  title={item.title}
                  onClick={() => {
                    onSelect(item.id);
                    setOpen(false);
                  }}
                >
                  {item.glyph}
                  <span className="workspace-tabs__overflow-title">{item.title}</span>
                  <span
                    className={`workspace-tab__dot${item.statusClass}`}
                    title={item.statusLabel}
                    aria-label={item.statusLabel}
                    role="img"
                  />
                </button>
                <button
                  type="button"
                  className="workspace-tabs__overflow-close"
                  aria-label={t('workspace.tabs.close', { name: item.title })}
                  title={t('workspace.tabs.close', { name: item.title })}
                  onClick={() => onClose(item.id)}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}
