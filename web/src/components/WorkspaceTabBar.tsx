import { useEffect, useRef, useState, type ReactNode, type WheelEvent as ReactWheelEvent } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Columns2,
  Globe,
  MessageSquare,
  Plus,
  TerminalSquare,
  X,
} from 'lucide-react';
import type { SessionSummary } from '../lib/api';
import { liveSwarmCount } from '../lib/agySwarmModel';
import type { WorkspaceTabKind } from '../lib/workspaceTabs';
import {
  SOVREL_CONTEXT_MENU_EVENT,
  type ContextMenuCustomEventDetail,
  type ContextMenuItem,
} from '../lib/contextMenu';
import {
  buildSessionContextMenuItems,
  dispatchSessionKeyboardAction,
  resolveSessionKeyboardAction,
  type SessionContextMenuHandlers,
} from '../lib/sessionContextMenu';
import { desktopBridge } from '../lib/desktop';
import { isDraftTabId } from '../lib/draftSession';
import { IconButton } from './ui';
import { useT, type Translator } from '../i18n/store';
import { AgentProviderBadge } from './AgentProviderBadge';
import { SessionPinBadge, SessionTagPills } from './SessionMarks';
import { useRevealWorkspaceTab } from './useRevealWorkspaceTab';
import { WorkspaceTabOverflowMenu, useTabStripOverflow } from './WorkspaceTabOverflow';

export interface WorkspaceTabItem {
  id: string;
  kind: WorkspaceTabKind;
  title: string;
  running: boolean;
  approval: boolean;
  dormant: boolean;
  swarmActiveCount?: number;
  waitingCount?: number;
  heartbeatActive?: boolean;
  hostId?: string;
  session?: SessionSummary | null;
  isUnread?: boolean;
}

export interface WorkspaceTabBarProps {
  items: WorkspaceTabItem[];
  activeId: string | null;
  compact: boolean;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onCloseOthers?: (keepId: string) => void;
  onNewSession: () => void;
  onOpenTerminal: () => void;
  /** Optional right-aligned history / archived sessions dropdown slot. */
  historyMenu?: ReactNode;
  /** Reserved for #42 lightweight 2-pane split stage. */
  secondaryTabId?: string | null;
  /** Reserved for #42 lightweight 2-pane split stage. Rendered only when provided. */
  onSplitTab?: (tabId: string) => void;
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

function TabGlyph({ item, size = 13 }: { item: WorkspaceTabItem; size?: number }) {
  if (item.kind === 'agent' && item.session) {
    return <AgentProviderBadge session={item.session} compact />;
  }
  return <KindGlyph kind={item.kind} size={size} />;
}

function statusLabel(item: WorkspaceTabItem, t: Translator['t']): string {
  if (item.approval) return t('workspace.tabs.statusApproval');
  if (item.running) return t('workspace.tabs.statusRunning');
  if (item.dormant) return t('workspace.tabs.statusDormant');
  return t('workspace.tabs.statusIdle');
}

function liveSwarmBadgeCount(item: WorkspaceTabItem): number {
  return liveSwarmCount(item.swarmActiveCount ?? 0, item.session?.status);
}

/**
 * Identify ghost placeholder agent tabs (e.g. "Untitled session •" / "未命名会话 •")
 * that have neither a backing session record nor an explicit draft tab identity.
 */
export function isGhostWorkspaceTab(
  item: WorkspaceTabItem,
  t: Translator['t'],
): boolean {
  if (item.kind !== 'agent') return false;
  if (isDraftTabId(item.id)) return false;
  if (item.session) return false;
  const untitledLabels = new Set(
    [
      t('console.title.untitledSession'),
      t('common.label.untitledSession'),
      'Untitled session',
      '未命名会话',
    ].map((value) => value.trim().toLowerCase()),
  );
  const title = item.title.trim().toLowerCase();
  if (!title || untitledLabels.has(title)) return true;
  if (item.session === null && item.dormant) return true;
  return false;
}

export function filterGhostWorkspaceTabs(
  items: readonly WorkspaceTabItem[],
  t: Translator['t'],
): WorkspaceTabItem[] {
  return items.filter((item) => !isGhostWorkspaceTab(item, t));
}

export function WorkspaceTabBar({
  items: rawItems,
  activeId,
  compact,
  onSelect,
  onClose,
  onCloseOthers,
  onNewSession,
  onOpenTerminal,
  historyMenu,
  secondaryTabId = null,
  onSplitTab,
  sessionContextHandlers,
}: WorkspaceTabBarProps) {
  const { t } = useT();
  const items = filterGhostWorkspaceTabs(rawItems, t);
  const active = items.find((item) => item.id === activeId) ?? null;
  const hasTerminalTarget = items.some(
    (item) => item.kind !== 'service' && !item.dormant,
  );
  const terminalLabel = hasTerminalTarget
    ? t('common.action.openTerminal')
    : t('common.action.openTerminalEmpty');
  const [menuOpen, setMenuOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const navRef = useRef<HTMLElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  useRevealWorkspaceTab(navRef, activeId, compact, items.length);
  const { visibleItems, overflowItems } = useTabStripOverflow(
    scrollRef,
    items,
    activeId,
    compact,
  );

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
      const otherIds = items.filter((entry) => entry.id !== tab.id).map((entry) => entry.id);
      const tabCloseItems: ContextMenuItem[] = [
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
            if (onCloseOthers) {
              onCloseOthers(tab.id);
            } else {
              for (const otherId of otherIds) onClose(otherId);
            }
          },
        },
      ];

      if (tab.kind === 'agent' && tab.hostId && tab.session && sessionContextHandlers) {
        const sessionItems = buildSessionContextMenuItems({
          hostId: tab.hostId,
          session: tab.session,
          isUnread: Boolean(tab.isUnread || tab.session.markedUnread),
          handlers: {
            ...sessionContextHandlers,
            onOpenSession: () => onSelect(tab.id),
            onOpenSessionInSplit:
              canSplit && onSplitTab
                ? () => onSplitTab(tab.id)
                : sessionContextHandlers.onOpenSessionInSplit,
          },
          t,
          includeOpen: false,
          includeSplit: canSplit && Boolean(onSplitTab),
        });
        detail.setItems([
          ...sessionItems,
          { kind: 'separator', id: 'tab-session-sep' },
          ...tabCloseItems,
        ]);
        return;
      }

      const menuItems: ContextMenuItem[] = [...tabCloseItems];
      if (canSplit && onSplitTab) {
        menuItems.push({
          id: 'tab-split',
          label: t('common.contextMenu.splitTab'),
          shortcut: 'Ctrl+Enter',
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
  }, [items, onClose, onCloseOthers, onSelect, onSplitTab, sessionContextHandlers, t]);

  useEffect(() => {
    if (!menuOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setMenuOpen(false);
      triggerRef.current?.focus();
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target?.closest('.workspace-tabs__trigger, .workspace-tab-menu')) setMenuOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('pointerdown', onPointerDown);
    };
  }, [menuOpen]);

  if (compact) {
    return (
      <nav
        ref={navRef}
        className="workspace-tabs workspace-tabs--compact"
        aria-label={t('common.label.workspaceTabs')}
      >
        <button
          type="button"
          ref={triggerRef}
          className="workspace-tabs__trigger"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-controls="workspace-tab-menu"
          onClick={() => setMenuOpen((open) => !open)}
        >
          {active ? <TabGlyph item={active} /> : <MessageSquare size={13} aria-hidden="true" />}
          <span className="workspace-tabs__trigger-title">
            {active?.title ?? t('workspace.tabs.noOpen')}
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
          {menuOpen ? (
            <ChevronUp size={13} aria-hidden="true" />
          ) : (
            <ChevronDown size={13} aria-hidden="true" />
          )}
        </button>
        {historyMenu}
        <IconButton icon={Plus} label={t('common.action.newSession')} onClick={onNewSession} />
        {menuOpen ? (
          <div className="workspace-tab-menu" id="workspace-tab-menu" role="menu">
            {items.length === 0 ? (
              <div className="workspace-tab-menu__empty">{t('workspace.tabs.empty')}</div>
            ) : (
              items.map((item) => (
                <div
                  key={item.id}
                  className={`workspace-tab-menu__row${
                    item.id === activeId ? ' is-active' : ''
                  }${item.dormant ? ' is-dormant' : ''}`}
                  data-context-type="workspace-tab"
                  data-context-id={item.id}
                  data-context-label={item.title}
                >
                  <button
                    type="button"
                    className="workspace-tab-menu__main"
                    role="menuitem"
                    onClick={() => {
                      onSelect(item.id);
                      setMenuOpen(false);
                      triggerRef.current?.focus();
                    }}
                  >
                    <TabGlyph item={item} size={14} />
                    <span className="workspace-tab-menu__title">{item.title}</span>
                    {liveSwarmBadgeCount(item) > 0 ? (
                      <span
                        className="workspace-tab__swarm"
                        title={t('swarm.badge.tabActive', { count: liveSwarmBadgeCount(item) })}
                        aria-label={t('swarm.badge.tabActive', { count: liveSwarmBadgeCount(item) })}
                      >
                        {liveSwarmBadgeCount(item)}
                      </span>
                    ) : null}
                    {(item.waitingCount ?? 0) > 0 ? (
                      <span
                        className="workspace-tab__waiting"
                        title={t('workspace.tabs.waitingCount', { count: item.waitingCount ?? 0 })}
                        aria-label={t('workspace.tabs.waitingCount', { count: item.waitingCount ?? 0 })}
                      >
                        {item.waitingCount}
                      </span>
                    ) : null}
                    {item.heartbeatActive ? (
                      <span
                        className="paseo-heartbeat-dot"
                        title={t('workspace.tabs.heartbeatActive')}
                        aria-label={t('workspace.tabs.heartbeatActive')}
                        role="img"
                      />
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
                    />
                  </button>
                  <button
                    type="button"
                    className="workspace-tab-menu__close"
                    aria-label={t('workspace.tabs.close', { name: item.title })}
                    title={t('workspace.tabs.close', { name: item.title })}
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

  const handleStripWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    const strip = event.currentTarget;
    if (strip.scrollWidth <= strip.clientWidth) return;
    if (Math.abs(event.deltaY) <= Math.abs(event.deltaX) || event.deltaY === 0) return;
    event.preventDefault();
    strip.scrollLeft += event.deltaY;
  };

  const statusModifier = (item: WorkspaceTabItem) =>
    item.approval
      ? ' workspace-tab__dot--approval'
      : item.running
        ? ' workspace-tab__dot--running'
        : item.dormant
          ? ' workspace-tab__dot--dormant'
          : '';

  return (
    <nav ref={navRef} className="workspace-tabs" aria-label={t('common.label.workspaceTabs')}>
      <div ref={scrollRef} className="workspace-tabs__scroll" role="tablist" onWheel={handleStripWheel}>
        {items.length === 0 ? (
          <span className="workspace-tabs__empty">{t('workspace.tabs.empty')}</span>
        ) : (
          visibleItems.map((item) => {
            const selected = item.id === activeId;
            const isSecondary = Boolean(secondaryTabId && item.id === secondaryTabId);
            const canSplit =
              Boolean(onSplitTab) &&
              (item.kind === 'agent' || item.kind === 'terminal') &&
              !item.dormant;
            return (
              <div
                key={item.id}
                className={`workspace-tab${selected ? ' is-active' : ''}${
                  isSecondary ? ' is-secondary' : ''
                }${item.dormant ? ' is-dormant' : ''}`}
                data-tab-kind={item.kind}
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
                  <TabGlyph item={item} />
                  <SessionPinBadge pinned={item.session?.pinned} compact />
                  <span className="workspace-tab__title">{item.title}</span>
                  <SessionTagPills tags={item.session?.tags} maxVisible={1} compact className="workspace-tab__tags" />
                  {liveSwarmBadgeCount(item) > 0 ? (
                    <span
                      className="workspace-tab__swarm"
                      title={t('swarm.badge.tabActive', { count: liveSwarmBadgeCount(item) })}
                      aria-label={t('swarm.badge.tabActive', { count: liveSwarmBadgeCount(item) })}
                    >
                      {liveSwarmBadgeCount(item)}
                    </span>
                  ) : null}
                  {(item.waitingCount ?? 0) > 0 ? (
                    <span
                      className="workspace-tab__waiting"
                      title={t('workspace.tabs.waitingCount', { count: item.waitingCount ?? 0 })}
                      aria-label={t('workspace.tabs.waitingCount', { count: item.waitingCount ?? 0 })}
                    >
                      {item.waitingCount}
                    </span>
                  ) : null}
                  {item.heartbeatActive ? (
                    <span
                      className="paseo-heartbeat-dot"
                      title={t('workspace.tabs.heartbeatActive')}
                      aria-label={t('workspace.tabs.heartbeatActive')}
                      role="img"
                    />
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
      <WorkspaceTabOverflowMenu
        items={overflowItems.map((item) => ({
          id: item.id,
          title: item.title,
          active: item.id === activeId,
          dormant: item.dormant,
          glyph: <TabGlyph item={item} />,
          statusClass: statusModifier(item),
          statusLabel: statusLabel(item, t),
        }))}
        onSelect={onSelect}
        onClose={onClose}
      />
      <div className="workspace-tabs__actions">
        {historyMenu}
        <IconButton
          icon={Plus}
          label={t('common.action.newSession')}
          data-header-tooltip={t('common.action.newSession')}
          onClick={onNewSession}
        />
        <IconButton
          icon={TerminalSquare}
          label={terminalLabel}
          data-header-tooltip={terminalLabel}
          disabled={!hasTerminalTarget}
          onClick={onOpenTerminal}
        />
      </div>
    </nav>
  );
}
