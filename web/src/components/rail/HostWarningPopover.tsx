import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, RefreshCw, X } from 'lucide-react';
import { mentionProviderLabel } from '../../lib/mentions';
import type { SessionIndexHostWarning } from '../../lib/sessionIndexWarnings';
import { useT } from '../../i18n/store';

export interface HostWarningPopoverProps {
  /** Single-host warning record (renders single-host mode). */
  warning?: SessionIndexHostWarning;
  /** Multiple or scoped host warning records (renders aggregated mode). */
  warnings?: readonly SessionIndexHostWarning[];
  /** Explicit display mode override. */
  mode?: 'single' | 'aggregated';
  /** Per-Host retry callback. Falls back to `onRetryAll` when omitted. */
  onRetryHost?: (hostId: string) => void;
  /** Retry-all callback for aggregated mode and fallback single-Host retry. */
  onRetryAll?: () => void;
  /** Optional wrapper class name. */
  className?: string;
  /** Placement preference relative to the trigger button. */
  placement?: 'right' | 'top';
  /** Optional initial open state (useful for SSR tests). */
  defaultOpen?: boolean;
  /** Set false to render inline instead of portaling to document.body. */
  portal?: boolean;
  /** Optional accessible label override for the trigger button. */
  ariaLabel?: string;
  /** Optional data-testid override for the trigger button. */
  testId?: string;
}

export interface PopoverRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export function clampHostWarningPopoverPosition(input: {
  anchorRect: PopoverRect;
  popoverWidth: number;
  popoverHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  placement?: 'right' | 'top';
  gap?: number;
  margin?: number;
}): { left: number; top: number } {
  const {
    anchorRect,
    popoverWidth,
    popoverHeight,
    viewportWidth,
    viewportHeight,
    placement = 'right',
    gap = 8,
    margin = 8,
  } = input;

  let left = anchorRect.right + gap;
  let top = anchorRect.top;

  if (placement === 'top') {
    left = anchorRect.left;
    top = anchorRect.top - popoverHeight - gap;
    if (top < margin) {
      top = anchorRect.bottom + gap;
    }
  } else if (left + popoverWidth > viewportWidth - margin) {
    const leftSide = anchorRect.left - popoverWidth - gap;
    if (leftSide >= margin) {
      left = leftSide;
    }
  }

  const maxLeft = Math.max(margin, viewportWidth - popoverWidth - margin);
  const maxTop = Math.max(margin, viewportHeight - popoverHeight - margin);
  return {
    left: Math.min(Math.max(left, margin), maxLeft),
    top: Math.min(Math.max(top, margin), maxTop),
  };
}

const HOVER_CLOSE_DELAY_MS = 140;

/**
 * Compact amber status indicator that replaces the permanent bottom-of-rail
 * partial-session warning banner. Supports hover, click, Esc, click-outside,
 * viewport-clamped portaling, single-host details, and aggregated multi-host mode.
 */
export function HostWarningPopover({
  warning,
  warnings,
  mode,
  onRetryHost,
  onRetryAll,
  className,
  placement = 'right',
  defaultOpen = false,
  portal = true,
  ariaLabel,
  testId,
}: HostWarningPopoverProps) {
  const { t } = useT();
  const popoverId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const hoverTimerRef = useRef<number | null>(null);
  const [pinnedOpen, setPinnedOpen] = useState(defaultOpen);
  const [hoverOpen, setHoverOpen] = useState(false);
  const [coords, setCoords] = useState<{ left: number; top: number } | null>(null);

  const items: readonly SessionIndexHostWarning[] = warnings
    ? warnings
    : warning
      ? [warning]
      : [];
  const isAggregated = mode === 'aggregated' || (!mode && Boolean(warnings));
  const open = pinnedOpen || hoverOpen;

  const clearHoverTimer = useCallback(() => {
    if (hoverTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }, []);

  const closeAll = useCallback(() => {
    clearHoverTimer();
    setPinnedOpen(false);
    setHoverOpen(false);
  }, [clearHoverTimer]);

  const scheduleHoverClose = useCallback(() => {
    clearHoverTimer();
    if (typeof window === 'undefined') return;
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = null;
      setHoverOpen(false);
    }, HOVER_CLOSE_DELAY_MS);
  }, [clearHoverTimer]);

  useEffect(() => () => clearHoverTimer(), [clearHoverTimer]);

  const updatePosition = useCallback(() => {
    const anchor = triggerRef.current;
    if (!anchor || typeof window === 'undefined') return;
    const anchorRect = anchor.getBoundingClientRect();
    const popNode = popoverRef.current;
    const popoverWidth = popNode?.offsetWidth || (isAggregated ? 310 : 272);
    const popoverHeight = popNode?.offsetHeight || (isAggregated ? 200 : 120);
    setCoords(
      clampHostWarningPopoverPosition({
        anchorRect,
        popoverWidth,
        popoverHeight,
        viewportWidth: window.innerWidth || 1280,
        viewportHeight: window.innerHeight || 720,
        placement,
      }),
    );
  }, [isAggregated, placement]);

  useLayoutEffect(() => {
    if (!open || !portal) return;
    updatePosition();
  }, [open, portal, items.length, updatePosition]);

  useEffect(() => {
    if (!open || typeof window === 'undefined') return;

    const onPointerDown = (event: Event) => {
      const target = event.target instanceof Node ? event.target : null;
      if (target && (triggerRef.current?.contains(target) || popoverRef.current?.contains(target))) {
        return;
      }
      closeAll();
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      const focusInside =
        typeof document !== 'undefined' &&
        document.activeElement instanceof Node &&
        Boolean(popoverRef.current?.contains(document.activeElement));
      closeAll();
      if (focusInside) triggerRef.current?.focus();
    };

    const onScroll = (event: Event) => {
      const target = event.target instanceof Node ? event.target : null;
      if (target && popoverRef.current?.contains(target)) return;
      closeAll();
    };

    const onResize = () => updatePosition();

    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
    };
  }, [open, closeAll, updatePosition]);

  if (items.length === 0) return null;

  const singleItem = items[0]!;
  const hasRetryable = items.some((entry) => entry.retryable);
  const resolvedAriaLabel =
    ariaLabel ??
    (isAggregated
      ? t('rail.hostWarning.aggregatedTriggerLabel', { count: items.length })
      : t('rail.hostWarning.triggerLabel', { name: singleItem.hostName }));

  const handleRetryHost = (hostId: string) => {
    closeAll();
    if (hostId && onRetryHost) {
      onRetryHost(hostId);
    } else if (onRetryAll) {
      onRetryAll();
    } else if (onRetryHost) {
      onRetryHost(hostId);
    }
  };

  const handleRetryAll = () => {
    closeAll();
    if (onRetryAll) onRetryAll();
    else if (onRetryHost) {
      for (const entry of items) {
        if (entry.retryable) onRetryHost(entry.hostId);
      }
    }
  };

  const renderProviders = (entry: SessionIndexHostWarning) => {
    if (entry.failedProviders.length === 0) return null;
    return (
      <div className="host-warning-popover__providers" aria-label={t('rail.hostWarning.failedProviders')}>
        {entry.failedProviders.map((provider) => (
          <span key={provider} className="host-warning-popover__provider">
            {mentionProviderLabel(provider)}
          </span>
        ))}
      </div>
    );
  };

  const popoverNode = (
    <div
      ref={popoverRef}
      id={popoverId}
      role="dialog"
      aria-label={resolvedAriaLabel}
      className={`host-warning-popover${isAggregated ? ' host-warning-popover--aggregated' : ''}${
        portal && typeof document !== 'undefined' ? ' host-warning-popover--portaled' : ''
      }`}
      data-host-warning-popover={isAggregated ? 'aggregated' : 'single'}
      data-host-warning-host={isAggregated ? undefined : singleItem.hostId}
      style={
        portal && typeof document !== 'undefined' && coords
          ? { left: `${coords.left}px`, top: `${coords.top}px` }
          : undefined
      }
      onClick={(event) => event.stopPropagation()}
      onMouseEnter={() => clearHoverTimer()}
      onMouseLeave={() => {
        if (!pinnedOpen) scheduleHoverClose();
      }}
    >
      {isAggregated ? (
        <>
          <div className="host-warning-popover__head">
            <span className="host-warning-popover__title">
              <AlertTriangle size={13} aria-hidden="true" />
              <span>{t('rail.hostWarning.aggregatedTitle', { count: items.length })}</span>
            </span>
            <span className="host-warning-popover__head-actions">
              {hasRetryable && (onRetryAll || onRetryHost) ? (
                <button
                  type="button"
                  className="button button--small host-warning-popover__retry-all"
                  data-host-warning-retry-all="true"
                  onClick={(event) => {
                    event.stopPropagation();
                    handleRetryAll();
                  }}
                >
                  <RefreshCw size={11} aria-hidden="true" />
                  <span>{t('rail.hostWarning.retryAll')}</span>
                </button>
              ) : null}
              <button
                type="button"
                className="host-warning-popover__close"
                aria-label={t('rail.hostWarning.close')}
                onClick={(event) => {
                  event.stopPropagation();
                  closeAll();
                }}
              >
                <X size={12} aria-hidden="true" />
              </button>
            </span>
          </div>
          <ul className="host-warning-popover__list">
            {items.map((entry) => (
              <li
                key={entry.hostId || entry.hostName}
                className="host-warning-popover__item"
                data-host-warning-item={entry.hostId}
              >
                <div className="host-warning-popover__item-top">
                  <span className="host-warning-popover__host">{entry.hostName}</span>
                  {entry.retryable && (onRetryHost || onRetryAll) ? (
                    <button
                      type="button"
                      className="button button--small host-warning-popover__retry"
                      data-host-warning-retry={entry.hostId}
                      aria-label={t('rail.hostWarning.retryHost', { name: entry.hostName })}
                      onClick={(event) => {
                        event.stopPropagation();
                        handleRetryHost(entry.hostId);
                      }}
                    >
                      <RefreshCw size={11} aria-hidden="true" />
                      <span>{t('rail.empty.retry')}</span>
                    </button>
                  ) : null}
                </div>
                {renderProviders(entry)}
                <p className="host-warning-popover__reason">
                  {entry.reason || t('rail.hostWarning.defaultReason')}
                </p>
                {!entry.retryable ? (
                  <p className="host-warning-popover__hint">
                    {t('rail.hostWarning.notRetryable')}
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <>
          <div className="host-warning-popover__head">
            <span className="host-warning-popover__title">
              <AlertTriangle size={13} aria-hidden="true" />
              <span>{t('rail.hostWarning.singleTitle', { name: singleItem.hostName })}</span>
            </span>
            <button
              type="button"
              className="host-warning-popover__close"
              aria-label={t('rail.hostWarning.close')}
              onClick={(event) => {
                event.stopPropagation();
                closeAll();
              }}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </div>
          {renderProviders(singleItem)}
          <p className="host-warning-popover__reason">
            {singleItem.reason || t('rail.hostWarning.defaultReason')}
          </p>
          <div className="host-warning-popover__foot">
            {singleItem.retryable && (onRetryHost || onRetryAll) ? (
              <button
                type="button"
                className="button button--small host-warning-popover__retry"
                data-host-warning-retry={singleItem.hostId}
                aria-label={t('rail.hostWarning.retryHost', { name: singleItem.hostName })}
                onClick={(event) => {
                  event.stopPropagation();
                  handleRetryHost(singleItem.hostId);
                }}
              >
                <RefreshCw size={11} aria-hidden="true" />
                <span>{t('rail.empty.retry')}</span>
              </button>
            ) : (
              <span className="host-warning-popover__hint">
                {t('rail.hostWarning.notRetryable')}
              </span>
            )}
          </div>
        </>
      )}
    </div>
  );

  const canPortal = portal && typeof document !== 'undefined' && Boolean(document.body);

  return (
    <span
      className={`host-warning-anchor${className ? ` ${className}` : ''}`}
      onMouseEnter={() => {
        clearHoverTimer();
        setHoverOpen(true);
      }}
      onMouseLeave={() => {
        if (!pinnedOpen) scheduleHoverClose();
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className={`host-warning-trigger${isAggregated ? ' host-warning-trigger--aggregated' : ''}${
          open ? ' is-open' : ''
        }`}
        aria-label={resolvedAriaLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        title={resolvedAriaLabel}
        data-testid={
          testId ??
          (isAggregated
            ? 'host-warning-trigger-aggregated'
            : `host-warning-trigger-${singleItem.hostId}`)
        }
        data-host-warning-trigger={isAggregated ? 'all' : singleItem.hostId}
        onClick={(event) => {
          event.stopPropagation();
          clearHoverTimer();
          setPinnedOpen((current) => {
            if (current) setHoverOpen(false);
            return !current;
          });
        }}
      >
        <AlertTriangle size={12} aria-hidden="true" />
        {isAggregated && items.length > 1 ? (
          <span className="host-warning-trigger__count" aria-hidden="true">
            {items.length}
          </span>
        ) : null}
      </button>
      {open ? (canPortal ? createPortal(popoverNode, document.body) : popoverNode) : null}
    </span>
  );
}
