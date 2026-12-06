import { useEffect, useMemo, useRef, useState } from 'react';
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
import { formatRelative } from '../../lib/format';
import {
  SOVREL_CONTEXT_MENU_EVENT,
  type ContextMenuCustomEventDetail,
  type ContextMenuItem,
} from '../../lib/contextMenu';
import { desktopBridge } from '../../lib/desktop';
import type { WorkspaceTabKind } from '../../lib/workspaceTabs';
import type { WorkspaceTabItem } from '../../components/WorkspaceTabBar';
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
  onOpenTerminal: () => void;
  onOpenServices?: () => void;
  onSplitTab?: (tabId: string) => void;
  onLoadArchived?: () => void;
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

export function providerBadgeForSession(session: SessionSummary): {
  cssClass: string;
  label: string;
} {
  const isPaseo = session.source === 'paseo' || session.id.startsWith('paseo:');
  if (isPaseo) return { cssClass: 'paseo', label: 'Paseo' };
  const providerId =
    session.provider ??
    (session.id.startsWith('agy:')
      ? 'agy'
      : session.id.startsWith('claude:')
        ? 'claude-code'
        : 'codex');
  if (providerId === 'claude-code') return { cssClass: 'claude-code', label: 'Claude' };
  if (providerId === 'agy') return { cssClass: 'agy', label: 'AGY' };
  return { cssClass: 'codex', label: 'Codex' };
}

type SessionMarkTone = 'running' | 'done' | 'error' | 'unknown';

function sessionMarkOf(session: SessionSummary): SessionMarkTone {
  if (session.status === 'running' || session.status === 'waiting') return 'running';
  const last = (session.lastTurnStatus ?? '').toLowerCase();
  if (/fail|error/.test(last) || session.status === 'error') return 'error';
  if (/abort|interrupt|cancel/.test(last)) return 'unknown';
  if (/inprogress|running|active/.test(last)) return 'running';
  if (session.status === 'idle') return 'done';
  return 'unknown';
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
 * - Seamless Split / Terminal / Service Preview quick actions.
 */
export function WorkspaceSessionTabBar({
  workspaceName,
  workspaceKey,
  items,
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
  onOpenTerminal,
  onOpenServices,
  onSplitTab,
  onLoadArchived,
}: WorkspaceSessionTabBarProps) {
  const { t } = useT();
  const [compactMenuOpen, setCompactMenuOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(defaultPickerOpen);
  const [pickerTab, setPickerTab] = useState<'active' | 'archived'>('active');
  const [pickerQuery, setPickerQuery] = useState('');

  const navRef = useRef<HTMLElement | null>(null);
  const compactTriggerRef = useRef<HTMLButtonElement | null>(null);
  const pickerRef = useRef<HTMLDivElement | null>(null);
  const pickerTriggerRef = useRef<HTMLButtonElement | null>(null);
  const pickerSearchRef = useRef<HTMLInputElement | null>(null);

  const active = items.find((item) => item.id === activeId) ?? null;
  const hasTerminalTarget = items.some((item) => item.kind !== 'service' && !item.dormant);
  const canSplitActive = Boolean(
    onSplitTab &&
      active &&
      (active.kind === 'agent' || active.kind === 'terminal') &&
      !active.dormant,
  );
  const terminalLabel = hasTerminalTarget
    ? t('common.action.openTerminal')
    : t('common.action.openTerminalEmpty');

  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const onContextMenu = (event: Event) => {
      const detail = (event as CustomEvent<ContextMenuCustomEventDetail>).detail;
      if (!detail || detail.contextType !== 'workspace-tab' || !detail.contextId) return;
      const tab = items.find((entry) => entry.id === detail.contextId);
      if (!tab) return;
      const canSplit =
        Boolean(onSplitTab) &&
        (tab.kind === 'agent' || tab.kind === 'terminal') &&
        !tab.dormant;
      const otherIds = items
        .filter((entry) => entry.id !== tab.id)
        .map((entry) => entry.id);
      const menuItems: ContextMenuItem[] = [
        {
          id: 'tab-close',
          label: t('common.contextMenu.closeTab'),
          icon: 'x',
          onSelect: () => onClose(tab.id),
        },
        {
          id: 'tab-close-others',
          label: t('common.contextMenu.closeOtherTabs'),
          icon: 'x',
          disabled: otherIds.length === 0,
          onSelect: () => {
            if (onCloseOthers) onCloseOthers(tab.id);
            else for (const otherId of otherIds) onClose(otherId);
          },
        },
      ];
      if (canSplit && onSplitTab) {
        menuItems.push({
          id: 'tab-split',
          label: t('common.contextMenu.splitTab'),
          icon: 'columns',
          onSelect: () => onSplitTab(tab.id),
        });
      }
      menuItems.push(
        { kind: 'separator', id: 'tab-sep' },
        {
          id: 'tab-copy-title',
          label: t('common.contextMenu.copyTabTitle'),
          icon: 'copy',
          onSelect: () => desktopBridge.copyText(tab.title),
        },
      );
      detail.setItems(menuItems);
    };
    nav.addEventListener(SOVREL_CONTEXT_MENU_EVENT, onContextMenu);
    return () => nav.removeEventListener(SOVREL_CONTEXT_MENU_EVENT, onContextMenu);
  }, [items, onClose, onCloseOthers, onSplitTab, t]);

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
      if (!target?.closest('.ws-mode-tabs--compact')) setCompactMenuOpen(false);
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
                const badge = providerBadgeForSession(session);
                const mark = sessionMarkOf(session);
                const title = session.title || t('common.label.untitledSession');

                return (
                  <button
                    key={key}
                    type="button"
                    role="listitem"
                    className={`ws-sessions-picker__row${isActive ? ' is-active' : ''}`}
                    data-picker-session-id={session.id}
                    title={title}
                    onClick={() => {
                      onSelectWorkspaceSession(hostId, session.id);
                      setPickerOpen(false);
                    }}
                  >
                    <span className="ws-sessions-picker__row-top">
                      <span className={`provider-label provider-label--${badge.cssClass}`}>
                        {badge.label}
                      </span>
                      <span className="ws-sessions-picker__row-title">{title}</span>
                      {isOpen ? (
                        <span className="workspace-history__open-tag">
                          {t('workspace.history.openTag')}
                        </span>
                      ) : null}
                    </span>
                    <span className="ws-sessions-picker__row-meta">
                      <span className="ws-sessions-picker__row-state">
                        <span className={`session-mark session-mark--${mark}`} aria-hidden="true" />
                        {unread.has(key) && !isActive ? (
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
          {active ? (
            <KindGlyph kind={active.kind} />
          ) : (
            <MessageSquare size={13} aria-hidden="true" />
          )}
          <span className="workspace-tabs__trigger-title">
            {active?.title ?? t('workspace.mode.emptyTabs')}
          </span>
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
              items.map((item) => (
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
                    <KindGlyph kind={item.kind} size={14} />
                    <span className="workspace-tab-menu__title">{item.title}</span>
                  </button>
                  <button
                    type="button"
                    className="workspace-tab-menu__close"
                    aria-label={t('workspace.tabs.close', { name: item.title })}
                    onClick={() => onClose(item.id)}
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                </div>
              ))
            )}
          </div>
        ) : null}
      </nav>
    );
  }

  return (
    <nav
      ref={navRef}
      className="workspace-tabs ws-mode-tabs"
      aria-label={t('workspace.mode.tabBarLabel')}
      data-testid="workspace-session-tabbar"
      data-workspace-key={workspaceKey ?? ''}
    >
      <div className="workspace-tabs__scroll ws-mode-tabs__scroll" role="tablist">
        {items.length === 0 ? (
          <div className="ws-mode-tabs__empty">
            <span className="workspace-tabs__empty">{t('workspace.mode.emptyTabs')}</span>
            <button
              type="button"
              className="ws-mode-tabs__empty-cta"
              onClick={onNewSession}
            >
              <Plus size={12} aria-hidden="true" />
              <span>{t('workspace.mode.emptyTabsAction')}</span>
            </button>
          </div>
        ) : (
          items.map((item) => {
            const selected = item.id === activeId;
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
                data-context-label={item.title}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className="workspace-tab__main"
                  title={item.title}
                  onClick={() => onSelect(item.id)}
                >
                  <KindGlyph kind={item.kind} />
                  <span className="workspace-tab__title">{item.title}</span>
                  {(item.swarmActiveCount ?? 0) > 0 ? (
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
                    aria-label={t('workspace.tabs.split', { name: item.title })}
                    aria-pressed={isSecondary}
                    title={t('workspace.tabs.split', { name: item.title })}
                    onClick={() => onSplitTab?.(item.id)}
                  >
                    <Columns2 size={12} aria-hidden="true" />
                  </button>
                ) : null}
                <button
                  type="button"
                  className="workspace-tab__close"
                  aria-label={t('workspace.tabs.close', { name: item.title })}
                  title={t('workspace.tabs.close', { name: item.title })}
                  onClick={() => onClose(item.id)}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </div>
            );
          })
        )}
      </div>

      <div className="workspace-tabs__actions ws-mode-tabs__actions">
        <IconButton
          icon={Plus}
          label={t('workspace.mode.newChat')}
          variant="accent"
          onClick={onNewSession}
        />
        {sessionsPicker}
        {onSplitTab ? (
          <IconButton
            icon={Columns2}
            label={t('workspace.mode.splitActive')}
            disabled={!canSplitActive}
            onClick={() => {
              if (active) onSplitTab(active.id);
            }}
          />
        ) : null}
        <IconButton
          icon={TerminalSquare}
          label={terminalLabel}
          disabled={!hasTerminalTarget}
          onClick={onOpenTerminal}
        />
        {onOpenServices ? (
          <IconButton
            icon={Globe}
            label={t('workspace.mode.openServices')}
            onClick={onOpenServices}
          />
        ) : null}
      </div>
    </nav>
  );
}
