import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft } from 'lucide-react';
import { useT } from '../../i18n/store';
import { attachMobileViewportSync } from '../../lib/mobileViewport';
import { ActivityBar } from './ActivityBar';
import { GlobalTopBar } from './GlobalTopBar';
import { MobileMoreSheet } from './MobileMoreSheet';
import { MobileTabBar } from './MobileTabBar';
import {
  isChatActivityId,
  resolveActivityRegistration,
  type ActivityId,
  type ActivityRegistration,
} from './activityRegistry';
import type { SettingsGroupId } from '../settings/groups';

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
  onOpenSettings: (group?: SettingsGroupId, section?: string) => void;
  /** Keep-alive sessions workbench subtree: never unmounted when switching domains. */
  sessionsSurface: ReactNode;
  /** Active full-canvas view when activeActivity !== 'sessions'. */
  activeCanvas?: ReactNode;
  canvasTitle?: string;
  canvasSubtitle?: string;
  canvasActions?: ReactNode;
  /** Optional workspace or domain context breadcrumb shown in the full-width top bar. */
  contextLabel?: string;
  /** Opens the Ctrl+K command palette from the global top bar capsule. */
  onOpenCommandPalette?: () => void;
  /** Optional override for the persistent speed pill in GlobalTopBar. */
  speedSlot?: ReactNode;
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
  contextLabel,
  onOpenCommandPalette,
  speedSlot,
  windowControls,
  overlays,
}: ActivityShellProps) {
  const { t } = useT();
  const isSessions = isChatActivityId(activeActivity);
  const activeEntry = resolveActivityRegistration(activities, activeActivity);
  const activeDomainLabel = activeEntry?.labelKey
    ? t(activeEntry.labelKey)
    : activeEntry?.label || canvasTitle || String(activeActivity);
  const topBarContext = isSessions || contextLabel !== canvasSubtitle ? contextLabel : undefined;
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

  const handleOpenSettings = useCallback(
    (group?: SettingsGroupId, section?: string) => {
      setMoreOpen(false);
      onOpenSettings(group, section);
    },
    [onOpenSettings],
  );

  const handleToggleMore = useCallback(() => {
    setMoreOpen((current) => !current);
  }, []);

  const handleCloseMore = useCallback(() => {
    setMoreOpen(false);
  }, []);

  return (
    <div className="activity-shell" data-active-activity={activeActivity}>
      <GlobalTopBar
        domainLabel={activeDomainLabel}
        contextLabel={topBarContext}
        onOpenCommandPalette={onOpenCommandPalette}
        speedSlot={speedSlot}
        windowControls={windowControls}
      />

      <div className="activity-shell__workspace">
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
          onOpenCommandPalette={onOpenCommandPalette}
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
              <header className="activity-canvas-header">
                <button
                  type="button"
                  className="icon-button activity-canvas-header__back"
                  title={t('shell.canvas.backToSessions')}
                  aria-label={t('shell.canvas.backToSessions')}
                  onClick={() => handleSelectActivity('sessions')}
                >
                  <ArrowLeft size={17} aria-hidden="true" />
                </button>
                <div className="activity-canvas-header__heading">
                  <h1 className="activity-canvas-header__title" title={canvasTitle}>{canvasTitle}</h1>
                  {canvasSubtitle ? (
                    <span className="activity-canvas-header__subtitle" title={canvasSubtitle}>
                      {canvasSubtitle}
                    </span>
                  ) : null}
                </div>
                {canvasActions ? (
                  <div className="activity-canvas-header__actions">
                    {canvasActions}
                  </div>
                ) : null}
              </header>
              <div className="activity-canvas-body">{activeCanvas}</div>
            </section>
          ) : null}
        </div>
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
