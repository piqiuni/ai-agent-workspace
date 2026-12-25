import type { ReactNode } from 'react';
import { ChevronRight, Search } from 'lucide-react';
import { AgentSpeedPill } from '../../components/AgentSpeedPill';
import { WindowControls } from '../../components/WindowControls';
import { useT } from '../../i18n/store';

export interface GlobalTopBarProps {
  /** Active domain display label (e.g. Sessions, Nodes, Usage). */
  domainLabel: string;
  /** Optional active workspace or domain subtitle breadcrumb. */
  contextLabel?: string;
  /** Opens the Ctrl+K command palette. */
  onOpenCommandPalette?: () => void;
  /** Optional override for the persistent cross-host speed pill (defaults to AgentSpeedPill). */
  speedSlot?: ReactNode;
  /** Optional override for native desktop window controls (defaults to WindowControls). */
  windowControls?: ReactNode;
}

/**
 * Full-width 40px top application bar spanning 100% of the window above both
 * the 48px Activity Bar and the main stage. Owns the Sovrel brand mark,
 * active domain/workspace breadcrumb, Ctrl+K quick command capsule, persistent
 * cross-host AgentSpeedPill, and desktop WindowControls.
 */
export function GlobalTopBar({
  domainLabel,
  contextLabel,
  onOpenCommandPalette,
  speedSlot,
  windowControls,
}: GlobalTopBarProps) {
  const { t } = useT();
  const trimmedDomain = domainLabel.trim();
  const trimmedContext = (contextLabel ?? '').trim();
  const lowerDomain = trimmedDomain.toLowerCase();
  const lowerContext = trimmedContext.toLowerCase();
  const isRedundantWorkspaceLabel =
    lowerContext === t('console.title.workspace').trim().toLowerCase() ||
    (lowerDomain === t('shell.activity.workspaces').trim().toLowerCase() &&
      lowerContext === t('shell.activity.workspacesShort').trim().toLowerCase());
  const normalizedContext =
    trimmedContext && lowerContext !== lowerDomain && !isRedundantWorkspaceLabel
      ? trimmedContext
      : '';

  return (
    <header
      className="global-top-bar"
      aria-label={t('common.label.globalTopBar')}
      data-testid="global-top-bar"
      data-tauri-drag-region=""
    >
      <div className="global-top-bar__left" data-tauri-drag-region="">
        <span className="global-top-bar__brand" data-tauri-drag-region="">
          <img className="global-top-bar__mark" src="/icons/icon-192.png" alt=""
            width="23" height="23" draggable={false} />
          <span className="global-top-bar__wordmark" data-tauri-drag-region="">
            {t('common.label.footerHint')}
          </span>
        </span>

        <span className="global-top-bar__crumb-sep" aria-hidden="true" data-tauri-drag-region="">
          <ChevronRight size={13} />
        </span>

        <nav className="global-top-bar__breadcrumbs" aria-label={t('common.label.globalTopBar')} data-tauri-drag-region="">
          <span className="global-top-bar__domain" title={domainLabel} data-tauri-drag-region="">
            {domainLabel}
          </span>
          {normalizedContext ? (
            <>
              <span
                className="global-top-bar__crumb-sep global-top-bar__crumb-sep--sub"
                aria-hidden="true"
                data-tauri-drag-region=""
              >
                <ChevronRight size={12} />
              </span>
              <span
                className="global-top-bar__context"
                title={normalizedContext}
                data-tauri-drag-region=""
              >
                {normalizedContext}
              </span>
            </>
          ) : null}
        </nav>
      </div>

      <div className="global-top-bar__center" data-tauri-drag-region="">
        <button
          type="button"
          className="global-top-bar__command"
          data-testid="global-command-trigger"
          data-tauri-drag-region="false"
          aria-label={t('common.action.openCommandPalette')}
          title={t('common.action.openCommandPalette')}
          onClick={onOpenCommandPalette}
          disabled={!onOpenCommandPalette}
        >
          <Search size={15} aria-hidden="true" className="global-top-bar__command-icon" />
          <span className="global-top-bar__command-label">
            {t('common.label.commandSearch')}
          </span>
          <kbd className="global-top-bar__kbd">{t('common.label.commandShortcut')}</kbd>
        </button>
      </div>

      <div className="global-top-bar__right" data-tauri-drag-region="">
        <div className="global-top-bar__speed" data-tauri-drag-region="false">
          {speedSlot === undefined ? <AgentSpeedPill /> : speedSlot}
        </div>
        <div className="global-top-bar__window-controls" data-tauri-drag-region="false">
          {windowControls === undefined ? <WindowControls /> : windowControls}
        </div>
      </div>
    </header>
  );
}
