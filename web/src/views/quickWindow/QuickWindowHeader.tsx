import * as React from 'react';
import {
  ChevronDown,
  ExternalLink,
  History,
  Maximize2,
  Minimize2,
  Pin,
  PinOff,
  Plus,
  Sparkles,
  X,
} from 'lucide-react';
import type {
  Host,
  LogicalProject,
  ProviderId,
  QuickWindowMode,
  QuickWindowProjectRef,
} from '../../lib/api';
import { useT } from '../../i18n/store';
import { enabledHostProviderIds } from '../../lib/hostProviders';
import '../../i18n/dialogCatalogs';
import '../../i18n/quickWindowCatalogs';

const PROVIDER_LABELS: Record<ProviderId, string> = {
  codex: 'Codex',
  agy: 'AGY',
  'claude-code': 'Claude Code',
};

const PROVIDERS: readonly ProviderId[] = ['codex', 'agy', 'claude-code'];

export interface QuickWindowHeaderProps {
  mode: QuickWindowMode;
  selectedHostId: string;
  selectedProject: QuickWindowProjectRef | null;
  selectedProvider: 'auto' | ProviderId;
  effectiveProvider: ProviderId | undefined;
  hosts: Host[];
  logicalProjects: LogicalProject[];
  pinned: boolean;
  expanded: boolean;
  historyOpen: boolean;
  pickerOpen: boolean;
  hasSelectedSession: boolean;
  onToggleHistory: () => void;
  onNewChat: () => void;
  onTogglePicker: () => void;
  onClosePicker: () => void;
  onSelectTemporary: () => void;
  onSelectProject: (ref: QuickWindowProjectRef) => void;
  onSelectProvider: (provider: 'auto' | ProviderId) => void;
  onToggleExpand: () => void;
  onTogglePin: () => void;
  onOpenInMain: () => void;
  onHide: () => void;
}

export function QuickWindowHeader({
  mode,
  selectedHostId,
  selectedProject,
  selectedProvider,
  effectiveProvider,
  hosts,
  logicalProjects,
  pinned,
  expanded,
  historyOpen,
  pickerOpen,
  hasSelectedSession,
  onToggleHistory,
  onNewChat,
  onTogglePicker,
  onClosePicker,
  onSelectTemporary,
  onSelectProject,
  onSelectProvider,
  onToggleExpand,
  onTogglePin,
  onOpenInMain,
  onHide,
}: QuickWindowHeaderProps) {
  const { t } = useT();
  const anchor = React.useRef<HTMLDivElement>(null);
  const trigger = React.useRef<HTMLButtonElement>(null);
  React.useEffect(() => {
    if (!pickerOpen) return;
    const dismiss = (event: Event) => {
      if (event.target instanceof Node && !anchor.current?.contains(event.target)) onClosePicker();
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
    };
  }, [pickerOpen, onClosePicker]);
  const hostNames = new Map(hosts.map((host) => [host.id, host.name]));
  const matchedProject = selectedProject?.logicalProjectId
    ? logicalProjects.find((project) => project.id === selectedProject.logicalProjectId)
    : undefined;
  const targetLabel =
    mode === 'temporary'
      ? t('quickWindow.mode.temporary')
      : matchedProject?.name ?? selectedProject?.cwd ?? hostNames.get(selectedHostId) ?? t('quickWindow.mode.project');
  const providerLabel =
    selectedProvider === 'auto'
      ? effectiveProvider
        ? `${t('quickWindow.picker.providerHeading').split(' ')[0]} · ${PROVIDER_LABELS[effectiveProvider]}`
        : 'Auto'
      : PROVIDER_LABELS[selectedProvider];
  const selectedHost = hosts.find((host) => host.id === selectedHostId) ?? null;
  const enabledProviders = enabledHostProviderIds(selectedHost);

  return (
    <header className="quick-compose__header" data-tauri-drag-region="">
      <div className="quick-window__header-left" data-tauri-drag-region="false">
        <button
          type="button"
          className={`quick-window__pill${historyOpen ? ' quick-window__pill--active' : ''}`}
          aria-pressed={historyOpen}
          title={t('quickWindow.header.history')}
          aria-label={t('quickWindow.header.history')}
          data-qw-history-btn="true"
          onClick={onToggleHistory}
        >
          <History size={13} aria-hidden="true" />
          <span>{t('quickWindow.header.history')}</span>
        </button>

        <button
          type="button"
          className="quick-window__pill"
          data-qw-new-btn="true"
          title={t('quickWindow.header.newChat')}
          aria-label={t('quickWindow.header.newChat')}
          onClick={onNewChat}
        >
          <Plus size={13} aria-hidden="true" />
          <span>{t('quickWindow.header.newChat')}</span>
        </button>

        <div className="quick-window__picker-anchor" ref={anchor} onKeyDown={(event) => {
          if (pickerOpen && event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            onClosePicker();
            trigger.current?.focus();
          }
        }}>
          <button
            ref={trigger}
            type="button"
            className="quick-window__pill quick-window__pill--mode"
            aria-expanded={pickerOpen}
            title={`${targetLabel} · ${providerLabel}`}
            aria-haspopup="dialog"
            aria-label={t('quickWindow.picker.mode')}
            data-qw-mode-pill="true"
            onClick={onTogglePicker}
          >
            {mode === 'temporary' ? (
              <span className="quick-window__mode-badge">{t('quickWindow.mode.temporaryBadge')}</span>
            ) : (
              <>
                <Sparkles size={14} aria-hidden="true" />
                <span className="quick-window__mode-text">{targetLabel}</span>
              </>
            )}
            <span className="quick-window__mode-provider">{providerLabel}</span>
            <ChevronDown size={12} aria-hidden="true" />
          </button>

          {pickerOpen ? (
            <div className="quick-window__picker" role="dialog" aria-label={t('quickWindow.picker.mode')}>
              <button
                type="button"
                className={`quick-window__picker-item${
                  mode === 'temporary' ? ' quick-window__picker-item--active' : ''
                }`}
                data-qw-pick-temporary="true"
                onClick={() => {
                  onSelectTemporary();
                  onClosePicker();
                }}
              >
                <span>{t('quickWindow.picker.temporaryOption')}</span>
              </button>

              {logicalProjects.length > 0 ? (
                <div className="quick-window__picker-section">
                  <div className="quick-window__picker-label">
                    {t('quickWindow.picker.projectHeading')}
                  </div>
                  {logicalProjects.map((project) => {
                    const ws = project.workspaces[0] ?? null;
                    const hostId = ws?.hostId ?? selectedHostId;
                    const hostLabel = hostNames.get(hostId) ?? hostId;
                    const isActive =
                      mode === 'project' && selectedProject?.logicalProjectId === project.id;
                    return (
                      <button
                        key={project.id}
                        type="button"
                        className={`quick-window__picker-item${
                          isActive ? ' quick-window__picker-item--active' : ''
                        }`}
                        data-qw-pick-project={project.id}
                        title={`${project.name} · ${ws?.cwd ?? hostLabel}`}
                        onClick={() => {
                          onSelectProject({
                            hostId,
                            logicalProjectId: project.id,
                            workspaceId: ws?.id ?? null,
                            cwd: ws?.cwd ?? null,
                          });
                          onClosePicker();
                        }}
                      >
                        <strong>{project.name}</strong>
                        <span className="quick-window__picker-sub">
                          {ws?.cwd ?? hostLabel}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : null}

              <div className="quick-window__picker-section">
                <div className="quick-window__picker-label">
                  {t('quickWindow.picker.providerHeading')}
                </div>
                <div className="quick-window__provider-chips">
                  <button
                    type="button"
                    className={`quick-window__chip${
                      selectedProvider === 'auto' ? ' quick-window__chip--active' : ''
                    }`}
                    onClick={() => onSelectProvider('auto')}
                  >
                    Auto
                  </button>
                  {PROVIDERS.map((provider) => {
                    const enabled = enabledProviders.includes(provider);
                    return (
                    <button
                      key={provider}
                      type="button"
                      className={`quick-window__chip${
                        selectedProvider === provider ? ' quick-window__chip--active' : ''
                      }`}
                      data-qw-pick-provider={provider}
                      disabled={!enabled}
                      title={enabled ? undefined : t('quickWindow.picker.providerDisabled')}
                      onClick={() => onSelectProvider(provider)}
                    >
                      {PROVIDER_LABELS[provider]}
                    </button>
                    );
                  })}
                </div>
                {PROVIDERS.some((provider) => !enabledProviders.includes(provider)) ? (
                  <span className="quick-window__picker-sub">
                    {t('quickWindow.picker.providerDisabled')}
                  </span>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
      </div>

      <div className="quick-window__header-right" data-tauri-drag-region="false">
        <button
          type="button"
          className="icon-button"
          aria-label={expanded ? t('quickWindow.header.collapse') : t('quickWindow.header.expand')}
          title={expanded ? t('quickWindow.header.collapse') : t('quickWindow.header.expand')}
          data-qw-expand-btn="true"
          onClick={onToggleExpand}
        >
          {expanded ? <Minimize2 size={14} aria-hidden="true" /> : <Maximize2 size={14} aria-hidden="true" />}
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
          {pinned ? <Pin size={14} aria-hidden="true" /> : <PinOff size={14} aria-hidden="true" />}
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
          <ExternalLink size={14} aria-hidden="true" />
        </button>

        <button
          className="icon-button"
          type="button"
          aria-label={t('dialog.quick.close')}
          title={t('dialog.quick.close')}
          data-qw-close-btn="true"
          onClick={onHide}
        >
          <X size={15} aria-hidden="true" />
        </button>
      </div>
    </header>
  );
}
