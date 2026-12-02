import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import {
  Folder,
  Globe,
  Inbox,
  PanelLeft,
  PanelLeftClose,
  PanelRight,
  Settings,
  SquareTerminal,
} from 'lucide-react';
import { IconButton } from './ui';

export type InspectorMode = 'changes' | 'terminal' | 'preview';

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
  inspector,
  inspectorOpen = true,
  onInspector,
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
  inspector: InspectorMode;
  inspectorOpen?: boolean;
  onInspector: (mode: InspectorMode) => void;
  inspectorAvailable?: Partial<Record<InspectorMode, boolean>>;
  onOpenSettings: () => void;
  showSettings?: boolean;
  sessionActions?: ReactNode;
}) {
  const choices: Array<[InspectorMode, LucideIcon, string]> = [
    ['changes', PanelRight, 'Changes'],
    ['terminal', SquareTerminal, 'Terminal'],
    ['preview', Globe, 'Preview'],
  ];

  return (
    <header className="workspace-header" aria-label="Workspace header">
      <IconButton
        icon={railCollapsed ? PanelLeft : PanelLeftClose}
        label={railCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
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
          label={approvalCount ? `Approval inbox, ${approvalCount} needing attention` : 'Approval inbox'}
          badge={approvalCount}
          onClick={onOpenInbox}
        />
        <div className="inspector-switch" role="group" aria-label="Inspector view">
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
                aria-label={`Show ${label}`}
                aria-pressed={active}
                title={`Show ${label}`}
                disabled={!available}
                onClick={() => onInspector(mode)}
              >
                <Glyph size={14} aria-hidden="true" />
              </button>
            );
          })}
        </div>
        {showSettings ? (
          <IconButton icon={Settings} label="Settings" onClick={onOpenSettings} />
        ) : null}
      </div>
    </header>
  );
}
