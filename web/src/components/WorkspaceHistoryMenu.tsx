import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  CornerDownRight,
  GitFork,
  History,
  Search,
} from 'lucide-react';
import type { SessionSummary } from '../lib/api';
import { formatRelative } from '../lib/format';
import {
  archiveAncestors,
  archiveOriginUnresolved,
  forkOriginLabel,
} from '../lib/sessionArchive';
import { SessionDelegationBadge } from './SessionDelegationBadge';
import { useT } from '../i18n/store';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../styles/components/32-paseo-nav.css');
}

export interface HistorySessionItem {
  hostId: string;
  hostName?: string;
  session: SessionSummary;
}

export interface WorkspaceHistoryMenuProps {
  workspaceName: string;
  workspaceKey: string | null;
  activeSessions: readonly HistorySessionItem[];
  archivedSessions?: readonly HistorySessionItem[];
  loadingArchived?: boolean;
  openSessionKeys?: ReadonlySet<string>;
  activeSessionKey?: string | null;
  unread?: ReadonlySet<string>;
  defaultOpen?: boolean;
  defaultTab?: 'active' | 'archived';
  onOpenChange?: (open: boolean) => void;
  onLoadArchived?: () => void;
  onSelectSession: (hostId: string, sessionId: string) => void;
  onToggleArchive: (hostId: string, session: SessionSummary, archived: boolean) => void;
}

export function filterHistorySessions(
  items: readonly HistorySessionItem[],
  query: string,
): HistorySessionItem[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...items];
  return items.filter(({ session, hostName }) => {
    const haystack = [
      session.title,
      session.id,
      session.cwd ?? '',
      session.preview ?? '',
      session.provider ?? '',
      hostName ?? '',
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(needle);
  });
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

export function WorkspaceHistoryMenu({
  workspaceName,
  workspaceKey,
  activeSessions,
  archivedSessions = [],
  loadingArchived = false,
  openSessionKeys = new Set(),
  activeSessionKey = null,
  unread = new Set(),
  defaultOpen = false,
  defaultTab = 'active',
  onOpenChange,
  onLoadArchived,
  onSelectSession,
  onToggleArchive,
}: WorkspaceHistoryMenuProps) {
  const { t } = useT();
  const [open, setOpen] = useState(defaultOpen);
  const [tab, setTab] = useState<'active' | 'archived'>(defaultTab);
  const [query, setQuery] = useState('');
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  const setMenuOpen = (next: boolean) => {
    setOpen(next);
    onOpenChange?.(next);
  };

  useEffect(() => {
    if (!open) return;
    if (tab === 'archived') {
      onLoadArchived?.();
    }
  }, [open, tab, workspaceKey]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setMenuOpen(false);
      triggerRef.current?.focus();
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      if (target && containerRef.current?.contains(target)) return;
      setMenuOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('pointerdown', onPointerDown);
    };
  }, [open]);

  const sourceList = tab === 'archived' ? archivedSessions : activeSessions;
  const filtered = useMemo(
    () => filterHistorySessions(sourceList, query),
    [sourceList, query],
  );

  return (
    <div className="workspace-history" ref={containerRef}>
      <button
        type="button"
        ref={triggerRef}
        className={`icon-button ${open ? 'icon-button--solid' : 'icon-button--ghost'} workspace-history__trigger`}
        aria-label={t('workspace.history.trigger')}
        title={t('workspace.history.trigger')}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls="workspace-history-popover"
        data-workspace-history-trigger="true"
        onClick={() => {
          const next = !open;
          setMenuOpen(next);
          if (next) {
            window.setTimeout(() => searchRef.current?.focus(), 0);
          }
        }}
      >
        <History size={15} aria-hidden="true" />
      </button>

      {open ? (
        <div
          className="workspace-history-popover"
          id="workspace-history-popover"
          role="dialog"
          aria-label={t('workspace.history.title')}
          data-workspace-key={workspaceKey ?? ''}
        >
          <div className="workspace-history__head">
            <div className="workspace-history__heading">
              <span className="workspace-history__title">
                {t('workspace.history.title')}
              </span>
              <span className="workspace-history__scope" title={workspaceName}>
                {workspaceName || t('workspace.history.allWorkspaces')}
              </span>
            </div>
            <div
              className="workspace-history__tabs"
              role="tablist"
              aria-label={t('workspace.history.title')}
            >
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'active'}
                className={`workspace-history__tab${tab === 'active' ? ' is-active' : ''}`}
                data-history-tab="active"
                onClick={() => setTab('active')}
              >
                <span>{t('workspace.history.activeTab')}</span>
                <span className="workspace-history__tab-count">
                  {activeSessions.length}
                </span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'archived'}
                className={`workspace-history__tab${tab === 'archived' ? ' is-active' : ''}`}
                data-history-tab="archived"
                onClick={() => {
                  setTab('archived');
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
          </div>

          <div className="workspace-history__search">
            <Search size={13} aria-hidden="true" />
            <input
              ref={searchRef}
              type="search"
              value={query}
              placeholder={t('workspace.history.searchPlaceholder')}
              aria-label={t('workspace.history.searchPlaceholder')}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>

          <div className="workspace-history__list" role="list">
            {tab === 'archived' && loadingArchived && filtered.length === 0 ? (
              <div className="workspace-history__empty">
                {t('workspace.history.loadingArchived')}
              </div>
            ) : filtered.length === 0 ? (
              <div className="workspace-history__empty">
                {query.trim()
                  ? t('workspace.history.emptySearch')
                  : tab === 'archived'
                    ? t('workspace.history.emptyArchived')
                    : t('workspace.history.emptyActive')}
              </div>
            ) : (
              filtered.map(({ hostId, hostName, session }) => {
                const key = `${hostId}:${session.id}`;
                const isActive = key === activeSessionKey;
                const isOpen = openSessionKeys.has(key);
                const isPaseo = session.source === 'paseo' || session.id.startsWith('paseo:');
                const providerId =
                  session.provider ??
                  (session.id.startsWith('agy:') ? 'agy' : 'codex');
                const providerClass = isPaseo ? 'paseo' : providerId;
                const providerLabel = isPaseo
                  ? 'Paseo'
                  : providerId === 'claude-code'
                    ? 'Claude'
                    : providerId === 'agy'
                      ? 'AGY'
                      : 'Codex';
                const lineageLabel = forkOriginLabel(session);
                const inheritedArchive =
                  archiveAncestors(session).length > 0 ||
                  archiveOriginUnresolved(session);
                const mark = sessionMarkOf(session);
                const markLabel =
                  mark === 'running'
                    ? t('rail.session.inProgress')
                    : mark === 'done'
                      ? t('rail.session.completed')
                      : mark === 'error'
                        ? t('rail.session.failed')
                        : t('rail.session.unknown');
                const title = session.title || t('common.label.untitledSession');

                return (
                  <div
                    key={key}
                    role="listitem"
                    className={`workspace-history__row${isActive ? ' is-active' : ''}`}
                    data-history-session-id={session.id}
                    data-archived={session.archived ? 'true' : 'false'}
                  >
                    <button
                      type="button"
                      className="workspace-history__main"
                      title={title}
                      onClick={() => {
                        onSelectSession(hostId, session.id);
                        setMenuOpen(false);
                      }}
                    >
                      <span className="workspace-history__row-top">
                        <span className="workspace-history__row-title">{title}</span>
                        {isOpen ? (
                          <span className="workspace-history__open-tag">
                            {t('workspace.history.openTag')}
                          </span>
                        ) : null}
                      </span>
                      <span className="workspace-history__row-meta">
                        <span className="workspace-history__row-badges">
                          <span className={`provider-label provider-label--${providerClass}`}>
                            {providerLabel}
                          </span>
                          {lineageLabel ? (
                            <span
                              className="session-fork-mark"
                              title={lineageLabel}
                              aria-label={t('common.label.forkedSession')}
                            >
                              <GitFork size={11} aria-hidden="true" />
                            </span>
                          ) : null}
                          {session.delegationCount ? (
                            <SessionDelegationBadge count={session.delegationCount} />
                          ) : null}
                          {unread.has(key) && !isActive ? (
                            <span
                              className="unread-dot"
                              title={t('common.label.unread')}
                              aria-label={t('common.label.unread')}
                            />
                          ) : null}
                          <span
                            className={`session-mark session-mark--${mark}`}
                            title={markLabel}
                            aria-label={markLabel}
                            role="img"
                          />
                          {!workspaceKey && hostName ? (
                            <span>{hostName}</span>
                          ) : null}
                        </span>
                        <span className="session-time">
                          {formatRelative(session.updatedAt)}
                        </span>
                      </span>
                    </button>

                    <button
                      type="button"
                      className={`workspace-history__archive${
                        inheritedArchive ? ' workspace-history__archive--inherited' : ''
                      }`}
                      title={
                        inheritedArchive
                          ? t('rail.session.inheritedArchive')
                          : session.archived
                            ? t('common.action.unarchiveSession')
                            : t('common.action.archiveSession')
                      }
                      aria-label={
                        inheritedArchive
                          ? t('rail.session.inheritedArchive')
                          : session.archived
                            ? t('rail.session.unarchiveTitle', { name: title })
                            : t('rail.session.archiveTitle', { name: title })
                      }
                      disabled={inheritedArchive}
                      onClick={() => {
                        if (inheritedArchive) return;
                        onToggleArchive(hostId, session, !session.archived);
                      }}
                    >
                      {session.archived ? (
                        inheritedArchive ? (
                          <CornerDownRight size={13} aria-hidden="true" />
                        ) : (
                          <ArchiveRestore size={13} aria-hidden="true" />
                        )
                      ) : (
                        <Archive size={13} aria-hidden="true" />
                      )}
                    </button>
                  </div>
                );
              })
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
