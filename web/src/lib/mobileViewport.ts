export const MOBILE_KEYBOARD_INSET_THRESHOLD = 100;

export interface MobileViewportSnapshot {
  height: number | null;
  keyboardInset: number;
  keyboardOpen: boolean;
}

export interface MobileVisualViewportLike {
  height: number;
  offsetTop?: number;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

export interface MobileViewportWindowLike {
  innerHeight: number;
  visualViewport?: MobileVisualViewportLike | null;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
}

export interface MobileViewportRootLike {
  style: {
    setProperty: (name: string, value: string) => void;
    removeProperty: (name: string) => void;
  };
  setAttribute: (name: string, value: string) => void;
  removeAttribute: (name: string) => void;
}

export interface MobileViewportDocumentLike {
  documentElement: MobileViewportRootLike;
}

/**
 * Computes mobile viewport height and soft-keyboard inset from VisualViewport
 * when available, falling back cleanly to window.innerHeight.
 */
export function computeMobileViewportMetrics(
  win: Pick<MobileViewportWindowLike, 'innerHeight' | 'visualViewport'>,
  threshold = MOBILE_KEYBOARD_INSET_THRESHOLD,
): MobileViewportSnapshot {
  const innerHeight = Number.isFinite(win.innerHeight) ? win.innerHeight : 0;
  const vv = win.visualViewport;

  if (vv && Number.isFinite(vv.height) && vv.height > 0) {
    const height = Math.round(vv.height);
    const offsetTop = Number.isFinite(vv.offsetTop) ? (vv.offsetTop as number) : 0;
    const rawInset = innerHeight > 0 ? innerHeight - vv.height - offsetTop : 0;
    const keyboardInset = Math.max(0, Math.round(rawInset));
    return {
      height,
      keyboardInset,
      keyboardOpen: keyboardInset > threshold,
    };
  }

  const fallbackHeight = innerHeight > 0 ? Math.round(innerHeight) : null;
  return {
    height: fallbackHeight,
    keyboardInset: 0,
    keyboardOpen: false,
  };
}

/**
 * Applies `--mobile-vh`, `--mobile-kb-inset`, and `data-mobile-keyboard="open"`
 * to the document root element.
 */
export function applyMobileViewportMetrics(
  root: MobileViewportRootLike,
  snapshot: MobileViewportSnapshot,
): void {
  if (snapshot.height !== null && snapshot.height > 0) {
    root.style.setProperty('--mobile-vh', `${snapshot.height}px`);
  } else {
    root.style.removeProperty('--mobile-vh');
  }
  root.style.setProperty('--mobile-kb-inset', `${snapshot.keyboardInset}px`);
  if (snapshot.keyboardOpen) {
    root.setAttribute('data-mobile-keyboard', 'open');
  } else {
    root.removeAttribute('data-mobile-keyboard');
  }
}

export function clearMobileViewportMetrics(root: MobileViewportRootLike): void {
  root.style.removeProperty('--mobile-vh');
  root.style.removeProperty('--mobile-kb-inset');
  root.removeAttribute('data-mobile-keyboard');
}

/**
 * Synchronizes `:root` mobile viewport custom properties with VisualViewport
 * resize/scroll and window resize events. Returns a cleanup disposer.
 */
export function attachMobileViewportSync(
  win: MobileViewportWindowLike | undefined = typeof window !== 'undefined'
    ? window
    : undefined,
  doc: MobileViewportDocumentLike | undefined = typeof document !== 'undefined'
    ? document
    : undefined,
  threshold = MOBILE_KEYBOARD_INSET_THRESHOLD,
): () => void {
  if (!win || !doc?.documentElement) {
    return () => {};
  }

  const root = doc.documentElement;
  let boundVisualViewport: MobileVisualViewportLike | null = null;

  const sync = () => {
    const currentVv = win.visualViewport ?? null;
    if (currentVv !== boundVisualViewport) {
      boundVisualViewport?.removeEventListener?.('resize', sync);
      boundVisualViewport?.removeEventListener?.('scroll', sync);
      boundVisualViewport = currentVv;
      boundVisualViewport?.addEventListener?.('resize', sync);
      boundVisualViewport?.addEventListener?.('scroll', sync);
    }
    const snapshot = computeMobileViewportMetrics(win, threshold);
    applyMobileViewportMetrics(root, snapshot);
  };

  sync();
  win.addEventListener('resize', sync);
  win.addEventListener('orientationchange', sync);

  return () => {
    win.removeEventListener('resize', sync);
    win.removeEventListener('orientationchange', sync);
    boundVisualViewport?.removeEventListener?.('resize', sync);
    boundVisualViewport?.removeEventListener?.('scroll', sync);
    boundVisualViewport = null;
    clearMobileViewportMetrics(root);
  };
}
