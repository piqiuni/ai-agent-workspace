import { useEffect, useMemo, useRef, useState, type WheelEvent as ReactWheelEvent } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Columns2,
  Globe,
  List,
  MessageSquare,
  Plus,
  Search,
  TerminalSquare,
  X,
} from 'lucide-react';
import type { SessionSummary } from '../../lib/api';
import { liveSwarmCount } from '../../lib/agySwarmModel';
import { formatRelative } from '../../lib/format';
import {
  SOVREL_CONTEXT_MENU_EVENT,
  type ContextMenuCustomEventDetail,
} from '../../lib/contextMenu';
import {
  dispatchSessionKeyboardAction,
  resolveSessionKeyboardAction,
  type SessionContextMenuHandlers,
} from '../../lib/sessionContextMenu';
import { resolveSessionMark } from '../../lib/sessionStatus';
import { sanitizeSessionDisplayTitle } from '../../lib/sessionTitle';
import type { WorkspaceTabKind } from '../../lib/workspaceTabs';
import {
  AgentProviderBadge,
  resolveAgentProvider,
} from '../../components/AgentProviderBadge';
import { SessionPinBadge, SessionTagPills } from '../../components/SessionMarks';
import {
  filterGhostWorkspaceTabs,
  type WorkspaceTabItem,
} from '../../components/WorkspaceTabBar';
import { useRevealWorkspaceTab } from '../../components/useRevealWorkspaceTab';
import { WorkspaceTabOverflowMenu, useTabStripOverflow } from '../../components/WorkspaceTabOverflow';
import { buildWorkspaceTabBarContextMenu } from './workspaceTabMenu';
import type { HistorySessionItem } from '../../components/WorkspaceHistoryMenu';
import { IconButton } from '../../components/ui';
import { useT, type Translator } from '../../i18n/store';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../../styles/components/46-workspace-mode.css');
}

export interface WorkspaceSessionTabBarProps {
  workspaceName: string;
  workspaceKey: string | null;
  items: WorkspaceTabItem[];
  activeId: string | null;
  compact: boolean;
  /** All active (non-archived) sessions belonging to the current workspace. */
  workspaceSessions: readonly HistorySessionItem[];
  /** Optional archived sessions in the current workspace. */
  archivedSessions?: readonly HistorySessionItem[];
  loadingArchived?: boolean;
  openSessionKeys?: ReadonlySet<string>;
  activeSessionKey?: string | null;
  unread?: ReadonlySet<string>;
  secondaryTabId?: string | null;
  defaultPickerOpen?: boolean;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onCloseOthers?: (keepId: string) => void;
  onSelectWorkspaceSession: (hostId: string, sessionId: string) => void;
  onNewSession: () => void;
  /** @deprecated Moved to WorkspaceHeader inspector toolbar to avoid duplicate action rows. */
  onOpenTerminal?: () => void;
  /** @deprecated Moved to WorkspaceHeader inspector toolbar to avoid duplicate action rows. */
  onOpenServices?: () => void;
  onSplitTab?: (tabId: string) => void;
  onLoadArchived?: () => void;
  sessionContextHandlers?: SessionContextMenuHandlers;
}

const KIND_ICON = {
  agent: MessageSquare,
  terminal: TerminalSquare,
  service: Globe,
};

function KindGlyph({ kind, size = 13 }: { kind: WorkspaceTabKind; size?: number }) {
  const Glyph = KIND_ICON[kind];
  return <Glyph size={size} aria-hidden="true" />;
}

function statusLabel(item: WorkspaceTabItem, t: Translator['t']): string {
  if (item.approval) return t('workspace.tabs.statusApproval');
  if (item.running) return t('workspace.tabs.statusRunning');
  if (item.dormant) return t('workspace.tabs.statusDormant');
  return t('workspace.tabs.statusIdle');
}

function tabDisplayTitle(item: WorkspaceTabItem, untitledLabel: string): string {
  if (item.kind !== 'agent') return item.title;
  return sanitizeSessionDisplayTitle(item.title, {
    fallbackText: item.session?.preview,
    cwd: item.session?.cwd,
    updatedAt: item.session?.updatedAt,
    untitledLabel,
  });
}

export function providerBadgeForSession(session: SessionSummary): {
  cssClass: string;
  label: string;
} {
  const resolved = resolveAgentProvider(session);
  return { cssClass: resolved.id, label: resolved.label };
}

/**
 * Pure filter for the "Workspace chats" quick-switch dropdown.
 */
export function filterWorkspacePickerSessions(
  items: readonly HistorySessionItem[],
  query: string,
): HistorySessionItem[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...items];
  return items.filter(({ session, hostName }) => {
    const badge = providerBadgeForSession(session);
    const haystack = [
      session.title,
      session.id,
      session.preview ?? '',
      session.cwd ?? '',
      session.provider ?? '',
      badge.label,
      hostName ?? '',
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(needle);
  });
}

/**
 * Paseo-style top conversation tab bar for "Workspace Chat" mode.
 * Manages all open tabs scoped to the currently selected workspace, paired with:
 * - `+` new chat in current workspace
 * - "Workspace chats" searchable dropdown listing all historical sessions in the workspace
 * Panel tools (Split / Terminal / Services) live solely in WorkspaceHeader to avoid duplicate rows.
 */
export function WorkspaceSessionTabBar({
  workspaceName,
  workspaceKey,
  items: rawItems,
  activeId,
  compact,
  workspaceSessions,
  archivedSessions = [],
  loadingArchived = false,
  openSessionKeys = new Set(),
  activeSessionKey = null,
  unread = new Set(),
  secondaryTabId = null,
  defaultPickerOpen = false,
  onSelect,
  onClose,
  onCloseOthers,
  onSelectWorkspaceSession,
  onNewSession,
  onSplitTab,
  onLoadArchived,
  sessionContextHandlers,
}: WorkspaceSessionTabBarProps) {
  const { t } = useT();
  const items = filterGhostWorkspaceTabs(rawItems, t);
  const [compactMenuOpen, setCompactMenuOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(defaultPickerOpen);
  const [pickerTab, setPickerTab] = useState<'active' | 'archived'>('active');
  const [pickerQuery, setPickerQuery] = useState('');

  const navRef = useRef<HTMLElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  useRevealWorkspaceTab(navRef, activeId, compact, items.length);
  const { visibleItems, overflowItems } = useTabStripOverflow(
    scrollRef,
    items,
    activeId,
    compact,
  );
  const compactTriggerRef = useRef<HTMLButtonElement | null>(null);
  const pickerRef = useRef<HTMLDivElement | null>(null);
  const pickerTriggerRef = useRef<HTMLButtonElement | null>(null);
  const pickerSearchRef = useRef<HTMLInputElement | null>(null);

  const active = items.find((item) => item.id === activeId) ?? null;

  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const onContextMenu = (event: Event) => {
      const detail = (event as CustomEvent<ContextMenuCustomEventDetail>).detail;
      if (!detail || !detail.contextType || !detail.contextId) return;
      const targetEl =
        detail.target instanceof Element
          ? (detail.target.closest('[data-host-id]') as HTMLElement | null)
          : null;
      const menuItems = buildWorkspaceTabBarContextMenu({
        contextType: detail.contextType,
        contextId: detail.contextId,
        targetHostId: targetEl?.dataset.hostId ?? null,
        items,
        workspaceSessions,
        archivedSessions,
        unread,
        activeSessionKey,
        onSelect,
        onClose,
        onCloseOthers,
        onSplitTab,
        onSelectWorkspaceSession,
        onClosePicker: () => setPickerOpen(false),
        sessionContextHandlers,
        t,
      });
      if (menuItems) detail.setItems(menuItems);
    };
    nav.addEventListener(SOVREL_CONTEXT_MENU_EVENT, onContextMenu);
    return () => nav.removeEventListener(SOVREL_CONTEXT_MENU_EVENT, onContextMenu);
  }, [
    activeSessionKey, archivedSessions, items, onClose, onCloseOthers,
    onSelect, onSelectWorkspaceSession, onSplitTab, sessionContextHandlers,
    t, unread, workspaceSessions,
  ]);

  useEffect(() => {
    if (!pickerOpen) return;
    if (pickerTab === 'archived') onLoadArchived?.();
  }, [pickerOpen, pickerTab, workspaceKey]);

  useEffect(() => {
    if (!pickerOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setPickerOpen(false);
      pickerTriggerRef.current?.focus();
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      if (target && pickerRef.current?.contains(target)) return;
      setPickerOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('pointerdown', onPointerDown);
    };
  }, [pickerOpen]);

  useEffect(() => {
    if (!compactMenuOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setCompactMenuOpen(false);
      compactTriggerRef.current?.focus();
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target?.closest('.workspace-tabs__trigger, .workspace-tab-menu')) setCompactMenuOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('pointerdown', onPointerDown);
    };
  }, [compactMenuOpen]);

  const pickerSource = pickerTab === 'archived' ? archivedSessions : workspaceSessions;
  const filteredSessions = useMemo(
    () => filterWorkspacePickerSessions(pickerSource, pickerQuery),
    [pickerSource, pickerQuery],
  );

  const pickerLabel =
    workspaceSessions.length > 0
      ? t('workspace.mode.sessionsTriggerCount', { count: workspaceSessions.length })
      : t('workspace.mode.sessionsTrigger');

  const sessionsPicker = (
    <div className="ws-sessions-picker" ref={pickerRef}>
      <button
        type="button"
        ref={pickerTriggerRef}
        className={`ws-sessions-picker__trigger${pickerOpen ? ' is-open' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={pickerOpen}
        aria-controls="ws-sessions-picker-popover"
        data-workspace-sessions-trigger="true"
        data-header-tooltip={pickerLabel}
        title={pickerLabel}
        onClick={() => {
          const next = !pickerOpen;
          setPickerOpen(next);
          if (next) {
            setPickerQuery('');
            window.setTimeout(() => pickerSearchRef.current?.focus(), 0);
          }
        }}
      >
        <List size={13} aria-hidden="true" />
        <span className="ws-sessions-picker__label">{pickerLabel}</span>
        {pickerOpen ? (
          <ChevronUp size={12} aria-hidden="true" />
        ) : (
          <ChevronDown size={12} aria-hidden="true" />
        )}
      </button>

      {pickerOpen ? (
        <div
          id="ws-sessions-picker-popover"
          className="ws-sessions-picker__popover"
          role="dialog"
          aria-label={t('workspace.mode.sessionsPopoverTitle')}
          data-workspace-sessions-popover="true"
          data-workspace-key={workspaceKey ?? ''}
        >
          <div className="ws-sessions-picker__head">
            <div className="ws-sessions-picker__heading">
              <span className="ws-sessions-picker__title">
                {t('workspace.mode.sessionsPopoverTitle')}
              </span>
              <span className="ws-sessions-picker__scope" title={workspaceName}>
                {workspaceName || t('workspace.history.allWorkspaces')}
              </span>
            </div>

            {onLoadArchived || archivedSessions.length > 0 ? (
              <div className="workspace-history__tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={pickerTab === 'active'}
                  className={`workspace-history__tab${pickerTab === 'active' ? ' is-active' : ''}`}
                  onClick={() => setPickerTab('active')}
                >
                  <span>{t('workspace.history.activeTab')}</span>
                  <span className="workspace-history__tab-count">
                    {workspaceSessions.length}
                  </span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={pickerTab === 'archived'}
                  className={`workspace-history__tab${pickerTab === 'archived' ? ' is-active' : ''}`}
                  onClick={() => {
                    setPickerTab('archived');
                    onLoadArchived?.();
                  }}
                >
                  <span>{t('workspace.history.archivedTab')}</span>
                  {archivedSessions.length > 0 ? (
                    <span className="workspace-history__tab-count">
                      {archivedSessions.length}
                    </span>
                  ) : null}
                </button>
              </div>
            ) : null}
          </div>

          <div className="ws-sessions-picker__search">
            <Search size={13} aria-hidden="true" />
            <input
              ref={pickerSearchRef}
              type="search"
              data-workspace-sessions-search="true"
              value={pickerQuery}
              placeholder={t('workspace.mode.sessionsSearchPlaceholder')}
              aria-label={t('workspace.mode.sessionsSearchPlaceholder')}
              onChange={(event) => setPickerQuery(event.target.value)}
            />
          </div>

          <div className="ws-sessions-picker__list" role="list">
            {pickerTab === 'archived' && loadingArchived && filteredSessions.length === 0 ? (
              <div className="ws-sessions-picker__empty">
                {t('workspace.history.loadingArchived')}
              </div>
            ) : filteredSessions.length === 0 ? (
              <div className="ws-sessions-picker__empty">
                {pickerQuery.trim()
                  ? t('workspace.mode.sessionsEmptySearch')
                  : pickerTab === 'archived'
                    ? t('workspace.history.emptyArchived')
                    : t('workspace.mode.sessionsEmpty')}
              </div>
            ) : (
              filteredSessions.map(({ hostId, session }) => {
                const key = `${hostId}:${session.id}`;
                const isActive = key === activeSessionKey;
                const isOpen = openSessionKeys.has(key);
                const mark = resolveSessionMark(session);
                const showMark = mark === 'running' || mark === 'error';
                const isUnread =
                  session.markedUnread === true || (unread.has(key) && !isActive);
                const title = sanitizeSessionDisplayTitle(session.title, {
                  fallbackText: session.preview,
                  cwd: session.cwd,
                  updatedAt: session.updatedAt,
                  untitledLabel: t('common.label.untitledSession'),
                });

                return (
                  <button
                    key={key}
                    type="button"
                    role="listitem"
                    className={`ws-sessions-picker__row${isActive ? ' is-active' : ''}`}
                    data-picker-session-id={session.id}
                    data-context-type="session"
                    data-context-id={session.id}
                    data-context-label={title}
                    data-host-id={hostId}
                    data-session-id={session.id}
                    title={title}
                    onClick={() => {
                      onSelectWorkspaceSession(hostId, session.id);
                      setPickerOpen(false);
                    }}
                    onKeyDown={(event) => {
                      if (!sessionContextHandlers) return;
                      const action = resolveSessionKeyboardAction(event, {
                        allowSingleKey: true,
                      });
                      if (!action) return;
                      const handled = dispatchSessionKeyboardAction(
                        action,
                        hostId,
                        session,
                        isUnread,
                        {
                          ...sessionContextHandlers,
                          onOpenSession: (h, s) => {
                            onSelectWorkspaceSession(h, s.id);
                            setPickerOpen(false);
                          },
                        },
                      );
                      if (handled) {
                        event.preventDefault();
                        event.stopPropagation();
                      }
                    }}
                  >
                    <span className="ws-sessions-picker__row-top">
                      <AgentProviderBadge session={session} compact />
                      <span className="ws-sessions-picker__row-title">{title}</span>
                      {isOpen ? (
                        <span className="workspace-history__open-tag">
                          {t('workspace.history.openTag')}
                        </span>
                      ) : null}
                    </span>
                    <span className="ws-sessions-picker__row-meta">
                      <span className="ws-sessions-picker__row-state">
                        {showMark ? (
                          <span className={`session-mark session-mark--${mark}`} aria-hidden="true" />
                        ) : null}
                        {isUnread ? (
                          <span
                            className="unread-dot"
                            title={t('common.label.unread')}
                            aria-label={t('common.label.unread')}
                          />
                        ) : null}
                      </span>
                      <span className="session-time">{formatRelative(session.updatedAt)}</span>
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>
      ) : null}
    </div>
  );

  if (compact) {
    return (
      <nav
        ref={navRef}
        className="workspace-tabs workspace-tabs--compact ws-mode-tabs ws-mode-tabs--compact"
        aria-label={t('workspace.mode.tabBarLabel')}
        data-testid="workspace-session-tabbar"
        data-workspace-key={workspaceKey ?? ''}
      >
        <button
          type="button"
          ref={compactTriggerRef}
          className="workspace-tabs__trigger"
          aria-haspopup="menu"
          aria-expanded={compactMenuOpen}
          aria-controls="ws-mode-tab-menu"
          onClick={() => setCompactMenuOpen((open) => !open)}
        >
          {active?.kind === 'agent' && active.session ? (
            <AgentProviderBadge session={active.session} compact />
          ) : active ? (
            <KindGlyph kind={active.kind} />
          ) : (
            <MessageSquare size={13} aria-hidden="true" />
          )}
          <span className="workspace-tabs__trigger-title">
            {active
              ? tabDisplayTitle(active, t('common.label.untitledSession'))
              : t('workspace.mode.emptyTabs')}
          </span>
          {active && (
            <span role="img" aria-label={statusLabel(active, t)} title={statusLabel(active, t)}
              className={`workspace-tab__dot workspace-tab__dot--${active.approval ? 'approval' : active.running ? 'running' : active.dormant ? 'dormant' : 'idle'}`} />
          )}
          {items.length > 0 ? (
            <span className="workspace-tabs__trigger-count">
              {t('workspace.tabs.count', { count: items.length })}
            </span>
          ) : null}
          {compactMenuOpen ? (
            <ChevronUp size={13} aria-hidden="true" />
          ) : (
            <ChevronDown size={13} aria-hidden="true" />
          )}
        </button>
        {sessionsPicker}
        <IconButton
          icon={Plus}
          label={t('workspace.mode.newChat')}
          onClick={onNewSession}
        />
        {compactMenuOpen ? (
          <div className="workspace-tab-menu" id="ws-mode-tab-menu" role="menu">
            {items.length === 0 ? (
              <div className="workspace-tab-menu__empty">{t('workspace.mode.emptyTabs')}</div>
            ) : (
              items.map((item) => {
                const displayTitle = tabDisplayTitle(item, t('common.label.untitledSession'));
                return (
                <div
                  key={item.id}
                  className={`workspace-tab-menu__row${
                    item.id === activeId ? ' is-active' : ''
                  }${item.dormant ? ' is-dormant' : ''}`}
                >
                  <button
                    type="button"
                    className="workspace-tab-menu__main"
                    role="menuitem"
                    onClick={() => {
                      onSelect(item.id);
                      setCompactMenuOpen(false);
                      compactTriggerRef.current?.focus();
                    }}
                  >
                    {item.kind === 'agent' && item.session ? (
                      <AgentProviderBadge session={item.session} compact />
                    ) : (
                      <KindGlyph kind={item.kind} size={14} />
                    )}
                    <span className="workspace-tab-menu__title">{displayTitle}</span>
                  </button>
                  <button
                    type="button"
                    className="workspace-tab-menu__close"
                    aria-label={t('workspace.tabs.close', { name: displayTitle })}
                    onClick={() => onClose(item.id)}
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                </div>
                );
              })
            )}
          </div>
        ) : null}
      </nav>
    );
  }

  const handleStripWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    const strip = event.currentTarget;
    if (strip.scrollWidth <= strip.clientWidth) return;
    if (Math.abs(event.deltaY) <= Math.abs(event.deltaX) || event.deltaY === 0) return;
    event.preventDefault();
    strip.scrollLeft += event.deltaY;
  };

  return (
    <nav
      ref={navRef}
      className="workspace-tabs ws-mode-tabs"
      aria-label={t('workspace.mode.tabBarLabel')}
      data-testid="workspace-session-tabbar"
      data-workspace-key={workspaceKey ?? ''}
    >
      <div
        ref={scrollRef}
        className="workspace-tabs__scroll ws-mode-tabs__scroll"
        role="tablist"
        onWheel={handleStripWheel}
      >
        {items.length === 0 ? (
          <div className="ws-mode-tabs__empty">
            <span className="workspace-tabs__empty">{t('workspace.mode.emptyTabs')}</span>
          </div>
        ) : (
          visibleItems.map((item) => {
            const selected = item.id === activeId;
            const displayTitle = tabDisplayTitle(item, t('common.label.untitledSession'));
            const isSecondary = Boolean(secondaryTabId && item.id === secondaryTabId);
            const canSplit =
              Boolean(onSplitTab) &&
              (item.kind === 'agent' || item.kind === 'terminal') &&
              !item.dormant;
            return (
              <div
                key={item.id}
                className={`workspace-tab ws-mode-tab${selected ? ' is-active' : ''}${
                  isSecondary ? ' is-secondary' : ''
                }${item.dormant ? ' is-dormant' : ''}`}
                data-tab-kind={item.kind}
                data-tab-id={item.id}
                data-split-secondary={isSecondary ? 'true' : undefined}
                data-context-type="workspace-tab"
                data-context-id={item.id}
                data-context-label={displayTitle}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className="workspace-tab__main"
                  title={displayTitle}
                  onClick={() => onSelect(item.id)}
                  onKeyDown={(event) => {
                    if (
                      item.kind !== 'agent' ||
                      !item.hostId ||
                      !item.session ||
                      !sessionContextHandlers
                    ) {
                      return;
                    }
                    const action = resolveSessionKeyboardAction(event, {
                      allowSingleKey: true,
                    });
                    if (!action) return;
                    const handled = dispatchSessionKeyboardAction(
                      action,
                      item.hostId,
                      item.session,
                      Boolean(item.isUnread || item.session.markedUnread),
                      {
                        ...sessionContextHandlers,
                        onToggleArchive: undefined,
                        onOpenSession: () => onSelect(item.id),
                        onOpenSessionInSplit:
                          canSplit && onSplitTab
                            ? () => onSplitTab(item.id)
                            : sessionContextHandlers.onOpenSessionInSplit,
                      },
                    );
                    if (handled) {
                      event.preventDefault();
                      event.stopPropagation();
                    }
                  }}
                >
                  {item.kind === 'agent' && item.session ? (
                    <AgentProviderBadge session={item.session} compact />
                  ) : (
                    <KindGlyph kind={item.kind} />
                  )}
                  <SessionPinBadge pinned={item.session?.pinned} compact />
                  <span className="workspace-tab__title">{displayTitle}</span>
                  <SessionTagPills tags={item.session?.tags} maxVisible={1} compact className="workspace-tab__tags" />
                  {liveSwarmCount(item.swarmActiveCount ?? 0, item.session?.status) > 0 ? (
                    <span
                      className="workspace-tab__swarm"
                      title={t('swarm.badge.tabActive', { count: item.swarmActiveCount ?? 0 })}
                      aria-label={t('swarm.badge.tabActive', {
                        count: item.swarmActiveCount ?? 0,
                      })}
                    >
                      {item.swarmActiveCount}
                    </span>
                  ) : null}
                  <span
                    className={`workspace-tab__dot${
                      item.approval
                        ? ' workspace-tab__dot--approval'
                        : item.running
                          ? ' workspace-tab__dot--running'
                          : item.dormant
                            ? ' workspace-tab__dot--dormant'
                            : ''
                    }`}
                    title={statusLabel(item, t)}
                    aria-label={statusLabel(item, t)}
                    role="img"
                  />
                </button>
                {canSplit ? (
                  <button
                    type="button"
                    className="workspace-tab__split"
                    aria-label={t('workspace.tabs.split', { name: displayTitle })}
                    aria-pressed={isSecondary}
                    title={t('workspace.tabs.split', { name: displayTitle })}
                    onClick={() => onSplitTab?.(item.id)}
                  >
                    <Columns2 size={12} aria-hidden="true" />
                  </button>
                ) : null}
                <button
                  type="button"
                  className="workspace-tab__close"
                  aria-label={t('workspace.tabs.close', { name: displayTitle })}
                  title={t('workspace.tabs.close', { name: displayTitle })}
                  onClick={() => onClose(item.id)}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </div>
            );
          })
        )}
      </div>

      <WorkspaceTabOverflowMenu
        items={overflowItems.map((item) => ({
          id: item.id,
          title: tabDisplayTitle(item, t('common.label.untitledSession')),
          active: item.id === activeId,
          dormant: item.dormant,
          glyph:
            item.kind === 'agent' && item.session ? (
              <AgentProviderBadge session={item.session} compact />
            ) : (
              <KindGlyph kind={item.kind} />
            ),
          statusClass: item.approval
            ? ' workspace-tab__dot--approval'
            : item.running
              ? ' workspace-tab__dot--running'
              : item.dormant
                ? ' workspace-tab__dot--dormant'
                : '',
          statusLabel: statusLabel(item, t),
        }))}
        onSelect={onSelect}
        onClose={onClose}
      />

      <div className="workspace-tabs__actions ws-mode-tabs__actions">
        {items.length > 0 ? (
          <IconButton
            icon={Plus}
            label={t('workspace.mode.newChat')}
            data-header-tooltip={t('workspace.mode.newChat')}
            variant="accent"
            onClick={onNewSession}
          />
        ) : null}
        {sessionsPicker}
      </div>
    </nav>
  );
}
