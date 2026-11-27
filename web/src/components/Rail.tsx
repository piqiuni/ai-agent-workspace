import { useState } from 'react';
import {
  CircleUserRound,
  ChevronDown,
  ChevronRight,
  Clock3,
  Folder,
  Plus,
  Search,
  Settings,
  Sparkles,
  SquareTerminal,
  X,
} from 'lucide-react';
import type { AgyConversation, Host, ProjectInfo, SessionSummary, User } from '../lib/api';
import { desktopBridge } from '../lib/desktop';
import { formatRelative } from '../lib/format';
import { EmptyState, IconButton, StatusDot } from './ui';

const COLLAPSED_HOSTS_KEY = 'codex.rail.collapsedHosts';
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
  provider: 'codex' | 'agy';
  agyByHost: Map<string, AgyConversation[]>;
  agyLoading: boolean;
  hostFilter: string;
  search: string;
  selectedSessionId: string | null;
  unread: Set<string>;
  runningStarts: Map<string, number | null>;
  drawer?: boolean;
  onSearch: (value: string) => void;
  onProvider: (value: 'codex' | 'agy') => void;
  onHostFilter: (value: string) => void;
  onSelectSession: (hostId: string, sessionId: string) => void;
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
  provider,
  agyByHost,
  agyLoading,
  hostFilter,
  search,
  selectedSessionId,
  unread,
  runningStarts,
  drawer = false,
  onSearch,
  onProvider,
  onHostFilter,
  onSelectSession,
  onAddHost,
  onEditHost,
  onOpenSettings,
  onCloseDrawer,
}: RailProps) {
  const visibleHosts =
    hostFilter === 'all' ? hosts : hosts.filter((host) => host.id === hostFilter);
  const sessionCount = visibleHosts.reduce(
    (total, host) => total + (sessionsByHost.get(host.id)?.length ?? 0),
    0,
  );
  const focusedHost = hosts.find((host) => host.id === hostFilter) ?? hosts[0] ?? null;
  const agyHosts = visibleHosts.filter((host) => (host.providers ?? []).includes('agy'));
  const agyTotal = agyHosts.reduce(
    (total, host) => total + (agyByHost.get(host.id)?.length ?? 0),
    0,
  );

  interface ProjectGroup {
    name: string;
    sessions: SessionSummary[];
    at: number;
  }
  interface HostGroup {
    host: Host;
    projects: ProjectGroup[];
    count: number;
    at: number;
  }

  const hostGroups: HostGroup[] = [];
  for (const host of visibleHosts) {
    const projects = projectsByHost.get(host.id) ?? [];
    const buckets = new Map<string, SessionSummary[]>();
    for (const session of sessionsByHost.get(host.id) ?? []) {
      const nativeProjectId = session.nativeProjectId ?? session.projectId;
      const project =
        projects.find((entry) => nativeProjectId && entry.id === nativeProjectId) ??
        projects.find(
          (entry) =>
            session.cwd && entry.roots.some((root) => session.cwd?.startsWith(root)),
        );
      const name =
        project?.name ||
        (session.cwd
          ? session.cwd.split(/[\\/]/).filter(Boolean).pop() ?? 'Chats'
          : 'Chats');
      const bucket = buckets.get(name) ?? [];
      bucket.push(session);
      buckets.set(name, bucket);
    }
    const projectGroups = [...buckets.entries()]
      .map(([name, sessions]) => ({
        name,
        sessions: sessions
          .slice()
          .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0)),
        at: Math.max(0, ...sessions.map((entry) => entry.updatedAt ?? 0)),
      }))
      .sort((left, right) => right.at - left.at);
    hostGroups.push({
      host,
      projects: projectGroups,
      count: projectGroups.reduce((total, entry) => total + entry.sessions.length, 0),
      at: projectGroups.reduce((latest, entry) => Math.max(latest, entry.at), 0),
    });
  }
  hostGroups.sort((left, right) => right.at - left.at);

  const [collapsedHosts, setCollapsedHosts] = useState<Set<string>>(() =>
    loadCollapsedSet(COLLAPSED_HOSTS_KEY),
  );
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(() =>
    loadCollapsedSet(COLLAPSED_PROJECTS_KEY),
  );
  const [extraVisible, setExtraVisible] = useState<Record<string, number>>({});
  const recent = visibleHosts
    .flatMap((host) =>
      (sessionsByHost.get(host.id) ?? []).map((session) => ({ host, session })),
    )
    .sort(
      (left, right) =>
        (right.session.updatedAt ?? 0) - (left.session.updatedAt ?? 0),
    );
  const recentExtra = extraVisible['recent'] ?? 0;
  const recentVisible = recent.slice(0, 5 + recentExtra);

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
        <IconButton icon={Plus} label="Add host" onClick={onAddHost} />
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
          ) : agyTotal === 0 ? (
            <EmptyState>{search ? 'No matching AGY conversations' : 'No AGY conversations'}</EmptyState>
          ) : (
            <>
              {agyHosts.map((host) => {
                const conversations = agyByHost.get(host.id) ?? [];
                if (conversations.length === 0) return null;
                return (
                  <section className="agy-group" key={host.id}>
                    <div className="agy-head">
                      <Sparkles size={12} aria-hidden="true" />
                      <span className="agy-head-label">AGY</span>
                      <StatusDot status={host.status} />
                      <span className="machine-name">{host.name}</span>
                      <span className="host-group-count">{conversations.length}</span>
                    </div>
                    {conversations.map((conversation) => {
                      const selected = conversation.id === selectedSessionId;
                      return (
                        <button
                          type="button"
                          className={`session-row agy-row${selected ? ' session-row--selected' : ''}`}
                          key={conversation.id}
                          onClick={() => onSelectSession(host.id, conversation.id)}
                          title={conversation.title}
                        >
                          <span className="session-row-main">
                            <span className="session-title">{conversation.title}</span>
                            {conversation.preview ? (
                              <span className="session-preview">{conversation.preview}</span>
                            ) : null}
                            {conversation.workspace ? (
                              <span className="agy-workspace">{conversation.workspace}</span>
                            ) : null}
                          </span>
                          <span className="session-row-meta">
                            {conversation.internal ? (
                              <span className="agy-badge">internal</span>
                            ) : null}
                            {conversation.archived ? (
                              <span className="agy-badge agy-badge--archived">archived</span>
                            ) : null}
                            <SessionMark session={conversation} />
                            <span className="session-time">{formatRelative(conversation.updatedAt)}</span>
                          </span>
                        </button>
                      );
                    })}
                  </section>
                );
              })}
            </>
          )
        ) : loadingSessions ? (
          <div className="rail-loading">Loading sessions</div>
        ) : sessionCount === 0 ? (
          <EmptyState>{search ? 'No matching sessions' : 'No sessions'}</EmptyState>
        ) : (
          <>
          {recentVisible.length > 0 ? (
            <section className="recent-group">
              <div className="recent-head">
                <Clock3 size={12} aria-hidden="true" />
                <span>Recent</span>
                <span className="recent-count">{recent.length}</span>
              </div>
              {recentVisible.map(({ host, session }) => {
                const key = sessionKey(host.id, session.id);
                const selected = session.id === selectedSessionId;
                return (
                  <button
                    type="button"
                    className={`session-row recent-row${selected ? ' session-row--selected' : ''}`}
                    key={`recent-${key}`}
                    onClick={() => onSelectSession(host.id, session.id)}
                    title={`${session.title || session.id} · ${host.name}`}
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
                      <SessionMark session={session} />
                      <span className="recent-host">{host.name}</span>
                      <span className="session-time">{formatRelative(session.updatedAt)}</span>
                    </span>
                  </button>
                );
              })}
              {recent.length > 5 + recentExtra ? (
                <button
                  type="button"
                  className="show-more"
                  onClick={() =>
                    setExtraVisible((current) => ({
                      ...current,
                      recent: (current['recent'] ?? 0) + 5,
                    }))
                  }
                >
                  Show more
                  <span className="show-more-count">
                    {recent.length - 5 - recentExtra}
                  </span>
                </button>
              ) : null}
            </section>
          ) : null}
          {hostGroups.map((group) => {
            const { host, projects, count } = group;
            const hostCollapsed = collapsedHosts.has(host.id);
            return (
              <section className="host-group" key={host.id}>
                <button
                  type="button"
                  className="machine-head"
                  title={`${host.name} · ${host.status}`}
                  onClick={() => {
                    const next = toggled(collapsedHosts, host.id);
                    setCollapsedHosts(next);
                    saveCollapsedSet(COLLAPSED_HOSTS_KEY, next);
                  }}
                >
                  {hostCollapsed ? (
                    <ChevronRight size={12} aria-hidden="true" />
                  ) : (
                    <ChevronDown size={12} aria-hidden="true" />
                  )}
                  <StatusDot status={host.status} />
                  <span className="machine-name">{host.name}</span>
                  <span className="host-group-count">{count}</span>
                </button>

                {!hostCollapsed &&
                  projects.map((project) => {
                    const projectKey = `${host.id}::${project.name}`;
                    const projectCollapsed = collapsedProjects.has(projectKey);
                    return (
                      <div className="project-group" key={projectKey}>
                        <button
                          type="button"
                          className="project-head"
                          title={`${project.name} · ${host.name}`}
                          onClick={() => {
                            const next = toggled(collapsedProjects, projectKey);
                            setCollapsedProjects(next);
                            saveCollapsedSet(COLLAPSED_PROJECTS_KEY, next);
                          }}
                        >
                          {projectCollapsed ? (
                            <ChevronRight size={11} aria-hidden="true" />
                          ) : (
                            <ChevronDown size={11} aria-hidden="true" />
                          )}
                          <Folder size={12} aria-hidden="true" />
                          <span className="project-name">{project.name}</span>
                          <span className="project-count">{project.sessions.length}</span>
                        </button>

                        {!projectCollapsed &&
                          project.sessions
                            .slice(0, 5 + (extraVisible[projectKey] ?? 0))
                            .map((session) => {
                            const key = sessionKey(host.id, session.id);
                            const selected = session.id === selectedSessionId;
                            return (
                              <button
                                type="button"
                                className={`session-row${selected ? ' session-row--selected' : ''}`}
                                key={session.id}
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
                                  {unread.has(key) && !selected ? (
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
                        {!projectCollapsed &&
                        project.sessions.length > 5 + (extraVisible[projectKey] ?? 0) ? (
                          <button
                            type="button"
                            className="show-more"
                            onClick={() =>
                              setExtraVisible((current) => ({
                                ...current,
                                [projectKey]: (current[projectKey] ?? 0) + 5,
                              }))
                            }
                          >
                            Show more
                            <span className="show-more-count">
                              {project.sessions.length - 5 - (extraVisible[projectKey] ?? 0)}
                            </span>
                          </button>
                        ) : null}
                      </div>
                    );
                  })}
              </section>
            );
          })}
          </>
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
}
