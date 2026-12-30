import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  Archive,
  ArchiveRestore,
  Clock,
  Columns2,
  Command,
  Folder,
  MessageSquare,
  Moon,
  PanelLeft,
  Plus,
  Search,
  Settings,
  Terminal,
  X,
} from 'lucide-react';
import {
  type Host,
  type LogicalProject,
  type ProviderId,
  type SessionSummary,
  type TaskWorkspace,
  type Workspace,
} from '../lib/api';
import {
  splitHighlightSegments,
  type ArchiveFilterMode,
} from '../lib/sessionSearch';
import { loadThemeMode, setThemeMode, type ThemeMode } from '../lib/prefs';
import { useDialogFocus } from '../lib/dialogFocus';
import {
  isApplePlatform,
  isImeComposing,
  loadShortcutPrefs,
  setSendKeyMode,
} from '../lib/shortcuts';
import {
  type ActivityId,
  type ActivityRegistration,
} from '../views/shell/activityRegistry';
import { CommandPaletteFilters } from './CommandPaletteFilters';
import { useCommandPaletteSessions } from './useCommandPaletteSessions';
import { useT } from '../i18n/store';
import '../i18n/settingsCatalogs';
import '../i18n/namingCatalogs';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../styles/components/93-recent-search-naming.css');
}

export type CommandPaletteCategory = 'action' | 'domain' | 'session';
export type CommandPaletteTab = 'all' | 'recent' | 'archived';

export interface CommandPaletteArchivedItem {
  id: string;
  kind: 'workspace' | 'task-workspace' | 'session';
  title: string;
  subtitle?: string;
  keywords: string;
  onRestore: () => void;
}

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  initialTab?: CommandPaletteTab;
  activities: readonly ActivityRegistration[];
  activeActivity: ActivityId;
  hosts: readonly Host[];
  sessionsByHost: ReadonlyMap<string, readonly SessionSummary[]>;
  archivedSessionsByHost?: ReadonlyMap<string, readonly SessionSummary[]>;
  logicalProjects?: readonly LogicalProject[];
  workspaces?: readonly Workspace[];
  taskWorkspaces?: readonly TaskWorkspace[];
  onSelectActivity: (id: ActivityId) => void;
  onSelectSession: (hostId: string, sessionId: string) => void;
  onRestoreSession?: (hostId: string, session: SessionSummary) => void;
  onRestoreWorkspace?: (workspace: Workspace) => void;
  onRestoreTaskWorkspace?: (workspace: TaskWorkspace) => void;
  onNewSession: () => void;
  onToggleRail: () => void;
  onOpenTerminal: () => void;
  onToggleSplit?: () => void;
  onOpenSettings: () => void;
}

export interface CommandPaletteItem {
  id: string;
  category: CommandPaletteCategory;
  title: string;
  subtitle?: string;
  snippet?: string | null;
  deepMatch?: boolean;
  archived?: boolean;
  highlightTerms?: string[];
  shortcut?: string;
  keywords: string;
  run: () => void;
}

export function filterCommandPaletteItems(
  items: readonly CommandPaletteItem[],
  query: string,
): CommandPaletteItem[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return [...items];
  const terms = trimmed.split(/\s+/).filter(Boolean);
  return items.filter((item) => {
    const haystack = `${item.title} ${item.subtitle ?? ''} ${item.keywords}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

function nextThemeMode(current: ThemeMode): ThemeMode {
  if (current === 'dark') return 'light';
  if (current === 'light') return 'system';
  return 'dark';
}

export function CommandPalette({
  open,
  onClose,
  initialTab = 'all',
  activities,
  activeActivity,
  hosts,
  sessionsByHost,
  archivedSessionsByHost,
  logicalProjects = [],
  workspaces = [],
  taskWorkspaces = [],
  onSelectActivity,
  onSelectSession,
  onRestoreSession,
  onRestoreWorkspace,
  onRestoreTaskWorkspace,
  onNewSession,
  onToggleRail,
  onOpenTerminal,
  onToggleSplit,
  onOpenSettings,
}: CommandPaletteProps) {
  const { t } = useT();
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [activeTab, setActiveTab] = useState<CommandPaletteTab>(initialTab);
  const [paletteHost, setPaletteHost] = useState('all');
  const [paletteProject, setPaletteProject] = useState('all');
  const [paletteProvider, setPaletteProvider] = useState<ProviderId | 'all'>('all');
  const [paletteArchive, setPaletteArchive] = useState<ArchiveFilterMode>('active');
  const listId = useId();
  const activeRef = useRef<HTMLDivElement>(null);
  const { dialogRef, close, onKeyDown: navigateDialog } = useDialogFocus<HTMLDivElement>(
    onClose, open ? '.cmd-palette__input' : undefined,
  );
  const mod = isApplePlatform() ? '⌘' : 'Ctrl';

  const hostNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const host of hosts) map.set(host.id, host.name);
    return map;
  }, [hosts]);

  const rankedSessionItems = useCommandPaletteSessions({
    open,
    activeTab,
    activeActivity,
    query,
    hosts,
    hostNames,
    sessionsByHost,
    archivedSessionsByHost,
    logicalProjects,
    workspaces,
    paletteHost,
    paletteProject,
    paletteProvider,
    paletteArchive,
    onSelectActivity,
    onSelectSession,
  });

  const items = useMemo<CommandPaletteItem[]>(() => {
    const list: CommandPaletteItem[] = [
      {
        id: 'action:new-session',
        category: 'action',
        title: t('settings.palette.newSession'),
        shortcut: `${mod}+N`,
        keywords: 'new session chat codex claude agy create 新建 会话',
        run: onNewSession,
      },
      {
        id: 'action:toggle-rail',
        category: 'action',
        title: t('settings.palette.toggleRail'),
        shortcut: `${mod}+B`,
        keywords: 'sidebar rail workspace collapse expand 折叠 侧栏',
        run: onToggleRail,
      },
      {
        id: 'action:open-terminal',
        category: 'action',
        title: t('settings.palette.toggleTerminal'),
        shortcut: `${mod}+\``,
        keywords: 'terminal shell console cli 终端',
        run: onOpenTerminal,
      },
      {
        id: 'action:open-settings',
        category: 'action',
        title: t('settings.palette.openSettings'),
        shortcut: `${mod}+,`,
        keywords: 'settings preferences theme font shortcut 设置 偏好',
        run: onOpenSettings,
      },
      {
        id: 'action:cycle-theme',
        category: 'action',
        title: t('settings.palette.cycleTheme'),
        keywords: 'theme dark light system skin 切换 主题 深色 浅色',
        run: () => {
          setThemeMode(nextThemeMode(loadThemeMode()));
        },
      },
      {
        id: 'action:toggle-send-key',
        category: 'action',
        title: t('settings.palette.toggleSendKey'),
        keywords: 'enter ctrl+enter send key shortcut 发送 快捷键',
        run: () => {
          const current = loadShortcutPrefs();
          setSendKeyMode(current.sendKeyMode === 'enter' ? 'ctrl-enter' : 'enter');
        },
      },
    ];

    if (onToggleSplit) {
      list.splice(3, 0, {
        id: 'action:toggle-split',
        category: 'action',
        title: t('settings.palette.toggleSplit'),
        shortcut: `${mod}+\\`,
        keywords: 'split pane dual column 分屏 双栏',
        run: onToggleSplit,
      });
    }

    activities.forEach((activity, index) => {
      const label = activity.labelKey
        ? t(activity.labelKey)
        : activity.label ?? String(activity.id);
      list.push({
        id: `domain:${activity.id}`,
        category: 'domain',
        title: label,
        subtitle:
          activity.id === activeActivity ? t('settings.palette.currentDomain') : undefined,
        shortcut: index < 9 ? `Alt+${index + 1}` : undefined,
        keywords: `domain switch ${activity.id} ${label} 切域${activity.id === 'workspaces' ? ' workspace paseo 工作区对话 工作区' : ''}`,
        run: () => onSelectActivity(activity.id),
      });
    });

    return list;
  }, [
    activities,
    activeActivity,
    mod,
    onNewSession,
    onOpenSettings,
    onOpenTerminal,
    onSelectActivity,
    onToggleRail,
    onToggleSplit,
    t,
  ]);

  const archivedItems = useMemo<CommandPaletteArchivedItem[]>(() => {
    const list: CommandPaletteArchivedItem[] = [];
    for (const ws of workspaces) {
      if (!ws.archived) continue;
      const hostLabel = hostNames.get(ws.hostId) ?? ws.hostId;
      const folderName = ws.cwd.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).at(-1) || ws.cwd;
      list.push({
        id: `archived-ws:${ws.id}`,
        kind: 'workspace',
        title: folderName,
        subtitle: [t('workspace.palette.archivedWorkspace'), hostLabel, ws.cwd].filter(Boolean).join(' · '),
        keywords: `workspace archived restore ${folderName} ${ws.cwd} ${hostLabel}`,
        onRestore: () => onRestoreWorkspace?.(ws),
      });
    }
    for (const tw of taskWorkspaces) {
      if (!tw.archived) continue;
      const hostLabel = hostNames.get(tw.hostId) ?? tw.hostId;
      const dir = tw.worktreePath || tw.projectCwd;
      list.push({
        id: `archived-tw:${tw.id}`,
        kind: 'task-workspace',
        title: tw.title,
        subtitle: [t('workspace.palette.archivedWorkspace'), hostLabel, dir].filter(Boolean).join(' · '),
        keywords: `workspace task archived restore ${tw.title} ${dir} ${hostLabel}`,
        onRestore: () => onRestoreTaskWorkspace?.(tw),
      });
    }
    const seenSessions = new Set<string>();
    const sources = [sessionsByHost, archivedSessionsByHost].filter(
      (src): src is ReadonlyMap<string, readonly SessionSummary[]> => Boolean(src),
    );
    for (const sourceMap of sources) {
      for (const [hostId, hostSessions] of sourceMap.entries()) {
        const hostLabel = hostNames.get(hostId) ?? hostId;
        for (const session of hostSessions) {
          if (!session.archived) continue;
          const key = `${hostId}:${session.id}`;
          if (seenSessions.has(key)) continue;
          seenSessions.add(key);
          list.push({
            id: `archived-session:${key}`,
            kind: 'session',
            title: session.title || session.id,
            subtitle: [t('workspace.palette.archivedSession'), hostLabel, session.provider?.toUpperCase(), session.cwd]
              .filter(Boolean)
              .join(' · '),
            keywords: `session archived restore ${session.title ?? ''} ${session.cwd ?? ''} ${hostLabel}`,
            onRestore: () => onRestoreSession?.(hostId, session),
          });
        }
      }
    }
    return list;
  }, [
    archivedSessionsByHost,
    hostNames,
    onRestoreSession,
    onRestoreTaskWorkspace,
    onRestoreWorkspace,
    sessionsByHost,
    t,
    taskWorkspaces,
    workspaces,
  ]);

  const filteredArchived = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) return archivedItems;
    const terms = trimmed.split(/\s+/).filter(Boolean);
    return archivedItems.filter((item) => {
      const haystack = `${item.title} ${item.subtitle ?? ''} ${item.keywords}`.toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
  }, [archivedItems, query]);

  const filtered = useMemo(() => {
    if (activeTab === 'recent') return rankedSessionItems.slice(0, 40);
    const trimmed = query.trim();
    const actionMatches = filterCommandPaletteItems(items, trimmed);
    if (trimmed) {
      return [...rankedSessionItems.slice(0, 20), ...actionMatches.slice(0, 12)].slice(0, 28);
    }
    return [...actionMatches.slice(0, 12), ...rankedSessionItems.slice(0, 12)].slice(0, 24);
  }, [activeTab, items, query, rankedSessionItems]);

  const visibleCount = activeTab === 'archived' ? filteredArchived.length : filtered.length;

  useLayoutEffect(() => {
    if (!open) return;
    setQuery('');
    setActiveIndex(0);
    setActiveTab(initialTab);
  }, [open, initialTab]);

  useEffect(() => {
    if (!open || !activeRef.current) return;
    if (activeIndex === 0) activeRef.current.closest('[role="listbox"]')?.scrollTo(0, 0);
    else activeRef.current.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, query, open, activeTab]);

  useEffect(() => {
    setActiveIndex((current) => {
      if (visibleCount === 0) return 0;
      return Math.min(current, visibleCount - 1);
    });
  }, [visibleCount]);

  if (!open) return null;

  const execute = (item: CommandPaletteItem | undefined) => {
    if (!item) return;
    close();
    item.run();
  };

  const executeArchived = (item: CommandPaletteArchivedItem | undefined) => {
    if (!item) return;
    item.onRestore();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isImeComposing(event)) return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'y') {
      event.preventDefault();
      setActiveTab((tab) => (tab === 'archived' ? 'all' : 'archived'));
      setActiveIndex(0);
      return;
    }
    if (event.key === 'Escape' || event.key === 'Tab') {
      event.stopPropagation();
      navigateDialog(event);
      return;
    }
    if (!(event.target instanceof HTMLInputElement)) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (visibleCount > 0) setActiveIndex((i) => (i + 1) % visibleCount);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (visibleCount > 0) setActiveIndex((i) => (i - 1 + visibleCount) % visibleCount);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      if (activeTab === 'archived') executeArchived(filteredArchived[activeIndex]);
      else execute(filtered[activeIndex]);
    }
  };

  const renderIcon = (item: CommandPaletteItem) => {
    if (item.category === 'domain') {
      const Icon = activities.find((activity) => item.id === `domain:${activity.id}`)?.icon ?? Command;
      return <Icon size={16} aria-hidden="true" />;
    }
    if (item.category === 'session') return <MessageSquare size={14} aria-hidden="true" />;
    if (item.id === 'action:new-session') return <Plus size={14} aria-hidden="true" />;
    if (item.id === 'action:toggle-rail') return <PanelLeft size={14} aria-hidden="true" />;
    if (item.id === 'action:open-terminal') return <Terminal size={14} aria-hidden="true" />;
    if (item.id === 'action:toggle-split') return <Columns2 size={14} aria-hidden="true" />;
    if (item.id === 'action:open-settings') return <Settings size={14} aria-hidden="true" />;
    if (item.id === 'action:cycle-theme') return <Moon size={14} aria-hidden="true" />;
    return <Command size={14} aria-hidden="true" />;
  };

  const renderHighlightedText = (text: string, terms: readonly string[] | undefined) => {
    if (!terms || terms.length === 0) return text;
    return splitHighlightSegments(text, terms).map((seg, idx) =>
      seg.highlighted ? (
        <mark key={idx} className="search-hl">
          {seg.text}
        </mark>
      ) : (
        <span key={idx}>{seg.text}</span>
      ),
    );
  };

  const renderOption = (item: CommandPaletteItem, index: number) => {
    const selected = index === activeIndex;
    return (
      <div
        key={item.id}
        id={`${listId}-${index}`}
        ref={selected ? activeRef : undefined}
        title={[item.title, item.subtitle].filter(Boolean).join('\n')}
        role="option"
        aria-selected={selected}
        className={`cmd-palette__item${selected ? ' is-active' : ''}`}
        onMouseMove={() => setActiveIndex(index)}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => execute(item)}
      >
        <span className="cmd-palette__icon">{renderIcon(item)}</span>
        <span className="cmd-palette__copy">
          <span className="cmd-palette__title">
            {renderHighlightedText(item.title, item.highlightTerms)}
            {item.archived ? (
              <span className="recent-archived-pill">{t('rail.filter.archivedBadge')}</span>
            ) : null}
            {item.deepMatch ? (
              <span className="recent-archived-pill">{t('palette.search.deepBadge')}</span>
            ) : null}
          </span>
          {item.subtitle ? <span className="cmd-palette__subtitle">{item.subtitle}</span> : null}
          {item.snippet && item.highlightTerms && item.highlightTerms.length > 0 ? (
            <span className="paseo-search-row__snippet">
              {renderHighlightedText(item.snippet, item.highlightTerms)}
            </span>
          ) : null}
        </span>
        {item.shortcut ? <kbd className="settings-shortcut-kbd">{item.shortcut}</kbd> : null}
      </div>
    );
  };

  return (
    <div
      className="cmd-palette-layer"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div
        className="cmd-palette"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={t('settings.palette.title')}
        data-testid="command-palette"
        onKeyDown={handleKeyDown}
      >
        <div className="cmd-palette__head">
          <Search size={18} className="cmd-palette__search-icon" aria-hidden="true" />
          <input
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-autocomplete="list"
            aria-controls={listId}
            aria-activedescendant={filtered[activeIndex] ? `${listId}-${activeIndex}` : undefined}
            className="cmd-palette__input"
            value={query}
            placeholder={t('settings.palette.placeholder')}
            aria-label={t('settings.palette.placeholder')}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
          />
          <button
            type="button"
            className="icon-button"
            aria-label={t('common.action.close')}
            title={t('common.action.close')}
            onClick={close}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>

        <div className="cmd-palette__tabs" role="tablist" aria-label={t('workspace.palette.tabBarLabel')}>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'all'}
            data-testid="cmd-palette-tab-all"
            className={`cmd-palette__tab${activeTab === 'all' ? ' is-active' : ''}`}
            onClick={() => {
              setActiveTab('all');
              setActiveIndex(0);
            }}
          >
            <span>{t('workspace.palette.tabAll')}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'recent'}
            data-testid="cmd-palette-tab-recent"
            className={`cmd-palette__tab${activeTab === 'recent' ? ' is-active' : ''}`}
            onClick={() => {
              setActiveTab('recent');
              setActiveIndex(0);
            }}
          >
            <Clock size={12} aria-hidden="true" />
            <span>{t('palette.tab.recent')}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'archived'}
            data-testid="cmd-palette-tab-archived"
            className={`cmd-palette__tab${activeTab === 'archived' ? ' is-active' : ''}`}
            onClick={() => {
              setActiveTab('archived');
              setActiveIndex(0);
            }}
          >
            <Archive size={12} aria-hidden="true" />
            <span>{t('workspace.palette.tabArchived')}</span>
            {archivedItems.length > 0 ? (
              <span className="cmd-palette__tab-count">{archivedItems.length}</span>
            ) : null}
            <kbd className="settings-shortcut-kbd">{`${mod}+Y`}</kbd>
          </button>
        </div>

        {activeTab !== 'archived' ? (
          <CommandPaletteFilters
            hosts={hosts}
            logicalProjects={logicalProjects}
            paletteHost={paletteHost}
            paletteProject={paletteProject}
            paletteArchive={paletteArchive}
            paletteProvider={paletteProvider}
            onHostChange={setPaletteHost}
            onProjectChange={setPaletteProject}
            onArchiveChange={setPaletteArchive}
            onProviderChange={setPaletteProvider}
          />
        ) : null}

        <div className="cmd-palette__list" id={listId} role="listbox" aria-label={t('settings.palette.title')}>
          {activeTab === 'archived' ? (
            filteredArchived.length === 0 ? (
              <div className="cmd-palette__empty" data-testid="cmd-palette-archived-empty">
                {t('workspace.palette.archivedEmpty')}
              </div>
            ) : (
              filteredArchived.map((item, index) => {
                const selected = index === activeIndex;
                return (
                  <div
                    key={item.id}
                    id={`${listId}-${index}`}
                    ref={selected ? activeRef : undefined}
                    role="option"
                    aria-selected={selected}
                    data-archived-item-id={item.id}
                    className={`cmd-palette__item${selected ? ' is-active' : ''}`}
                    onMouseMove={() => setActiveIndex(index)}
                  >
                    <span className="cmd-palette__icon">
                      {item.kind === 'session' ? (
                        <MessageSquare size={14} aria-hidden="true" />
                      ) : (
                        <Folder size={14} aria-hidden="true" />
                      )}
                    </span>
                    <span className="cmd-palette__copy">
                      <span className="cmd-palette__title">{item.title}</span>
                      {item.subtitle ? <span className="cmd-palette__subtitle">{item.subtitle}</span> : null}
                    </span>
                    <button
                      type="button"
                      className="cmd-palette__restore-btn"
                      data-testid="cmd-palette-restore"
                      aria-label={t('workspace.palette.restore')}
                      onClick={(event) => {
                        event.stopPropagation();
                        item.onRestore();
                      }}
                    >
                      <ArchiveRestore size={12} aria-hidden="true" />
                      <span>{t('workspace.palette.restore')}</span>
                    </button>
                  </div>
                );
              })
            )
          ) : filtered.length === 0 ? (
            <div className="cmd-palette__empty">{t('settings.palette.empty')}</div>
          ) : (
            (['action', 'domain', 'session'] as const).map((category) => {
              const start = filtered.findIndex((item) => item.category === category);
              if (start === -1) return null;
              const label = category === 'session' ? t('settings.palette.groupSession')
                : category === 'domain' ? t('settings.palette.groupDomain')
                : t('settings.palette.groupAction');
              return (
                <div role="group" aria-label={label} key={category}>
                  <div className="cmd-palette__group" aria-hidden="true">{label}</div>
                  {filtered.map((item, index) => item.category === category ? renderOption(item, index) : null)}
                </div>
              );
            })
          )}
        </div>

      </div>
    </div>
  );
}
