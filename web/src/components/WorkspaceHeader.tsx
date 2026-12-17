import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import {
  Bot,
  Folder,
  GitBranch,
  Globe,
  Monitor,
  PanelLeft,
  PanelLeftClose,
  PanelRight,
  SquareTerminal,
} from 'lucide-react';
import { IconButton } from './ui';
import { useT } from '../i18n/store';

export type InspectorMode = 'changes' | 'git' | 'terminal' | 'preview' | 'worker';

export interface WorkspaceHeaderProps {
  title: string;
  railCollapsed: boolean;
  onToggleRail: () => void;
  inspector: InspectorMode;
  inspectorOpen?: boolean;
  onInspector: (mode: InspectorMode) => void;
  inspectorAvailable?: Partial<Record<InspectorMode, boolean>>;
  sessionActions?: ReactNode;
  /** Desktop session tabs embedded in the same 40px band as project/Host. */
  tabs?: ReactNode;
  /** Host identity kept beside the project without adding another header row. */
  contextLabel?: string;
  /** @deprecated Moved to full-width GlobalTopBar in Wave 11. */
  windowControls?: ReactNode;
  /** @deprecated Moved to ActivityBar / MobileTabBar in Sovrel UI v2. */
  approvalCount?: number;
  /** @deprecated Moved to ActivityBar / MobileTabBar in Sovrel UI v2. */
  onOpenInbox?: () => void;
  /** @deprecated Moved to Orchestrate domain in Sovrel UI v2. */
  onOpenTasks?: () => void;
  /** @deprecated Merged into 4-in-1 Inspector switch in Sovrel UI v2. */
  onOpenWorker?: () => void;
  /** @deprecated Moved to ActivityBar / MobileTabBar in Sovrel UI v2. */
  onOpenSettings?: () => void;
  /** @deprecated Moved to ActivityBar / MobileTabBar in Sovrel UI v2. */
  showSettings?: boolean;
}

/**
 * The stable 40px workspace header. Global navigation, cross-host speed pill,
 * and native desktop window controls live in the full-width GlobalTopBar so
 * this bar stays focused on the active workspace and 4-in-1 right Inspector switch.
 */
export function WorkspaceHeader({
  title,
  railCollapsed,
  onToggleRail,
  inspector,
  inspectorOpen = true,
  onInspector,
  inspectorAvailable = {
    changes: true,
    git: true,
    terminal: true,
    preview: true,
    worker: true,
  },
  sessionActions,
  tabs,
  contextLabel,
}: WorkspaceHeaderProps) {
  const { t } = useT();
  const [switchOpen, setSwitchOpen] = useState(false);
  const switchId = useId();
  const switchRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!switchOpen) return;
    const dismiss = (event: Event) => {
      if (!switchRef.current?.contains(event.target as Node)) setSwitchOpen(false);
    };
    const close = () => setSwitchOpen(false);
    window.addEventListener('pointerdown', dismiss);
    window.addEventListener('focusin', dismiss);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('pointerdown', dismiss);
      window.removeEventListener('focusin', dismiss);
      window.removeEventListener('resize', close);
    };
  }, [switchOpen]);
  const choices: Array<[InspectorMode, LucideIcon, string]> = [
    ['changes', PanelRight, t('workspace.inspector.changes')],
    ['git', GitBranch, t('workspace.inspector.git')],
    ['terminal', SquareTerminal, t('workspace.inspector.terminal')],
    ['preview', Globe, t('workspace.inspector.preview')],
    ['worker', Bot, t('workspace.inspector.orchestration')],
  ];

  return (
    <header
      className={`workspace-header${tabs ? ' workspace-header--with-tabs' : ''}`}
      aria-label={t('common.label.workspaceHeader')}
      data-tauri-drag-region=""
    >
      <IconButton
        icon={railCollapsed ? PanelLeft : PanelLeftClose}
        label={
          railCollapsed
            ? t('common.action.expandSidebar')
            : t('common.action.collapseSidebar')
        }
        className="workspace-header__rail"
        data-tauri-drag-region="false"
        onClick={onToggleRail}
      />
      <div
        className="workspace-header__title"
        title={title}
        data-tauri-drag-region=""
      >
        <Folder size={13} aria-hidden="true" />
        <span className="workspace-header__name">{title}</span>
        {contextLabel ? (
          <span className="workspace-header__context" title={contextLabel}>
            <Monitor size={11} aria-hidden="true" />
            <span>{contextLabel}</span>
          </span>
        ) : null}
      </div>
      {tabs ? (
        <div className="workspace-header__tabs" data-tauri-drag-region="false">
          {tabs}
        </div>
      ) : null}
      <div className="workspace-header__actions" data-tauri-drag-region="false">
        {sessionActions}
        <div className="workspace-inspector" ref={switchRef} onKeyDown={(event) => {
          if (switchOpen && event.key === 'Escape') {
            event.stopPropagation();
            setSwitchOpen(false);
            triggerRef.current?.focus();
          }
        }}>
        <button
          ref={triggerRef}
          className="icon-button workspace-inspector__toggle"
          type="button"
          aria-label={t('common.label.inspectorView')}
          title={t('common.label.inspectorView')}
          aria-expanded={switchOpen}
          aria-controls={switchId}
          onClick={() => setSwitchOpen((open) => !open)}
        >
          <PanelRight size={17} aria-hidden="true" />
        </button>
        <div
          id={switchId}
          className="inspector-switch"
          role="group"
          aria-label={t('common.label.inspectorView')}
          data-tauri-drag-region="false"
        >
          {choices.map(([mode, Glyph, label]) => {
            const available = inspectorAvailable[mode] !== false;
            const active = available && inspectorOpen && inspector === mode;
            return (
              <button
                type="button"
                key={mode}
                className={`inspector-switch__button${
                  active ? ' is-active' : ''
                }`}
                data-inspector-mode={mode}
                data-tauri-drag-region="false"
                aria-label={t('workspace.inspector.show', { name: label })}
                aria-pressed={active}
                title={t('workspace.inspector.show', { name: label })}
                disabled={!available}
                onClick={() => {
                  if (switchOpen) {
                    setSwitchOpen(false);
                    triggerRef.current?.focus();
                  }
                  onInspector(mode);
                }}
              >
                <Glyph size={16} aria-hidden="true" />
                <span className="inspector-switch__label">{label}</span>
              </button>
            );
          })}
        </div>
        </div>
      </div>
    </header>
  );
}
