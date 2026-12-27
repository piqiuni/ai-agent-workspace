import * as React from 'react';
import {
  Clock,
  ExternalLink,
  Maximize2,
  Minimize2,
  Pin,
  PinOff,
  Plus,
  X,
} from 'lucide-react';
import type { HostStatus, ProviderId, QuickWindowMode } from '../../lib/api';
import { HostStatusDot } from '../../components/HostStatusDot';
import { useT } from '../../i18n/store';
import '../../i18n/dialogCatalogs';
import '../../i18n/quickWindowCatalogs';
import { QUICK_WINDOW_PROVIDER_LABELS } from './types';

export interface QuickWindowHeaderProps {
  mode: QuickWindowMode;
  effectiveProvider: ProviderId | undefined;
  hostName?: string | null;
  hostStatus?: HostStatus | 'auth_required' | 'degraded' | null;
  pinned: boolean;
  expanded: boolean;
  historyOpen: boolean;
  hasSelectedSession: boolean;
  onToggleHistory: () => void;
  onNewChat: () => void;
  onToggleExpand: () => void;
  onTogglePin: () => void;
  onOpenInMain: () => void;
  onHide: () => void;
}

export function QuickWindowHeader({
  mode,
  effectiveProvider,
  hostName,
  hostStatus,
  pinned,
  expanded,
  historyOpen,
  hasSelectedSession,
  onToggleHistory,
  onNewChat,
  onToggleExpand,
  onTogglePin,
  onOpenInMain,
  onHide,
}: QuickWindowHeaderProps) {
  const { t } = useT();
  const modeLabel =
    mode === 'temporary'
      ? t('quickWindow.mode.temporaryBadge')
      : t('quickWindow.mode.project');
  const providerLabel = effectiveProvider
    ? QUICK_WINDOW_PROVIDER_LABELS[effectiveProvider]
    : '';
  const contextParts = [hostName?.trim(), modeLabel].filter(Boolean);
  const badgeTitle = [hostName?.trim(), modeLabel, providerLabel].filter(Boolean).join(' · ');

  return (
    <header className="quick-compose__header" data-tauri-drag-region="">
      <div className="quick-window__header-left" data-tauri-drag-region="false">
        <div className="quick-window__header-group" role="group" aria-label={t('quickWindow.header.groupSession')}>
        <button
          type="button"
          className={`icon-button quick-window__header-icon${historyOpen ? ' quick-window__pill--active' : ''}`}
          aria-pressed={historyOpen}
          title={t('quickWindow.header.history')}
          aria-label={t('quickWindow.header.history')}
          data-qw-history-btn="true"
          onClick={onToggleHistory}
        >
          <Clock size={14} strokeWidth={1.6} aria-hidden="true" />
        </button>

        <button
          type="button"
          className="icon-button quick-window__header-icon"
          data-qw-new-btn="true"
          title={t('quickWindow.header.newChat')}
          aria-label={t('quickWindow.header.newChat')}
          onClick={onNewChat}
        >
          <Plus size={14} strokeWidth={1.6} aria-hidden="true" />
        </button>
        </div>
        <span className="quick-window__header-sep" aria-hidden="true" />
        <span
          className="quick-window__header-badge"
          data-qw-header-badge="true"
          data-tauri-drag-region=""
          title={badgeTitle}
        >
          {hostStatus ? (
            <HostStatusDot status={hostStatus} hostName={hostName ?? undefined} size="sm" />
          ) : null}
          {hostName?.trim() ? (
            <span className="quick-window__header-badge-text">{hostName.trim()}</span>
          ) : null}
          <span className="sr-only">{modeLabel}</span>
        </span>
      </div>

      {/* Dedicated empty drag region so the window is always draggable on desktop. */}
      <div
        className="quick-window__drag-spacer"
        data-tauri-drag-region=""
        data-qw-drag-spacer="true"
        aria-hidden="true"
      />

      <div className="quick-window__header-right" data-tauri-drag-region="false">
        <div className="quick-window__header-group" role="group" aria-label={t('quickWindow.header.groupWindow')}>
        <button
          type="button"
          className="icon-button"
          aria-label={expanded ? t('quickWindow.header.collapse') : t('quickWindow.header.expand')}
          title={expanded ? t('quickWindow.header.collapse') : t('quickWindow.header.expand')}
          data-qw-expand-btn="true"
          onClick={onToggleExpand}
        >
          {expanded ? (
            <Minimize2 size={14} strokeWidth={1.6} aria-hidden="true" />
          ) : (
            <Maximize2 size={14} strokeWidth={1.6} aria-hidden="true" />
          )}
        </button>

        <button
          type="button"
          className={`icon-button${pinned ? ' quick-window__pin--active' : ''}`}
          aria-pressed={pinned}
          aria-label={pinned ? t('quickWindow.header.unpin') : t('quickWindow.header.pin')}
          title={pinned ? t('quickWindow.header.unpin') : t('quickWindow.header.pin')}
          data-qw-pin-btn="true"
          onClick={onTogglePin}
        >
          {pinned ? (
            <Pin size={14} strokeWidth={1.6} aria-hidden="true" />
          ) : (
            <PinOff size={14} strokeWidth={1.6} aria-hidden="true" />
          )}
        </button>

        <button
          type="button"
          className="icon-button"
          disabled={!hasSelectedSession}
          aria-label={t('quickWindow.header.openInMain')}
          title={t('quickWindow.header.openInMain')}
          data-qw-open-main-btn="true"
          onClick={onOpenInMain}
        >
          <ExternalLink size={14} strokeWidth={1.6} aria-hidden="true" />
        </button>
        </div>
        <span className="quick-window__header-sep" aria-hidden="true" />
        <button
          className="icon-button"
          type="button"
          aria-label={t('dialog.quick.close')}
          title={t('dialog.quick.close')}
          data-qw-close-btn="true"
          onClick={onHide}
        >
          <X size={14} strokeWidth={1.6} aria-hidden="true" />
        </button>
      </div>
    </header>
  );
}
