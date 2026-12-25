import { Folder, GitBranch, Layers, Pin } from 'lucide-react';
import type { RecentWorkspaceEntry } from '../lib/recentWorkspaces';
import { useT } from '../i18n/store';

export interface RecentWorkspaceSwitcherProps {
  open: boolean;
  items: readonly RecentWorkspaceEntry[];
  activeIndex: number;
  onHighlight: (index: number) => void;
  onSelect: (entry: RecentWorkspaceEntry) => void;
  onClose: () => void;
}

export function RecentWorkspaceSwitcher({
  open,
  items,
  activeIndex,
  onHighlight,
  onSelect,
  onClose,
}: RecentWorkspaceSwitcherProps) {
  const { t } = useT();
  if (!open) return null;

  return (
    <div
      className="workspace-switcher-layer"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="workspace-switcher"
        role="dialog"
        aria-modal="true"
        aria-label={t('workspace.switcher.title')}
        data-testid="recent-workspace-switcher"
      >
        <div className="workspace-switcher__head">{t('workspace.switcher.title')}</div>
        {items.length === 0 ? (
          <div className="workspace-switcher__empty">{t('workspace.switcher.empty')}</div>
        ) : (
          <div className="workspace-switcher__list" role="listbox" aria-label={t('workspace.switcher.title')}>
            {items.map((item, index) => {
              const active = index === activeIndex;
              const Icon =
                item.kind === 'worktree' ? GitBranch : item.kind === 'task' ? Layers : Folder;
              return (
                <button
                  key={item.workspaceKey}
                  type="button"
                  role="option"
                  aria-selected={active}
                  className={`workspace-switcher__item${active ? ' is-active' : ''}`}
                  data-switcher-workspace={item.workspaceKey}
                  onMouseEnter={() => onHighlight(index)}
                  onClick={() => onSelect(item)}
                >
                  <Icon size={14} aria-hidden="true" className="workspace-switcher__icon" />
                  <span className="workspace-switcher__copy">
                    <span className="workspace-switcher__title">{item.label}</span>
                    {item.hostName || item.cwd ? (
                      <span className="workspace-switcher__meta">
                        {[item.hostName, item.cwd].filter(Boolean).join(' · ')}
                      </span>
                    ) : null}
                  </span>
                  {item.pinned ? (
                    <span
                      className="workspace-switcher__pin"
                      title={t('workspace.noProject.pinnedBadge')}
                      aria-label={t('workspace.noProject.pinnedBadge')}
                    >
                      <Pin size={12} aria-hidden="true" />
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        )}
        <div className="workspace-switcher__hint">{t('workspace.switcher.hint')}</div>
      </div>
    </div>
  );
}
