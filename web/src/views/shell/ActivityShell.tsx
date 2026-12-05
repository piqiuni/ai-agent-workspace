import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft } from 'lucide-react';
import { WindowControls } from '../../components/WindowControls';
import { useT } from '../../i18n/store';
import { attachMobileViewportSync } from '../../lib/mobileViewport';
import { ActivityBar } from './ActivityBar';
import { MobileMoreSheet } from './MobileMoreSheet';
import { MobileTabBar } from './MobileTabBar';
import type { ActivityId, ActivityRegistration } from './activityRegistry';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../../styles/components/31-activity-shell.css');
}

export interface ActivityShellProps {
  activities: readonly ActivityRegistration[];
  activeActivity: ActivityId;
  onSelectActivity: (id: ActivityId) => void;
  attentionCount: number;
  inboxLabel: string;
  inboxOpen?: boolean;
  settingsOpen?: boolean;
  onOpenInbox: () => void;
  onOpenSettings: () => void;
  /** Keep-alive sessions workbench subtree: never unmounted when switching domains. */
  sessionsSurface: ReactNode;
  /** Active full-canvas view when activeActivity !== 'sessions'. */
  activeCanvas?: ReactNode;
  canvasTitle?: string;
  canvasSubtitle?: string;
  canvasActions?: ReactNode;
  windowControls?: ReactNode;
  /** Modals and drawers mounted at the shell root so they overlay any domain. */
  overlays?: ReactNode;
}

/**
 * Top-level Sovrel UI v2 shell. Keeps the Sessions workbench mounted and hidden
 * via CSS/hidden attribute while full-canvas views (Orchestrate, Nodes,
 * Extensions, Usage) are active so active terminals, SSE streams, and scroll
 * offsets survive domain switches with zero reload.
 */
export function ActivityShell({
  activities,
  activeActivity,
  onSelectActivity,
  attentionCount,
  inboxLabel,
  inboxOpen = false,
  settingsOpen = false,
  onOpenInbox,
  onOpenSettings,
  sessionsSurface,
  activeCanvas = null,
  canvasTitle = '',
  canvasSubtitle = '',
  canvasActions,
  windowControls,
  overlays,
}: ActivityShellProps) {
  const { t } = useT();
  const isSessions = activeActivity === 'sessions';
  const [moreOpen, setMoreOpen] = useState(false);
  const moreButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => attachMobileViewportSync(), []);

  useEffect(() => {
    if (inboxOpen || settingsOpen) {
      setMoreOpen(false);
    }
  }, [inboxOpen, settingsOpen]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const desktopQuery = window.matchMedia('(min-width: 768px)');
    const handleMediaChange = (event: MediaQueryListEvent) => {
      if (event.matches) {
        setMoreOpen(false);
      }
    };
    desktopQuery.addEventListener?.('change', handleMediaChange);
    return () => {
      desktopQuery.removeEventListener?.('change', handleMediaChange);
    };
  }, []);

  const handleSelectActivity = useCallback(
    (id: ActivityId) => {
      setMoreOpen(false);
      onSelectActivity(id);
    },
    [onSelectActivity],
  );

  const handleOpenInbox = useCallback(() => {
    setMoreOpen(false);
    onOpenInbox();
  }, [onOpenInbox]);

  const handleOpenSettings = useCallback(() => {
    setMoreOpen(false);
    onOpenSettings();
  }, [onOpenSettings]);

  const handleToggleMore = useCallback(() => {
    setMoreOpen((current) => !current);
  }, []);

  const handleCloseMore = useCallback(() => {
    setMoreOpen(false);
  }, []);

  return (
    <div className="activity-shell" data-active-activity={activeActivity}>
      <ActivityBar
        activities={activities}
        activeActivity={activeActivity}
        onSelectActivity={handleSelectActivity}
        attentionCount={attentionCount}
        inboxLabel={inboxLabel}
        inboxOpen={inboxOpen}
        settingsOpen={settingsOpen}
        onOpenInbox={handleOpenInbox}
        onOpenSettings={handleOpenSettings}
      />

      <div className="activity-shell__stage">
        <div
          className={`activity-shell__sessions${isSessions ? '' : ' is-hidden'}`}
          hidden={!isSessions}
          aria-hidden={!isSessions || undefined}
          data-sessions-keepalive="true"
        >
          {sessionsSurface}
        </div>

        {!isSessions ? (
          <section
            key={activeActivity}
            className="activity-shell__canvas"
            aria-label={canvasTitle || String(activeActivity)}
            data-activity-canvas={activeActivity}
          >
            <header className="activity-canvas-header" data-tauri-drag-region="">
              <button
                type="button"
                className="button button--small button--ghost activity-canvas-header__back"
                data-tauri-drag-region="false"
                onClick={() => handleSelectActivity('sessions')}
              >
                <ArrowLeft size={13} aria-hidden="true" />
                <span>{t('shell.canvas.backToSessions')}</span>
              </button>
              <div className="activity-canvas-header__heading" data-tauri-drag-region="">
                <h1 className="activity-canvas-header__title">{canvasTitle}</h1>
                {canvasSubtitle ? (
                  <span className="activity-canvas-header__subtitle">
                    {canvasSubtitle}
                  </span>
                ) : null}
              </div>
              <div className="activity-canvas-header__actions" data-tauri-drag-region="false">
                {canvasActions}
                {windowControls === undefined ? <WindowControls /> : windowControls}
              </div>
            </header>
            <div className="activity-canvas-body">{activeCanvas}</div>
          </section>
        ) : null}
      </div>

      <MobileTabBar
        activeActivity={activeActivity}
        onSelectActivity={handleSelectActivity}
        attentionCount={attentionCount}
        inboxLabel={inboxLabel}
        inboxOpen={inboxOpen}
        settingsOpen={settingsOpen}
        moreOpen={moreOpen}
        onOpenInbox={handleOpenInbox}
        onOpenMore={handleToggleMore}
        onOpenSettings={handleOpenSettings}
        moreButtonRef={moreButtonRef}
      />

      <MobileMoreSheet
        open={moreOpen}
        activities={activities}
        activeActivity={activeActivity}
        settingsOpen={settingsOpen}
        onSelectActivity={handleSelectActivity}
        onOpenSettings={handleOpenSettings}
        onClose={handleCloseMore}
        returnFocusRef={moreButtonRef}
      />

      {overlays}
    </div>
  );
}
