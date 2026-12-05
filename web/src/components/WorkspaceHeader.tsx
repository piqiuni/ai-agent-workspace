import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import {
  Bot,
  Folder,
  Globe,
  PanelLeft,
  PanelLeftClose,
  PanelRight,
  SquareTerminal,
} from 'lucide-react';
import { IconButton } from './ui';
import { AgentSpeedPill } from './AgentSpeedPill';
import { useT } from '../i18n/store';

export type InspectorMode = 'changes' | 'terminal' | 'preview' | 'worker';

export interface WorkspaceHeaderProps {
  title: string;
  railCollapsed: boolean;
  onToggleRail: () => void;
  inspector: InspectorMode;
  inspectorOpen?: boolean;
  onInspector: (mode: InspectorMode) => void;
  inspectorAvailable?: Partial<Record<InspectorMode, boolean>>;
  sessionActions?: ReactNode;
  /** Frameless desktop window chrome slot reserved for <WindowControls />. */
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
 * The stable 40px workspace header. Global navigation (Approval inbox, Tasks,
 * Settings) lives in the 48px Activity Bar / Mobile Tab Bar so this header
 * stays focused on the active workspace, 4-in-1 right Inspector switch, and
 * optional native desktop window controls.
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
    terminal: true,
    preview: true,
    worker: true,
  },
  sessionActions,
  windowControls,
}: WorkspaceHeaderProps) {
  const { t } = useT();
  const choices: Array<[InspectorMode, LucideIcon, string]> = [
    ['changes', PanelRight, t('workspace.inspector.changes')],
    ['terminal', SquareTerminal, t('workspace.inspector.terminal')],
    ['preview', Globe, t('workspace.inspector.preview')],
    ['worker', Bot, t('workspace.inspector.orchestration')],
  ];

  return (
    <header
      className="workspace-header"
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
      </div>
      <div className="workspace-header__actions" data-tauri-drag-region="false">
        <AgentSpeedPill />
        {sessionActions}
        <div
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
                onClick={() => onInspector(mode)}
              >
                <Glyph size={14} aria-hidden="true" />
              </button>
            );
          })}
        </div>
        {windowControls ? (
          <div
            className="workspace-header__window-controls"
            data-tauri-drag-region="false"
          >
            {windowControls}
          </div>
        ) : null}
      </div>
    </header>
  );
}
