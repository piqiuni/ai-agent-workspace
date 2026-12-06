import { useEffect, useState, type JSX, type MouseEvent } from 'react';
import { useT } from '../i18n/store';
import type { Locale } from '../i18n/types';
import { desktopBridge, type DesktopWindowController } from '../lib/desktop';

if (typeof import.meta !== 'undefined' && import.meta.env) {
  void import('../styles/components/30-window-chrome.css');
}

export interface WindowControlsProps {
  className?: string;
}

export interface WindowControlsLabels {
  group: string;
  minimize: string;
  maximize: string;
  restore: string;
  close: string;
}

const WINDOW_CONTROL_LABELS: Record<Locale, WindowControlsLabels> = {
  'zh-CN': {
    group: '窗口控制',
    minimize: '最小化',
    maximize: '最大化',
    restore: '还原窗口',
    close: '关闭（隐藏到托盘）',
  },
  'en-US': {
    group: 'Window controls',
    minimize: 'Minimize',
    maximize: 'Maximize',
    restore: 'Restore window',
    close: 'Close (hide to tray)',
  },
};

export function getWindowControlLabels(locale: Locale): WindowControlsLabels {
  return WINDOW_CONTROL_LABELS[locale] ?? WINDOW_CONTROL_LABELS['en-US'];
}

export function bindWindowMaximizedState(
  controller: Pick<DesktopWindowController, 'isMaximized' | 'subscribeMaximized'>,
  onChange: (maximized: boolean) => void,
): () => void {
  let cancelled = false;
  let unsubscribe: (() => void) | null = null;

  void controller
    .isMaximized()
    .then((initial) => {
      if (!cancelled) onChange(Boolean(initial));
    })
    .catch(() => {});

  void controller
    .subscribeMaximized((next) => {
      if (!cancelled) onChange(Boolean(next));
    })
    .then((cleanup) => {
      if (cancelled) {
        cleanup();
      } else {
        unsubscribe = cleanup;
      }
    })
    .catch(() => {});

  return () => {
    cancelled = true;
    unsubscribe?.();
    unsubscribe = null;
  };
}

export async function toggleWindowMaximizedState(
  controller: Pick<DesktopWindowController, 'toggleMaximize' | 'isMaximized'>,
  onChange: (maximized: boolean) => void,
): Promise<boolean> {
  await controller.toggleMaximize();
  const next = await controller.isMaximized();
  onChange(Boolean(next));
  return Boolean(next);
}

export interface WindowControlsViewProps {
  className?: string;
  locale: Locale;
  maximized: boolean;
  onMinimize: () => void;
  onToggleMaximize: () => void;
  onClose: () => void;
}

function stopDoubleClickPropagation(event: MouseEvent<HTMLButtonElement>): void {
  event.stopPropagation();
}

function stopMouseDownPropagation(event: MouseEvent<HTMLButtonElement>): void {
  event.stopPropagation();
}

export function WindowControlsView({
  className,
  locale,
  maximized,
  onMinimize,
  onToggleMaximize,
  onClose,
}: WindowControlsViewProps): JSX.Element {
  const labels = getWindowControlLabels(locale);
  const maximizeLabel = maximized ? labels.restore : labels.maximize;
  const rootClassName = className ? `window-controls ${className}` : 'window-controls';

  return (
    <div
      className={rootClassName}
      role="group"
      aria-label={labels.group}
      data-tauri-drag-region="false"
      data-window-controls="true"
    >
      <button
        type="button"
        className="window-controls__button window-controls__button--minimize"
        aria-label={labels.minimize}
        title={labels.minimize}
        data-tauri-drag-region="false"
        data-window-action="minimize"
        onMouseDown={stopMouseDownPropagation}
        onClick={onMinimize}
        onDoubleClick={stopDoubleClickPropagation}
      >
        <svg
          className="window-controls__icon window-controls__icon--crisp"
          viewBox="0 0 10 10"
          width="10"
          height="10"
          shapeRendering="crispEdges"
          focusable="false"
          aria-hidden="true"
        >
          <line x1="1" y1="5.5" x2="9" y2="5.5" vectorEffect="non-scaling-stroke" />
        </svg>
      </button>
      <button
        type="button"
        className="window-controls__button window-controls__button--maximize"
        aria-label={maximizeLabel}
        title={maximizeLabel}
        aria-pressed={maximized}
        data-tauri-drag-region="false"
        data-window-action="maximize"
        data-maximized={maximized ? 'true' : 'false'}
        onMouseDown={stopMouseDownPropagation}
        onClick={onToggleMaximize}
        onDoubleClick={stopDoubleClickPropagation}
      >
        {maximized ? (
          <svg
            className="window-controls__icon window-controls__icon--crisp"
            viewBox="0 0 10 10"
            width="10"
            height="10"
            shapeRendering="crispEdges"
            focusable="false"
            aria-hidden="true"
          >
            <path d="M3.5 1.5h5v5" vectorEffect="non-scaling-stroke" />
            <rect x="1.5" y="3.5" width="5" height="5" vectorEffect="non-scaling-stroke" />
          </svg>
        ) : (
          <svg
            className="window-controls__icon window-controls__icon--crisp"
            viewBox="0 0 10 10"
            width="10"
            height="10"
            shapeRendering="crispEdges"
            focusable="false"
            aria-hidden="true"
          >
            <rect x="1.5" y="1.5" width="7" height="7" vectorEffect="non-scaling-stroke" />
          </svg>
        )}
      </button>
      <button
        type="button"
        className="window-controls__button window-controls__button--close"
        aria-label={labels.close}
        title={labels.close}
        data-tauri-drag-region="false"
        data-window-action="close"
        onMouseDown={stopMouseDownPropagation}
        onClick={onClose}
        onDoubleClick={stopDoubleClickPropagation}
      >
        <svg
          className="window-controls__icon window-controls__icon--diagonal"
          viewBox="0 0 10 10"
          width="10"
          height="10"
          shapeRendering="geometricPrecision"
          focusable="false"
          aria-hidden="true"
        >
          <path d="M1.5 1.5L8.5 8.5M8.5 1.5L1.5 8.5" vectorEffect="non-scaling-stroke" />
        </svg>
      </button>
    </div>
  );
}

export function WindowControls(props?: WindowControlsProps): JSX.Element | null {
  const { locale } = useT();
  const hasNativeShell = desktopBridge.hasNativeShell;
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    if (!hasNativeShell) return;
    return bindWindowMaximizedState(desktopBridge.window, setMaximized);
  }, [hasNativeShell]);

  if (!hasNativeShell) {
    return null;
  }

  return (
    <WindowControlsView
      className={props?.className}
      locale={locale}
      maximized={maximized}
      onMinimize={() => {
        void desktopBridge.window.minimize();
      }}
      onToggleMaximize={() => {
        void toggleWindowMaximizedState(desktopBridge.window, setMaximized);
      }}
      onClose={() => {
        void desktopBridge.window.close();
      }}
    />
  );
}
