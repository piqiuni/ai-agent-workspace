import * as React from 'react';
import { AlertTriangle, RefreshCw, X } from 'lucide-react';
import { desktopBridge } from '../lib/desktop';
import { tNow } from '../i18n/store';

interface PopoutErrorBoundaryState {
  error: Error | null;
}

/**
 * Keeps a popout window from becoming a blank surface when a lazy route or a
 * transcript child throws during render.
 */
export class PopoutErrorBoundary extends React.Component<
  { children: React.ReactNode },
  PopoutErrorBoundaryState
> {
  state: PopoutErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): PopoutErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error): void {
    console.error('Popout session view failed', error);
  }

  render(): React.ReactNode {
    if (!this.state.error) return this.props.children;
    return (
      <div className="popout-shell" data-testid="popout-render-error">
        <header className="popout-shell__header" data-tauri-drag-region>
          <div className="popout-shell__identity" data-tauri-drag-region>
            <span className="popout-shell__title">{tNow('popout.error.title')}</span>
          </div>
          <div className="popout-shell__actions" data-tauri-drag-region="false">
            <button
              type="button"
              className="button button--small button--ghost"
              onClick={() => void desktopBridge.window.close()}
            >
              <X size={12} aria-hidden="true" />
              <span>{tNow('popout.error.close')}</span>
            </button>
          </div>
        </header>
        <main className="popout-shell__body popout-shell__route-error">
          <section className="workbench-start session-open-state" role="alert">
            <p className="workbench-start__scope">
              <AlertTriangle size={13} aria-hidden="true" />
              <span>{tNow('popout.error.title')}</span>
            </p>
            <p className="workbench-start__detail">{tNow('popout.error.renderFailed')}</p>
            <div className="session-open-state__actions">
              <button
                type="button"
                className="button button--small button--accent"
                onClick={() => window.location.reload()}
              >
                <RefreshCw size={12} aria-hidden="true" />
                {tNow('popout.error.retry')}
              </button>
            </div>
          </section>
        </main>
      </div>
    );
  }
}
