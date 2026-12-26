import * as React from 'react';
import { Check, ChevronDown, FolderOpen, Sparkles } from 'lucide-react';
import type {
  Host,
  LogicalProject,
  ProviderId,
  QuickWindowMode,
  QuickWindowProjectRef,
} from '../../lib/api';
import { enabledHostProviderIds } from '../../lib/hostProviders';
import { useT } from '../../i18n/store';
import '../../i18n/quickWindowCatalogs';
import {
  QUICK_WINDOW_PROVIDER_LABELS,
  QUICK_WINDOW_PROVIDER_ORDER,
} from './types';

export interface QuickWindowProjectPickerTriggerProps {
  mode: QuickWindowMode;
  targetLabel: string;
  providerLabel: string;
  open: boolean;
  onToggle: () => void;
}

export function QuickWindowProjectPickerTrigger({
  mode,
  targetLabel,
  providerLabel,
  open,
  onToggle,
}: QuickWindowProjectPickerTriggerProps) {
  const { t } = useT();
  return (
    <button
      type="button"
      className={`composer-chip quick-window__project-chip${open ? ' is-active' : ''}`}
      aria-expanded={open}
      aria-haspopup="dialog"
      aria-label={t('quickWindow.composer.projectTrigger')}
      title={`${targetLabel} · ${providerLabel}`}
      data-qw-mode-pill="true"
      data-qw-project-trigger="true"
      onClick={onToggle}
    >
      {mode === 'temporary' ? (
        <Sparkles size={12} aria-hidden="true" />
      ) : (
        <FolderOpen size={12} aria-hidden="true" />
      )}
      <span className="quick-window__project-chip-label">{targetLabel}</span>
      <ChevronDown
        size={12}
        aria-hidden="true"
        className={open ? 'quick-window__chevron--open' : undefined}
      />
    </button>
  );
}

export interface QuickWindowProjectPickerPopoverProps {
  open: boolean;
  mode: QuickWindowMode;
  selectedHostId: string;
  selectedProject: QuickWindowProjectRef | null;
  selectedProvider: 'auto' | ProviderId;
  hosts: readonly Host[];
  logicalProjects: readonly LogicalProject[];
  onClose: () => void;
  onSelectTemporary: () => void;
  onSelectProject: (ref: QuickWindowProjectRef) => void;
  onSelectProvider: (provider: 'auto' | ProviderId) => void;
}

export function QuickWindowProjectPickerPopover({
  open,
  mode,
  selectedHostId,
  selectedProject,
  selectedProvider,
  hosts,
  logicalProjects,
  onClose,
  onSelectTemporary,
  onSelectProject,
  onSelectProvider,
}: QuickWindowProjectPickerPopoverProps) {
  const { t } = useT();
  if (!open) return null;

  const hostNames = new Map(hosts.map((host) => [host.id, host.name]));
  const selectedHost = hosts.find((host) => host.id === selectedHostId) ?? null;
  const enabledProviders = enabledHostProviderIds(selectedHost);

  return (
    <div
      className="quick-window__picker quick-window__picker--upward"
      role="dialog"
      aria-label={t('quickWindow.picker.mode')}
      data-qw-project-popover="true"
    >
      <button
        type="button"
        className={`quick-window__picker-item${
          mode === 'temporary' ? ' quick-window__picker-item--active' : ''
        }`}
        data-qw-pick-temporary="true"
        onClick={() => {
          onSelectTemporary();
          onClose();
        }}
      >
        <span className="quick-window__picker-item-copy">
          <span>{t('quickWindow.picker.temporaryOption')}</span>
        </span>
        {mode === 'temporary' ? (
          <Check size={13} className="quick-window__picker-check" aria-hidden="true" />
        ) : null}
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
                  onClose();
                }}
              >
                <span className="quick-window__picker-item-copy">
                  <strong>{project.name}</strong>
                  <span className="quick-window__picker-sub">
                    {ws?.cwd ?? hostLabel}
                  </span>
                </span>
                {isActive ? (
                  <Check size={13} className="quick-window__picker-check" aria-hidden="true" />
                ) : null}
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
          {QUICK_WINDOW_PROVIDER_ORDER.map((provider) => {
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
                {QUICK_WINDOW_PROVIDER_LABELS[provider]}
              </button>
            );
          })}
        </div>
        {QUICK_WINDOW_PROVIDER_ORDER.some((provider) => !enabledProviders.includes(provider)) ? (
          <span className="quick-window__picker-sub">
            {t('quickWindow.picker.providerDisabled')}
          </span>
        ) : null}
      </div>
    </div>
  );
}
