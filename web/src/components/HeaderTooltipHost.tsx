import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';

const TOOLTIP_SHOW_DELAY_MS = 80;
const VIEWPORT_MARGIN_PX = 8;
const OFFSET_Y_PX = 6;
const TOOLTIP_ID = 'workspace-header-tooltip';

interface TooltipState {
  text: string;
  anchorRect: { left: number; right: number; top: number; bottom: number };
}

function resolveTooltipText(button: HTMLElement): string {
  return (
    button.getAttribute('data-header-tooltip')?.trim() ||
    button.getAttribute('title')?.trim() ||
    button.getAttribute('aria-label')?.trim() ||
    ''
  );
}

function resolveTooltipTarget(
  raw: EventTarget | null,
  container: HTMLElement,
): HTMLElement | null {
  if (!(raw instanceof Element)) return null;
  const candidate = raw.closest<HTMLElement>(
    'button[data-header-tooltip], button[title], button[aria-label], [data-header-tooltip]',
  );
  if (!candidate || !container.contains(candidate)) return null;
  if (candidate.closest('.session-actions__menu, .workspace-header__more-menu, .workspace-history-popover, .ws-sessions-picker__popover, .workspace-tabs__overflow-popover, .workspace-tab-menu')) {
    return null;
  }
  if (candidate.getAttribute('aria-expanded') === 'true') return null;
  if (candidate.getAttribute('aria-haspopup') && container.querySelector('[aria-haspopup][aria-expanded="true"]')) {
    return null;
  }
  return candidate;
}

export function computeHeaderTooltipPosition(input: {
  anchorLeft: number;
  anchorRight: number;
  anchorBottom: number;
  tooltipWidth: number;
  viewportWidth: number;
  margin?: number;
  offsetY?: number;
}): { top: number; left: number } {
  const margin = input.margin ?? VIEWPORT_MARGIN_PX;
  const offsetY = input.offsetY ?? OFFSET_Y_PX;
  const centerX = (input.anchorLeft + input.anchorRight) / 2;
  const desiredLeft = centerX - input.tooltipWidth / 2;
  const maxLeft = Math.max(margin, input.viewportWidth - input.tooltipWidth - margin);
  const left = Math.min(Math.max(margin, desiredLeft), maxLeft);
  return {
    top: Math.round(input.anchorBottom + offsetY),
    left: Math.round(left),
  };
}

export interface HeaderTooltipHostProps {
  containerRef: RefObject<HTMLElement | null>;
}

/**
 * Low-latency portal tooltip host for WorkspaceHeader controls and tab strip
 * actions. Renders on document.body with pointer-events: none so Windows
 * WebView2 `data-tauri-drag-region` ancestors and overflow clipping never
 * suppress hover names.
 */
export function HeaderTooltipHost({ containerRef }: HeaderTooltipHostProps) {
  const [active, setActive] = useState<TooltipState | null>(null);
  const [coords, setCoords] = useState<{ top: number; left: number }>({
    top: 0,
    left: 0,
  });
  const timerRef = useRef<number | null>(null);
  const targetRef = useRef<HTMLElement | null>(null);
  const activeRef = useRef<TooltipState | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  activeRef.current = active;

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const hide = useCallback(() => {
    clearTimer();
    targetRef.current = null;
    setActive(null);
  }, [clearTimer]);

  const scheduleShow = useCallback(
    (target: HTMLElement, immediate = false) => {
      if (typeof window === 'undefined') return;
      const text = resolveTooltipText(target);
      if (!text) {
        hide();
        return;
      }
      targetRef.current = target;
      clearTimer();
      const apply = () => {
        if (
          !target.isConnected ||
          target.getAttribute('aria-expanded') === 'true' ||
          containerRef.current?.querySelector('[aria-haspopup][aria-expanded="true"]')
        ) {
          hide();
          return;
        }
        const rect = target.getBoundingClientRect();
        setActive({
          text,
          anchorRect: {
            left: rect.left,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom,
          },
        });
      };
      if (immediate || activeRef.current !== null) {
        apply();
      } else {
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          apply();
        }, TOOLTIP_SHOW_DELAY_MS);
      }
    },
    [clearTimer, hide],
  );

  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof window === 'undefined') return;

    const onPointerOver = (event: PointerEvent) => {
      const target = resolveTooltipTarget(event.target, container);
      if (!target) {
        hide();
        return;
      }
      if (targetRef.current === target) return;
      scheduleShow(target);
    };
    const onPointerOut = (event: PointerEvent) => {
      if (!targetRef.current) return;
      const next = resolveTooltipTarget(event.relatedTarget, container);
      if (next === targetRef.current) return;
      if (next) scheduleShow(next, true);
      else hide();
    };
    const onFocusIn = (event: FocusEvent) => {
      const target = resolveTooltipTarget(event.target, container);
      if (!target) return;
      scheduleShow(target, true);
    };
    const onFocusOut = () => hide();
    const onPointerDown = () => hide();
    const onClick = () => hide();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') hide();
    };
    const onDismiss = () => hide();

    container.addEventListener('pointerover', onPointerOver);
    container.addEventListener('pointerout', onPointerOut);
    container.addEventListener('focusin', onFocusIn);
    container.addEventListener('focusout', onFocusOut);
    container.addEventListener('pointerdown', onPointerDown, true);
    container.addEventListener('click', onClick, true);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onDismiss);
    window.addEventListener('scroll', onDismiss, true);
    window.addEventListener('blur', onDismiss);
    return () => {
      clearTimer();
      container.removeEventListener('pointerover', onPointerOver);
      container.removeEventListener('pointerout', onPointerOut);
      container.removeEventListener('focusin', onFocusIn);
      container.removeEventListener('focusout', onFocusOut);
      container.removeEventListener('pointerdown', onPointerDown, true);
      container.removeEventListener('click', onClick, true);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onDismiss);
      window.removeEventListener('scroll', onDismiss, true);
      window.removeEventListener('blur', onDismiss);
    };
  }, [clearTimer, containerRef, hide, scheduleShow]);

  useLayoutEffect(() => {
    if (!active || typeof window === 'undefined') return;
    const width = tooltipRef.current?.offsetWidth || Math.min(240, active.text.length * 10 + 16);
    setCoords(
      computeHeaderTooltipPosition({
        anchorLeft: active.anchorRect.left,
        anchorRight: active.anchorRect.right,
        anchorBottom: active.anchorRect.bottom,
        tooltipWidth: width,
        viewportWidth: window.innerWidth,
      }),
    );
  }, [active]);

  if (!active || typeof document === 'undefined' || !document.body) return null;

  return createPortal(
    <div
      ref={tooltipRef}
      id={TOOLTIP_ID}
      role="tooltip"
      className="header-tooltip"
      data-testid="header-tooltip"
      style={{ top: `${coords.top}px`, left: `${coords.left}px` }}
    >
      {active.text}
    </div>,
    document.body,
  );
}
