import { useState } from 'react';
import {
  CircleUserRound,
  ChevronDown,
  ChevronRight,
  Folder,
  Plus,
  Search,
  Settings,
  Sparkles,
  SquareTerminal,
  X,
} from 'lucide-react';
import type {
  AgyConversation,
  Host,
  LogicalProject,
  ProjectInfo,
  SessionSummary,
  User,
} from '../lib/api';
import { desktopBridge } from '../lib/desktop';
import { formatRelative } from '../lib/format';
import { groupProjectSessions } from '../lib/projectGroups';
import { EmptyState, IconButton, StatusDot } from './ui';

const COLLAPSED_PROJECTS_KEY = 'codex.rail.collapsedProjects';

function loadCollapsedSet(key: string): Set<string> {
  try {
    const raw = desktopBridge.storage.getItem(key);
    return raw ? new Set(JSON.parse(raw) as string[]) : new Set<string>();
  } catch {
    return new Set<string>();
  }
}

function saveCollapsedSet(key: string, value: Set<string>): void {
  try {
    desktopBridge.storage.setItem(key, JSON.stringify([...value]));
  } catch {
    /* private mode */
  }
}

function toggled(current: Set<string>, key: string): Set<string> {
  const next = new Set(current);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

export interface RailProps {
  user: User;
  hosts: Host[];
  sessionsByHost: Map<string, SessionSummary[]>;
  loadingSessions: boolean;
  projectsByHost: Map<string, ProjectInfo[]>;
  logicalProjects: LogicalProject[];
  provider: 'codex' | 'agy';
  agyByHost: Map<string, AgyConversation[]>;
  agyLoading: boolean;
  hostFilter: string;
  search: string;
  selectedSessionId: string | null;
  selectedHostId: string | null;
  unread: Set<string>;
  runningStarts: Map<string, number | null>;
  drawer?: boolean;
  onSearch: (value: string) => void;
  onProvider: (value: 'codex' | 'agy') => void;
  onHostFilter: (value: string) => void;
  onSelectSession: (hostId: string, sessionId: string) => void;
  onNewSession: () => void;
  onAddHost: () => void;
  onEditHost: (host: Host) => void;
  onOpenSettings: () => void;
  onCloseDrawer?: () => void;
}

function sessionKey(hostId: string, sessionId: string): string {
  return `${hostId}:${sessionId}`;
}

type SessionMark = 'running' | 'done' | 'error' | 'unknown';

function sessionMarkOf(session: SessionSummary): SessionMark {
  if (session.status === 'running' || session.status === 'waiting') return 'running';
  const last = (session.lastTurnStatus ?? '').toLowerCase();
  if (/fail|error/.test(last)) return 'error';
  if (session.status === 'error') return 'error';
  if (/abort|interrupt|cancel/.test(last)) return 'unknown';
  if (/inprogress|running|active/.test(last)) return 'running';
  if (session.status === 'idle') return 'done';
  return 'unknown';
}

function SessionMark({ session }: { session: SessionSummary }) {
  const mark = sessionMarkOf(session);
  const label =
    mark === 'running'
      ? 'In progress'
      : mark === 'done'
        ? 'Completed'
        : mark === 'error'
          ? 'Failed'
          : 'Unknown';
  return (
    <span
      className={`session-mark session-mark--${mark}`}
      title={label}
      aria-label={label}
      role="img"
    />
  );
}

export function Rail({
  user,
  hosts,
  sessionsByHost,
  loadingSessions,
  projectsByHost,
  logicalProjects,
  provider,
  agyByHost,
  agyLoading,
  hostFilter,
  search,
  selectedSessionId,
  selectedHostId,
  unread,
  runningStarts,
  drawer = false,
  onSearch,
  onProvider,
  onHostFilter,
  onSelectSession,
  onNewSession,
  onAddHost,
  onEditHost,
  onOpenSettings,
  onCloseDrawer,
}: RailProps) {
  const visibleHosts =
    hostFilter === 'all' ? hosts : hosts.filter((host) => host.id === hostFilter);
  const focusedHost = hosts.find((host) => host.id === hostFilter) ?? hosts[0] ?? null;
  const agyHosts = visibleHosts.filter((host) => (host.providers ?? []).includes('agy'));
  const agyTotal = agyHosts.reduce(
    (total, host) => total + (agyByHost.get(host.id)?.length ?? 0),
    0,
  );

  const listHosts = provider === 'agy' ? agyHosts : visibleHosts;
  const listSessions =
    provider === 'agy'
      ? new Map<string, SessionSummary[]>(agyByHost.entries())
      : sessionsByHost;
  const listProjects = provider === 'agy' ? new Map<string, ProjectInfo[]>() : projectsByHost;
  const projectGroups = groupProjectSessions(
    listHosts,
    listSessions,
    listProjects,
    logicalProjects,
  );
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(() =>
    loadCollapsedSet(COLLAPSED_PROJECTS_KEY),
  );
  const [extraVisible, setExtraVisible] = useState<Record<string, number>>({});

  return (
    <aside className={`rail${drawer ? ' rail--drawer' : ''}`} aria-label="Sessions">
      <div className="rail-top">
        {drawer ? (
          <IconButton icon={X} label="Close sessions" onClick={onCloseDrawer} />
        ) : (
          <SquareTerminal size={15} aria-hidden="true" className="rail-mark" />
        )}
        <label className="host-switch">
          <span className="host-switch-label">Host</span>
          <select
            value={hostFilter}
            aria-label="Host"
            onChange={(event) => onHostFilter(event.target.value)}
          >
            <option value="all">All hosts</option>
            {hosts.map((host) => (
              <option value={host.id} key={host.id}>
                {host.name}
              </option>
            ))}
          </select>
        </label>
        <IconButton icon={Plus} label="New session" onClick={onNewSession} />
      </div>

      <div className="rail-providers" role="tablist" aria-label="Session provider">
        <button
          type="button"
          role="tab"
          aria-selected={provider === 'codex'}
          className={`provider-tab${provider === 'codex' ? ' provider-tab--active' : ''}`}
          onClick={() => onProvider('codex')}
        >
          <SquareTerminal size={12} aria-hidden="true" />
          Codex
        </button>
        {agyHosts.length > 0 ? (
          <button
            type="button"
            role="tab"
            aria-selected={provider === 'agy'}
            className={`provider-tab${provider === 'agy' ? ' provider-tab--active' : ''}`}
            onClick={() => onProvider('agy')}
          >
            <Sparkles size={12} aria-hidden="true" />
            AGY
            <span className="provider-tab-count">{agyTotal}</span>
          </button>
        ) : null}
      </div>

      <div className="rail-search">
        <Search size={13} aria-hidden="true" />
        <input
          type="search"
          value={search}
          placeholder="Search sessions"
          aria-label="Search sessions"
          onChange={(event) => onSearch(event.target.value)}
        />
      </div>

      <div className="rail-list">
        {hosts.length === 0 ? (
          <EmptyState
            action={
              <button type="button" className="button button--small" onClick={onAddHost}>
                Add host
              </button>
            }
          >
            No hosts
          </EmptyState>
        ) : provider === 'agy' ? (
          agyLoading ? (
            <div className="rail-loading">Loading AGY conversations</div>
          ) : projectGroups.length === 0 ? (
            <EmptyState>{search ? 'No matching AGY conversations' : 'No AGY conversations'}</EmptyState>
          ) : (
            renderProjectGroups()
          )
        ) : loadingSessions ? (
          <div className="rail-loading">Loading sessions</div>
        ) : projectGroups.length === 0 ? (
          <EmptyState>{search ? 'No matching sessions' : 'No sessions'}</EmptyState>
        ) : (
          renderProjectGroups()
        )}
      </div>

      <footer className="rail-foot">
        <div className="rail-account">
          <CircleUserRound size={13} aria-hidden="true" />
          <span className="rail-user">{user.username}</span>
        </div>
        <div className="rail-status">
          {focusedHost ? (
            <>
              <StatusDot status={focusedHost.status} />
              <span className="rail-host-name">{focusedHost.name}</span>
            </>
          ) : (
            <span className="muted">No host</span>
          )}
        </div>
        <IconButton icon={Settings} label="Settings" onClick={onOpenSettings} />
      </footer>
    </aside>
  );

  function renderProjectGroups() {
    return (
      <>
        {projectGroups.map((group) => {
          const { hosts: groupHosts, name, sessions } = group;
          const projectCollapsed = collapsedProjects.has(group.key);
          return (
            <section className="project-scope-group" key={group.key}>
              <button
                type="button"
                className="project-head project-head--root"
                title={`${name} · ${groupHosts.map((host) => host.name).join(', ')}${group.root ? `\n${group.root}` : ''}`}
                onClick={() => {
                  const next = toggled(collapsedProjects, group.key);
                  setCollapsedProjects(next);
                  saveCollapsedSet(COLLAPSED_PROJECTS_KEY, next);
                }}
              >
                {projectCollapsed ? (
                  <ChevronRight size={12} aria-hidden="true" />
                ) : (
                  <ChevronDown size={12} aria-hidden="true" />
                )}
                <Folder size={13} aria-hidden="true" />
                <span className="project-name">{name}</span>
                <span className="project-host-statuses" aria-hidden="true">
                  {groupHosts.slice(0, 3).map((host) => (
                    <StatusDot status={host.status} key={host.id} />
                  ))}
                </span>
                <span className="project-host">
                  {groupHosts.length === 1 ? groupHosts[0]?.name : `${groupHosts.length} hosts`}
                </span>
                <span className="project-count">{sessions.length}</span>
              </button>

              {!projectCollapsed &&
                sessions
                  .slice(0, 5 + (extraVisible[group.key] ?? 0))
                  .map(({ host, session }) => {
                    const key = sessionKey(host.id, session.id);
                    const selected =
                      host.id === selectedHostId && session.id === selectedSessionId;
                    return (
                      <button
                        type="button"
                        className={`session-row${selected ? ' session-row--selected' : ''}`}
                        key={key}
                        onClick={() => onSelectSession(host.id, session.id)}
                        title={session.title || session.id}
                      >
                        <span className="session-row-main">
                          <span className="session-title">
                            {session.title || 'Untitled session'}
                          </span>
                          {session.preview ? (
                            <span className="session-preview">{session.preview}</span>
                          ) : null}
                        </span>
                        <span className="session-row-meta">
                          {groupHosts.length > 1 ? (
                            <span className="session-host-label" title={host.name}>
                              {host.name}
                            </span>
                          ) : null}
                          <span
                            className={`provider-label${provider === 'agy' ? ' provider-label--agy' : ''}`}
                          >
                            {provider === 'agy' ? 'AGY' : 'Codex'}
                          </span>
                          {provider === 'agy' && session.internal ? (
                            <span className="agy-badge">internal</span>
                          ) : null}
                          {provider === 'agy' && session.archived ? (
                            <span className="agy-badge agy-badge--archived">archived</span>
                          ) : null}
                          {provider !== 'agy' && unread.has(key) && !selected ? (
                            <span className="unread-dot" title="Unread" aria-label="Unread" />
                          ) : null}
                          <SessionMark session={session} />
                          <span className="session-time">
                            {formatRelative(session.updatedAt)}
                          </span>
                        </span>
                      </button>
                    );
                  })}
              {!projectCollapsed && sessions.length > 5 + (extraVisible[group.key] ?? 0) ? (
                <button
                  type="button"
                  className="show-more"
                  onClick={() =>
                    setExtraVisible((current) => ({
                      ...current,
                      [group.key]: (current[group.key] ?? 0) + 5,
                    }))
                  }
                >
                  Show more
                  <span className="show-more-count">
                    {sessions.length - 5 - (extraVisible[group.key] ?? 0)}
                  </span>
                </button>
              ) : null}
            </section>
          );
        })}
      </>
    );
  }
}
