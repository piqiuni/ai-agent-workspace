import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, ArrowRight, Check, X } from 'lucide-react';
import { useT } from '../../i18n/store';
import {
  markTourCompleted,
  shouldAutoOpenTour,
  SPOTLIGHT_TOUR_OPEN_EVENT,
} from './onboardingState';
import { SPOTLIGHT_TOUR_STEPS, type SpotlightTourStep, type TourPlacement } from './tourSteps';

export interface SpotlightTourProps {
  /** Override auto-open decision for deterministic tests. */
  initialOpen?: boolean;
  /** Optional custom step list. */
  steps?: readonly SpotlightTourStep[];
  /** Fired whenever the tour finishes or is skipped. */
  onClose?: () => void;
}

interface SpotlightRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

interface ResolvedStep {
  step: SpotlightTourStep;
  element: HTMLElement;
  rect: SpotlightRect;
}

const VIEWPORT_MARGIN = 12;
const HIGHLIGHT_PADDING = 5;
const CARD_GAP = 14;
const CARD_WIDTH = 328;
const CARD_EST_HEIGHT = 188;

function isElementVisible(el: HTMLElement): boolean {
  if (typeof window === 'undefined') return false;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
    return false;
  }
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function findStepElement(step: SpotlightTourStep): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  for (const selector of step.selectors) {
    const match = document.querySelector<HTMLElement>(selector);
    if (match && isElementVisible(match)) return match;
  }
  return null;
}

function measureRect(el: HTMLElement): SpotlightRect {
  const r = el.getBoundingClientRect();
  const top = Math.max(0, r.top - HIGHLIGHT_PADDING);
  const left = Math.max(0, r.left - HIGHLIGHT_PADDING);
  const right = Math.min(window.innerWidth, r.right + HIGHLIGHT_PADDING);
  const bottom = Math.min(window.innerHeight, r.bottom + HIGHLIGHT_PADDING);
  return {
    top,
    left,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
}

function computeCardPosition(
  rect: SpotlightRect,
  preferred: TourPlacement,
  cardWidth: number,
  cardHeight: number,
): { top: number; left: number } {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const width = Math.min(cardWidth, vw - VIEWPORT_MARGIN * 2);

  let top = rect.top;
  let left = rect.left;

  const fitsRight = rect.left + rect.width + CARD_GAP + width <= vw - VIEWPORT_MARGIN;
  const fitsLeft = rect.left - CARD_GAP - width >= VIEWPORT_MARGIN;
  const fitsBottom = rect.top + rect.height + CARD_GAP + cardHeight <= vh - VIEWPORT_MARGIN;
  const fitsTop = rect.top - CARD_GAP - cardHeight >= VIEWPORT_MARGIN;

  if (preferred === 'right' && fitsRight) {
    left = rect.left + rect.width + CARD_GAP;
    top = rect.top + rect.height / 2 - cardHeight / 2;
  } else if (preferred === 'left' && fitsLeft) {
    left = rect.left - CARD_GAP - width;
    top = rect.top + rect.height / 2 - cardHeight / 2;
  } else if (preferred === 'bottom' && fitsBottom) {
    left = rect.left + rect.width / 2 - width / 2;
    top = rect.top + rect.height + CARD_GAP;
  } else if (preferred === 'top' && fitsTop) {
    left = rect.left + rect.width / 2 - width / 2;
    top = rect.top - CARD_GAP - cardHeight;
  } else if (fitsBottom) {
    left = rect.left + rect.width / 2 - width / 2;
    top = rect.top + rect.height + CARD_GAP;
  } else if (fitsRight) {
    left = rect.left + rect.width + CARD_GAP;
    top = rect.top;
  } else if (fitsTop) {
    left = rect.left + rect.width / 2 - width / 2;
    top = rect.top - CARD_GAP - cardHeight;
  } else {
    left = vw / 2 - width / 2;
    top = vh / 2 - cardHeight / 2;
  }

  return {
    left: Math.round(Math.min(Math.max(VIEWPORT_MARGIN, left), vw - width - VIEWPORT_MARGIN)),
    top: Math.round(Math.min(Math.max(VIEWPORT_MARGIN, top), vh - cardHeight - VIEWPORT_MARGIN)),
  };
}

/**
 * Interactive spotlight onboarding tour highlighting live workbench surfaces.
 * Automatically skips hidden/missing targets (e.g. collapsed rail or mobile viewports)
 * and persists completion under `sovrel.tour.completed.v1`.
 */
export function SpotlightTour({
  initialOpen,
  steps = SPOTLIGHT_TOUR_STEPS,
  onClose,
}: SpotlightTourProps) {
  const { t } = useT();
  const [open, setOpen] = useState<boolean>(() =>
    initialOpen !== undefined ? initialOpen : shouldAutoOpenTour(),
  );
  const [index, setIndex] = useState(0);
  const [resolved, setResolved] = useState<ResolvedStep[]>([]);
  const [cardSize, setCardSize] = useState({ width: CARD_WIDTH, height: CARD_EST_HEIGHT });
  const cardRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);

  const collectVisibleSteps = useCallback((): ResolvedStep[] => {
    const out: ResolvedStep[] = [];
    for (const step of steps) {
      const el = findStepElement(step);
      if (el) {
        out.push({ step, element: el, rect: measureRect(el) });
      }
    }
    return out;
  }, [steps]);

  const finishTour = useCallback(() => {
    markTourCompleted();
    setOpen(false);
    onClose?.();
  }, [onClose]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onOpen = () => {
      setIndex(0);
      setOpen(true);
    };
    window.addEventListener(SPOTLIGHT_TOUR_OPEN_EVENT, onOpen);
    return () => window.removeEventListener(SPOTLIGHT_TOUR_OPEN_EVENT, onOpen);
  }, []);

  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const refresh = () => {
      const next = collectVisibleSteps();
      if (next.length === 0) {
        setResolved([]);
        return;
      }
      setResolved(next);
      setIndex((curr) => Math.min(curr, next.length - 1));
    };
    const raf = window.requestAnimationFrame(refresh);
    window.addEventListener('resize', refresh);
    window.addEventListener('scroll', refresh, true);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('resize', refresh);
      window.removeEventListener('scroll', refresh, true);
    };
  }, [open, collectVisibleSteps]);

  useEffect(() => {
    if (!open || !cardRef.current) return;
    const r = cardRef.current.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      setCardSize((prev) =>
        Math.abs(prev.width - r.width) > 2 || Math.abs(prev.height - r.height) > 2
          ? { width: r.width, height: r.height }
          : prev,
      );
    }
  }, [open, index, resolved.length]);

  useEffect(() => {
    if (!open) return;
    closeRef.current?.focus();
  }, [open]);

  const current = resolved[index] ?? null;

  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        finishTour();
      } else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        event.preventDefault();
        if (index + 1 < resolved.length) setIndex(index + 1);
        else finishTour();
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (index > 0) setIndex(index - 1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, index, resolved.length, finishTour]);

  const cardPos = useMemo(() => {
    if (!current || typeof window === 'undefined') return { top: 0, left: 0 };
    return computeCardPosition(
      current.rect,
      current.step.placement,
      cardSize.width,
      cardSize.height,
    );
  }, [current, cardSize]);

  if (!open || !current || typeof document === 'undefined') return null;

  // Defer if the blocking onboarding wizard modal is currently open.
  if (document.querySelector('[data-testid="onboarding-wizard"]')) return null;

  const isFirst = index === 0;
  const isLast = index === resolved.length - 1;

  return createPortal(
    <div
      className="spotlight-tour"
      role="dialog"
      aria-modal="true"
      aria-label={t('onboarding.tour.dialogLabel')}
      data-testid="spotlight-tour"
      data-tour-step={current.step.id}
    >
      <div
        className="spotlight-tour__backdrop"
        aria-hidden="true"
        onClick={finishTour}
      />
      <div
        className="spotlight-tour__ring"
        aria-hidden="true"
        style={{
          top: `${current.rect.top}px`,
          left: `${current.rect.left}px`,
          width: `${current.rect.width}px`,
          height: `${current.rect.height}px`,
        }}
      />
      <div
        ref={cardRef}
        className="spotlight-tour__card"
        style={{ top: `${cardPos.top}px`, left: `${cardPos.left}px` }}
      >
        <div className="spotlight-tour__head">
          <span className="spotlight-tour__progress">
            {t('onboarding.tour.progress', {
              current: index + 1,
              total: resolved.length,
            })}
          </span>
          <button
            ref={closeRef}
            type="button"
            className="onboarding-close"
            aria-label={t('onboarding.tour.skip')}
            data-testid="spotlight-tour-close"
            onClick={finishTour}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
        <h3 className="spotlight-tour__title">{t(current.step.titleKey)}</h3>
        <p className="spotlight-tour__desc">{t(current.step.descKey)}</p>
        <p className="spotlight-tour__hint">{t('onboarding.tour.replayHint')}</p>
        <div className="spotlight-tour__foot">
          <button
            type="button"
            className="button button--small button--ghost"
            data-testid="spotlight-tour-skip"
            onClick={finishTour}
          >
            {t('onboarding.tour.skip')}
          </button>
          <div className="spotlight-tour__nav">
            {!isFirst ? (
              <button
                type="button"
                className="button button--small button--ghost"
                data-testid="spotlight-tour-prev"
                onClick={() => setIndex((curr) => Math.max(0, curr - 1))}
              >
                <ArrowLeft size={13} aria-hidden="true" />
                <span>{t('onboarding.tour.prev')}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="button button--small button--accent"
              data-testid={isLast ? 'spotlight-tour-finish' : 'spotlight-tour-next'}
              onClick={() => {
                if (isLast) finishTour();
                else setIndex((curr) => Math.min(resolved.length - 1, curr + 1));
              }}
            >
              <span>
                {isLast ? t('onboarding.tour.finish') : t('onboarding.tour.next')}
              </span>
              {isLast ? (
                <Check size={13} aria-hidden="true" />
              ) : (
                <ArrowRight size={13} aria-hidden="true" />
              )}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
