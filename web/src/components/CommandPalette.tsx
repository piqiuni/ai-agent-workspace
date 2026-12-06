import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  Columns2,
  Command,
  MessageSquare,
  Moon,
  PanelLeft,
  Plus,
  Search,
  Settings,
  Terminal,
  X,
} from 'lucide-react';
import type { Host, SessionSummary } from '../lib/api';
import { loadThemeMode, setThemeMode, type ThemeMode } from '../lib/prefs';
import {
  isApplePlatform,
  isImeComposing,
  loadShortcutPrefs,
  setSendKeyMode,
} from '../lib/shortcuts';
import {
  isChatActivityId,
  type ActivityId,
  type ActivityRegistration,
} from '../views/shell/activityRegistry';
import { useT } from '../i18n/store';
import '../i18n/settingsCatalogs';

export type CommandPaletteCategory = 'action' | 'domain' | 'session';

export interface CommandPaletteItem {
  id: string;
  category: CommandPaletteCategory;
  title: string;
  subtitle?: string;
  shortcut?: string;
  keywords: string;
  run: () => void;
}

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  activities: readonly ActivityRegistration[];
  activeActivity: ActivityId;
  hosts: readonly Host[];
  sessionsByHost: ReadonlyMap<string, readonly SessionSummary[]>;
  onSelectActivity: (id: ActivityId) => void;
  onSelectSession: (hostId: string, sessionId: string) => void;
  onNewSession: () => void;
  onToggleRail: () => void;
  onOpenTerminal: () => void;
  onToggleSplit?: () => void;
  onOpenSettings: () => void;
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
  activities,
  activeActivity,
  hosts,
  sessionsByHost,
  onSelectActivity,
  onSelectSession,
  onNewSession,
  onToggleRail,
  onOpenTerminal,
  onToggleSplit,
  onOpenSettings,
}: CommandPaletteProps) {
  const { t } = useT();
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const mod = isApplePlatform() ? '⌘' : 'Ctrl';

  const hostNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const host of hosts) map.set(host.id, host.name);
    return map;
  }, [hosts]);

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

    const sessionEntries: SessionSummary[] = [];
    for (const [hostId, hostSessions] of sessionsByHost.entries()) {
      for (const session of hostSessions) {
        if (session.archived) continue;
        sessionEntries.push({ ...session, hostId: session.hostId || hostId });
      }
    }
    sessionEntries.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));

    for (const session of sessionEntries.slice(0, 40)) {
      const hostId = session.hostId ?? '';
      if (!hostId) continue;
      const hostLabel = hostNames.get(hostId) ?? session.hostName ?? hostId;
      list.push({
        id: `session:${hostId}:${session.id}`,
        category: 'session',
        title: session.title || session.id,
        subtitle: [hostLabel, session.provider?.toUpperCase(), session.cwd]
          .filter(Boolean)
          .join(' · '),
        keywords: `session ${session.title ?? ''} ${session.cwd ?? ''} ${hostLabel} ${session.provider ?? ''}`,
        run: () => {
          if (!isChatActivityId(activeActivity)) {
            onSelectActivity('sessions');
          }
          onSelectSession(hostId, session.id);
        },
      });
    }

    return list;
  }, [
    activities,
    activeActivity,
    hostNames,
    mod,
    onNewSession,
    onOpenSettings,
    onOpenTerminal,
    onSelectActivity,
    onSelectSession,
    onToggleRail,
    onToggleSplit,
    sessionsByHost,
    t,
  ]);

  const filtered = useMemo(
    () => filterCommandPaletteItems(items, query).slice(0, 24),
    [items, query],
  );

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActiveIndex(0);
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open]);

  useEffect(() => {
    setActiveIndex((current) => {
      if (filtered.length === 0) return 0;
      return Math.min(current, filtered.length - 1);
    });
  }, [filtered.length]);

  if (!open) return null;

  const execute = (item: CommandPaletteItem | undefined) => {
    if (!item) return;
    onClose();
    item.run();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (filtered.length > 0) setActiveIndex((i) => (i + 1) % filtered.length);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (filtered.length > 0) setActiveIndex((i) => (i - 1 + filtered.length) % filtered.length);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      execute(filtered[activeIndex]);
    }
  };

  const renderIcon = (item: CommandPaletteItem) => {
    if (item.category === 'session') return <MessageSquare size={14} aria-hidden="true" />;
    if (item.id === 'action:new-session') return <Plus size={14} aria-hidden="true" />;
    if (item.id === 'action:toggle-rail') return <PanelLeft size={14} aria-hidden="true" />;
    if (item.id === 'action:open-terminal') return <Terminal size={14} aria-hidden="true" />;
    if (item.id === 'action:toggle-split') return <Columns2 size={14} aria-hidden="true" />;
    if (item.id === 'action:open-settings') return <Settings size={14} aria-hidden="true" />;
    if (item.id === 'action:cycle-theme') return <Moon size={14} aria-hidden="true" />;
    return <Command size={14} aria-hidden="true" />;
  };

  return (
    <div
      className="cmd-palette-layer"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="cmd-palette"
        role="dialog"
        aria-modal="true"
        aria-label={t('settings.palette.title')}
        data-testid="command-palette"
        onKeyDown={handleKeyDown}
      >
        <div className="cmd-palette__head">
          <Search size={14} className="cmd-palette__search-icon" aria-hidden="true" />
          <input
            ref={inputRef}
            type="search"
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
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>

        <div className="cmd-palette__list" role="listbox" aria-label={t('settings.palette.title')}>
          {filtered.length === 0 ? (
            <div className="cmd-palette__empty">{t('settings.palette.empty')}</div>
          ) : (
            filtered.map((item, index) => {
              const selected = index === activeIndex;
              return (
                <button
                  type="button"
                  key={item.id}
                  role="option"
                  aria-selected={selected}
                  className={`cmd-palette__item${selected ? ' is-active' : ''}`}
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => execute(item)}
                >
                  <span className="cmd-palette__icon">{renderIcon(item)}</span>
                  <span className="cmd-palette__copy">
                    <span className="cmd-palette__title">{item.title}</span>
                    {item.subtitle ? (
                      <span className="cmd-palette__subtitle">{item.subtitle}</span>
                    ) : null}
                  </span>
                  <span className="cmd-palette__badge">
                    {item.category === 'session'
                      ? t('settings.palette.groupSession')
                      : item.category === 'domain'
                        ? t('settings.palette.groupDomain')
                        : t('settings.palette.groupAction')}
                  </span>
                  {item.shortcut ? (
                    <kbd className="settings-shortcut-kbd">{item.shortcut}</kbd>
                  ) : null}
                </button>
              );
            })
          )}
        </div>

        <div className="cmd-palette__foot">
          <span>{t('settings.palette.hint')}</span>
        </div>
      </div>
    </div>
  );
}
