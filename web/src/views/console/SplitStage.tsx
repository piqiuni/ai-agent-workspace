import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { ArrowLeftRight, X } from 'lucide-react';
import { useT } from '../../i18n/store';
import type { Locale } from '../../i18n/types';
import {
  SPLIT_PANE_DEFAULT_RATIO,
  SPLIT_PANE_MAX_RATIO,
  SPLIT_PANE_MIN_RATIO,
  clampSplitRatio,
  type SplitPaneRole,
} from './useConsoleSplitPane';

export const SPLIT_STAGE_KEY_STEP = 0.02;
export const SPLIT_STAGE_KEY_COARSE_STEP = 0.05;
export const SPLIT_STAGE_CENTER_SNAP_EPSILON = 0.006;

export type SplitterKeyAction =
  | { kind: 'resize'; ratio: number }
  | { kind: 'reset'; ratio: number };

/**
 * Resolve keyboard actions on the SplitStage separator:
 * - ArrowLeft / ArrowRight: step 2% (Shift: 5%), clamped to [0.25, 0.75]
 * - Home / End / Enter / 0: reset cleanly to 50/50
 */
export function resolveSplitterKeyAction(
  currentRatio: number,
  key: string,
  shiftKey = false,
): SplitterKeyAction | null {
  const step = shiftKey ? SPLIT_STAGE_KEY_COARSE_STEP : SPLIT_STAGE_KEY_STEP;
  if (key === 'ArrowLeft') {
    return { kind: 'resize', ratio: clampSplitRatio(currentRatio - step) };
  }
  if (key === 'ArrowRight') {
    return { kind: 'resize', ratio: clampSplitRatio(currentRatio + step) };
  }
  if (key === 'Home' || key === 'End' || key === 'Enter' || key === '0') {
    return { kind: 'reset', ratio: SPLIT_PANE_DEFAULT_RATIO };
  }
  return null;
}

/**
 * Compute clamped pointer-drag ratio with subtle 50/50 magnetic center snap
 * (bypassed when snapToCenter is false, e.g. while Shift is held).
 */
export function resolveDraggedSplitRatio(
  clientX: number,
  rectLeft: number,
  rectWidth: number,
  snapToCenter = true,
): number {
  if (!Number.isFinite(rectWidth) || rectWidth <= 0) {
    return SPLIT_PANE_DEFAULT_RATIO;
  }
  const clamped = clampSplitRatio((clientX - rectLeft) / rectWidth);
  if (
    snapToCenter &&
    Math.abs(clamped - SPLIT_PANE_DEFAULT_RATIO) <= SPLIT_STAGE_CENTER_SNAP_EPSILON
  ) {
    return SPLIT_PANE_DEFAULT_RATIO;
  }
  return clamped;
}

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../../styles/components/33-split-stage.css');
}

export interface SplitStageLabels {
  stageRegion: string;
  primaryPane: string;
  secondaryPane: string;
  focusedBadge: string;
  splitterLabel: string;
  swapPanes: string;
  closeSecondary: string;
  secondaryFallbackTitle: string;
}

const SPLIT_STAGE_COPY: Record<Locale, SplitStageLabels> = {
  'zh-CN': {
    stageRegion: '主舞台分屏区域',
    primaryPane: '主栏',
    secondaryPane: '副栏',
    focusedBadge: '当前焦点',
    splitterLabel: '调整主副栏宽度比例（双击重置为 50/50）',
    swapPanes: '互换左右分栏',
    closeSecondary: '关闭副屏',
    secondaryFallbackTitle: '副屏会话',
  },
  'en-US': {
    stageRegion: 'Split stage',
    primaryPane: 'Primary pane',
    secondaryPane: 'Secondary pane',
    focusedBadge: 'Focused',
    splitterLabel: 'Resize split panes (double-click to reset 50/50)',
    swapPanes: 'Swap panes',
    closeSecondary: 'Close split pane',
    secondaryFallbackTitle: 'Secondary pane',
  },
};

export function splitStageLabels(locale: Locale): SplitStageLabels {
  return SPLIT_STAGE_COPY[locale] ?? SPLIT_STAGE_COPY['zh-CN'];
}

/**
 * Skip focusing the secondary pane when the user interacts with its mini-header
 * action buttons (Swap / Close), avoiding momentary Inspector focus flicker.
 */
export function shouldFocusSecondaryPane(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return true;
  const element = target as { closest?: (selector: string) => unknown };
  if (typeof element.closest === 'function') {
    return !element.closest('.split-stage__secondary-actions');
  }
  return true;
}

export interface SplitStageProps {
  /** Whether 2-pane split layout is actively rendered (>=1100px with secondary open). */
  isSplit: boolean;
  /** Currently focused pane ('primary' | 'secondary'). */
  focusedPane: SplitPaneRole;
  /** Primary width ratio in [0.25, 0.75], default 0.5. */
  ratio: number;
  /** Rendered surface for the primary pane. */
  primaryContent: ReactNode;
  /** Rendered surface for the secondary pane. */
  secondaryContent?: ReactNode;
  /** Title displayed in the 28px secondary mini header bar. */
  secondaryTitle?: string;
  /** Optional leading icon or status badge before the secondary title. */
  secondaryLeading?: ReactNode;
  /** Primary tab identifier for observability attributes. */
  primaryTabId?: string | null;
  /** Secondary tab identifier for observability attributes. */
  secondaryTabId?: string | null;
  /** True when split is logically open but collapsed to single pane (<1100px). */
  degraded?: boolean;
  /** Switches active focus to the clicked or focused pane. */
  onFocusPane: (pane: SplitPaneRole) => void;
  /** Updates ratio during pointer drag or keyboard adjustment. */
  onRatioChange: (ratio: number) => void;
  /** Resets split ratio back to 0.5 (50/50). */
  onResetRatio: () => void;
  /** Swaps primary and secondary panes. */
  onSwapPanes: () => void;
  /** Closes the secondary pane and returns smoothly to single-pane mode. */
  onCloseSecondary: () => void;
  className?: string;
}

/**
 * Lightweight Primary / Secondary 2-pane focus stage (ADR 0023 §5).
 * Renders a single pane when split is closed or auto-degraded below 1100px,
 * and a resizable side-by-side 2-pane stage with restrained 1px accent focus
 * indicators and a compact 28px secondary header bar when split is active.
 */
export function SplitStage({
  isSplit,
  focusedPane,
  ratio,
  primaryContent,
  secondaryContent = null,
  secondaryTitle,
  secondaryLeading,
  primaryTabId = null,
  secondaryTabId = null,
  degraded = false,
  onFocusPane,
  onRatioChange,
  onResetRatio,
  onSwapPanes,
  onCloseSecondary,
  className,
}: SplitStageProps) {
  const { locale } = useT();
  const labels = splitStageLabels(locale);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const cleanupDragRef = useRef<(() => void) | null>(null);
  const [dragging, setDragging] = useState(false);

  useEffect(
    () => () => {
      cleanupDragRef.current?.();
      cleanupDragRef.current = null;
    },
    [],
  );

  const clampedRatio = clampSplitRatio(ratio);
  const ratioPercent = Math.round(clampedRatio * 100);
  const resolvedSecondaryTitle =
    secondaryTitle && secondaryTitle.trim().length > 0
      ? secondaryTitle
      : labels.secondaryFallbackTitle;

  const startDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const stage = stageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    if (rect.width <= 0) return;

    event.preventDefault();
    cleanupDragRef.current?.();
    if (typeof window !== 'undefined') {
      window.getSelection?.()?.removeAllRanges?.();
    }

    const splitter = event.currentTarget;
    const pointerId = event.pointerId;
    try {
      splitter.setPointerCapture?.(pointerId);
    } catch {
      /* synthetic or unsupported pointer capture */
    }

    const bodyStyle = typeof document !== 'undefined' ? document.body?.style : null;
    const prevUserSelect = bodyStyle?.userSelect ?? '';
    const prevCursor = bodyStyle?.cursor ?? '';
    if (bodyStyle) {
      bodyStyle.userSelect = 'none';
      bodyStyle.cursor = 'col-resize';
    }

    setDragging(true);

    const onMove = (moveEvent: PointerEvent) => {
      const nextRatio = resolveDraggedSplitRatio(
        moveEvent.clientX,
        rect.left,
        rect.width,
        !moveEvent.shiftKey,
      );
      onRatioChange(nextRatio);
    };

    const stop = () => {
      setDragging(false);
      if (bodyStyle) {
        bodyStyle.userSelect = prevUserSelect;
        bodyStyle.cursor = prevCursor;
      }
      try {
        if (splitter.hasPointerCapture?.(pointerId)) {
          splitter.releasePointerCapture?.(pointerId);
        }
      } catch {
        /* ignore release failure */
      }
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
      cleanupDragRef.current = null;
    };

    cleanupDragRef.current = stop;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
  };

  const handleSplitterKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const action = resolveSplitterKeyAction(clampedRatio, event.key, event.shiftKey);
    if (!action) return;
    event.preventDefault();
    if (action.kind === 'reset') {
      onResetRatio();
    } else {
      onRatioChange(action.ratio);
    }
  };

  if (!isSplit) {
    const showDegradedSecondary =
      degraded && focusedPane === 'secondary' && secondaryContent !== null;
    const activeRole: SplitPaneRole = showDegradedSecondary ? 'secondary' : 'primary';

    return (
      <div
        ref={stageRef}
        className={`split-stage split-stage--single${className ? ` ${className}` : ''}`}
        data-split-mode="single"
        data-split-degraded={degraded ? 'true' : 'false'}
        data-focused-pane={activeRole}
        role="region"
        aria-label={labels.stageRegion}
      >
        <section
          className={`split-stage__pane split-stage__pane--${activeRole} is-focused`}
          data-pane={activeRole}
          data-focused="true"
          data-tab-id={
            (activeRole === 'secondary' ? secondaryTabId : primaryTabId) ?? undefined
          }
          aria-label={
            activeRole === 'secondary' ? labels.secondaryPane : labels.primaryPane
          }
          onPointerDownCapture={(event) => {
            if (activeRole === 'primary' || shouldFocusSecondaryPane(event.target)) {
              onFocusPane(activeRole);
            }
          }}
          onFocusCapture={(event) => {
            if (activeRole === 'primary' || shouldFocusSecondaryPane(event.target)) {
              onFocusPane(activeRole);
            }
          }}
        >
          {showDegradedSecondary ? (
            <header className="split-stage__secondary-head">
              <div className="split-stage__secondary-meta">
                <span className="split-stage__focus-dot is-focused" aria-hidden="true" />
                {secondaryLeading ? (
                  <span className="split-stage__secondary-leading">
                    {secondaryLeading}
                  </span>
                ) : null}
                <span
                  className="split-stage__secondary-title"
                  title={resolvedSecondaryTitle}
                >
                  {resolvedSecondaryTitle}
                </span>
              </div>
              <div className="split-stage__secondary-actions">
                <button
                  type="button"
                  className="split-stage__action"
                  aria-label={labels.closeSecondary}
                  title={labels.closeSecondary}
                  data-split-action="close-secondary"
                  onClick={(event) => {
                    event.stopPropagation();
                    onCloseSecondary();
                  }}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </div>
            </header>
          ) : null}
          <div className="split-stage__body">
            {showDegradedSecondary ? secondaryContent : primaryContent}
          </div>
        </section>
      </div>
    );
  }

  const primaryFocused = focusedPane === 'primary';
  const secondaryFocused = focusedPane === 'secondary';
  const stageStyle = {
    '--split-primary-fr': `${clampedRatio}fr`,
    '--split-secondary-fr': `${Math.round((1 - clampedRatio) * 10000) / 10000}fr`,
  } as CSSProperties;

  return (
    <div
      ref={stageRef}
      className={`split-stage split-stage--split${dragging ? ' is-dragging' : ''}${
        className ? ` ${className}` : ''
      }`}
      style={stageStyle}
      data-split-mode="split"
      data-split-degraded="false"
      data-focused-pane={focusedPane}
      data-split-ratio={String(clampedRatio)}
      data-dragging={dragging ? 'true' : 'false'}
      role="region"
      aria-label={labels.stageRegion}
    >
      <section
        className={`split-stage__pane split-stage__pane--primary${
          primaryFocused ? ' is-focused' : ''
        }`}
        data-pane="primary"
        data-focused={primaryFocused ? 'true' : 'false'}
        data-tab-id={primaryTabId ?? undefined}
        aria-label={labels.primaryPane}
        onPointerDownCapture={() => onFocusPane('primary')}
        onFocusCapture={() => onFocusPane('primary')}
      >
        <div className="split-stage__body">{primaryContent}</div>
      </section>

      <div
        className={`split-stage__splitter${
          dragging ? ' split-stage__splitter--active' : ''
        }`}
        role="separator"
        aria-orientation="vertical"
        aria-label={labels.splitterLabel}
        title={labels.splitterLabel}
        aria-valuemin={Math.round(SPLIT_PANE_MIN_RATIO * 100)}
        aria-valuemax={Math.round(SPLIT_PANE_MAX_RATIO * 100)}
        aria-valuenow={ratioPercent}
        aria-valuetext={`${ratioPercent}% / ${100 - ratioPercent}%`}
        data-dragging={dragging ? 'true' : 'false'}
        tabIndex={0}
        onPointerDown={startDrag}
        onDoubleClick={(event) => {
          event.preventDefault();
          onResetRatio();
        }}
        onKeyDown={handleSplitterKeyDown}
      >
        <span className="split-stage__grip" aria-hidden="true" />
      </div>

      <section
        className={`split-stage__pane split-stage__pane--secondary${
          secondaryFocused ? ' is-focused' : ''
        }`}
        data-pane="secondary"
        data-focused={secondaryFocused ? 'true' : 'false'}
        data-tab-id={secondaryTabId ?? undefined}
        aria-label={labels.secondaryPane}
        onPointerDownCapture={(event) => {
          if (shouldFocusSecondaryPane(event.target)) onFocusPane('secondary');
        }}
        onFocusCapture={(event) => {
          if (shouldFocusSecondaryPane(event.target)) onFocusPane('secondary');
        }}
      >
        <header className="split-stage__secondary-head">
          <div className="split-stage__secondary-meta">
            <span
              className={`split-stage__focus-dot${secondaryFocused ? ' is-focused' : ''}`}
              aria-hidden="true"
            />
            {secondaryLeading ? (
              <span className="split-stage__secondary-leading">{secondaryLeading}</span>
            ) : null}
            <span
              className="split-stage__secondary-title"
              title={resolvedSecondaryTitle}
            >
              {resolvedSecondaryTitle}
            </span>
            {secondaryFocused ? (
              <span className="split-stage__focus-badge">{labels.focusedBadge}</span>
            ) : null}
          </div>
          <div className="split-stage__secondary-actions">
            <button
              type="button"
              className="split-stage__action"
              aria-label={labels.swapPanes}
              title={labels.swapPanes}
              data-split-action="swap"
              onClick={(event) => {
                event.stopPropagation();
                onSwapPanes();
              }}
            >
              <ArrowLeftRight size={12} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="split-stage__action"
              aria-label={labels.closeSecondary}
              title={labels.closeSecondary}
              data-split-action="close-secondary"
              onClick={(event) => {
                event.stopPropagation();
                onCloseSecondary();
              }}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        </header>
        <div className="split-stage__body">{secondaryContent}</div>
      </section>
    </div>
  );
}
