import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import {
  Bot,
  Folder,
  Globe,
  Inbox,
  ListTodo,
  PanelLeft,
  PanelLeftClose,
  PanelRight,
  Settings,
  SquareTerminal,
} from 'lucide-react';
import { IconButton } from './ui';
import { useT } from '../i18n/store';

export type InspectorMode = 'changes' | 'terminal' | 'preview' | 'worker';

/**
 * The stable 40px workspace header. It owns only global Workspace actions;
 * session-specific controls stay in the tab bar so the project name appears
 * exactly once.
 */
export function WorkspaceHeader({
  title,
  railCollapsed,
  onToggleRail,
  approvalCount,
  onOpenInbox,
  onOpenTasks,
  inspector,
  inspectorOpen = true,
  onInspector,
  onOpenWorker,
  inspectorAvailable = { changes: true, terminal: true, preview: true },
  onOpenSettings,
  showSettings = false,
  sessionActions,
}: {
  title: string;
  railCollapsed: boolean;
  onToggleRail: () => void;
  approvalCount: number;
  onOpenInbox: () => void;
  onOpenTasks?: () => void;
  inspector: InspectorMode;
  inspectorOpen?: boolean;
  onInspector: (mode: InspectorMode) => void;
  onOpenWorker?: () => void;
  inspectorAvailable?: Partial<Record<InspectorMode, boolean>>;
  onOpenSettings: () => void;
  showSettings?: boolean;
  sessionActions?: ReactNode;
}) {
  const { t } = useT();
  const choices: Array<[InspectorMode, LucideIcon, string]> = [
    ['changes', PanelRight, t('workspace.inspector.changes')],
    ['terminal', SquareTerminal, t('workspace.inspector.terminal')],
    ['preview', Globe, t('workspace.inspector.preview')],
  ];

  return (
    <header className="workspace-header" aria-label={t('common.label.workspaceHeader')}>
      <IconButton
        icon={railCollapsed ? PanelLeft : PanelLeftClose}
        label={
          railCollapsed ? t('common.action.expandSidebar') : t('common.action.collapseSidebar')
        }
        className="workspace-header__rail"
        onClick={onToggleRail}
      />
      <div className="workspace-header__title" title={title}>
        <Folder size={13} aria-hidden="true" />
        <span className="workspace-header__name">{title}</span>
      </div>
      <div className="workspace-header__actions">
        {sessionActions}
        <IconButton
          icon={Inbox}
          label={
            approvalCount
              ? t('common.label.approvalInboxCount', { count: approvalCount })
              : t('common.label.approvalInbox')
          }
          badge={approvalCount}
          onClick={onOpenInbox}
        />
        {onOpenTasks ? (
          <IconButton
            icon={ListTodo}
            label={t('console.action.tasks')}
            onClick={onOpenTasks}
          />
        ) : null}
        {onOpenWorker ? (
          <IconButton
            icon={Bot}
            label={t('worker.title')}
            onClick={onOpenWorker}
          />
        ) : null}
        <div className="inspector-switch" role="group" aria-label={t('common.label.inspectorView')}>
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
        {showSettings ? (
          <IconButton icon={Settings} label={t('common.label.settings')} onClick={onOpenSettings} />
        ) : null}
      </div>
    </header>
  );
}
