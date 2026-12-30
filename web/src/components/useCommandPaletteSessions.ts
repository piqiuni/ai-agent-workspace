import { useEffect, useMemo, useState } from 'react';
import {
  api,
  type Host,
  type LogicalProject,
  type ProviderId,
  type SessionDeepSearchResult,
  type SessionSummary,
  type Workspace,
} from '../lib/api';
import {
  searchRankedSessions,
  type ArchiveFilterMode,
  type SearchableSessionEntry,
} from '../lib/sessionSearch';
import { formatRelative } from '../lib/format';
import { resolveWorkspaceKeyForSession } from '../lib/workspaceTabs';
import { isChatActivityId, type ActivityId } from '../views/shell/activityRegistry';
import type { CommandPaletteItem, CommandPaletteTab } from './CommandPalette';

export interface UseCommandPaletteSessionsOptions {
  open: boolean;
  activeTab: CommandPaletteTab;
  activeActivity: ActivityId;
  query: string;
  hosts: readonly Host[];
  hostNames: ReadonlyMap<string, string>;
  sessionsByHost: ReadonlyMap<string, readonly SessionSummary[]>;
  archivedSessionsByHost?: ReadonlyMap<string, readonly SessionSummary[]>;
  logicalProjects: readonly LogicalProject[];
  workspaces: readonly Workspace[];
  paletteHost: string;
  paletteProject: string;
  paletteProvider: ProviderId | 'all';
  paletteArchive: ArchiveFilterMode;
  onSelectActivity: (id: ActivityId) => void;
  onSelectSession: (hostId: string, sessionId: string) => void;
}

export function useCommandPaletteSessions({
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
}: UseCommandPaletteSessionsOptions): CommandPaletteItem[] {
  const [deepResults, setDeepResults] = useState<SessionDeepSearchResult[]>([]);

  const projectNames = useMemo(
    () => new Map(logicalProjects.map((project) => [project.id, project.name])),
    [logicalProjects],
  );

  useEffect(() => {
    if (!open || activeTab === 'archived') {
      setDeepResults([]);
      return;
    }
    const q = query.trim();
    if (q.length < 2) {
      setDeepResults([]);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void api
        .searchSessions({
          q,
          host: paletteHost === 'all' ? undefined : paletteHost,
          project: paletteProject === 'all' ? undefined : paletteProject,
          provider: paletteProvider === 'all' ? undefined : paletteProvider,
          archived: paletteArchive === 'archived' ? '1' : paletteArchive === 'all' ? 'all' : '0',
          includeContent: true,
          limit: 20,
        })
        .then((res) => {
          if (!cancelled) setDeepResults(res.results ?? []);
        })
        .catch(() => {
          if (!cancelled) setDeepResults([]);
        });
    }, 240);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [activeTab, open, paletteArchive, paletteHost, paletteProject, paletteProvider, query]);

  const allSessionEntries = useMemo<SearchableSessionEntry[]>(() => {
    const out: SearchableSessionEntry[] = [];
    const seen = new Set<string>();
    const sources = [sessionsByHost, archivedSessionsByHost].filter(
      (src): src is ReadonlyMap<string, readonly SessionSummary[]> => Boolean(src),
    );
    const hostById = new Map(hosts.map((h) => [h.id, h]));
    for (const source of sources) {
      for (const [hostId, hostSessions] of source.entries()) {
        const host = hostById.get(hostId);
        if (!host) continue;
        for (const session of hostSessions) {
          const key = `${hostId}:${session.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const projectName = session.projectId ? projectNames.get(session.projectId) ?? null : null;
          const wsName =
            projectName ||
            session.cwd?.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).at(-1) ||
            host.name;
          out.push({
            host,
            session: { ...session, hostId: session.hostId || hostId },
            workspaceKey: resolveWorkspaceKeyForSession(hostId, session.cwd, workspaces, session.workspaceId),
            workspaceName: wsName,
            projectName,
          });
        }
      }
    }
    return out;
  }, [archivedSessionsByHost, hosts, projectNames, sessionsByHost, workspaces]);

  return useMemo<CommandPaletteItem[]>(() => {
    const localMatches = searchRankedSessions(allSessionEntries, query, {
      hostFilter: paletteHost,
      projectFilter: paletteProject,
      providerFilter: paletteProvider,
      archiveFilter: paletteArchive,
      logicalProjects,
    });
    const merged: CommandPaletteItem[] = [];
    const seen = new Set<string>();
    for (const match of localMatches.slice(0, 32)) {
      const key = `${match.host.id}:${match.session.id}`;
      seen.add(key);
      merged.push({
        id: `session:${key}`,
        category: 'session',
        title: match.session.title || match.session.id,
        subtitle: [
          match.host.name,
          match.workspaceName,
          match.session.provider?.toUpperCase(),
          formatRelative(match.session.updatedAt),
        ]
          .filter(Boolean)
          .join(' · '),
        snippet: match.snippet,
        archived: match.session.archived === true,
        highlightTerms: match.highlightTerms,
        keywords: `${match.session.title ?? ''} ${match.host.name} ${match.workspaceName}`,
        run: () => {
          if (!isChatActivityId(activeActivity)) onSelectActivity('sessions');
          onSelectSession(match.host.id, match.session.id);
        },
      });
    }
    for (const deep of deepResults) {
      const hostId = deep.session.hostId ?? '';
      if (!hostId) continue;
      const key = `${hostId}:${deep.session.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const hostLabel = hostNames.get(hostId) ?? hostId;
      merged.push({
        id: `session:${key}`,
        category: 'session',
        title: deep.session.title || deep.session.id,
        subtitle: [hostLabel, deep.session.provider?.toUpperCase(), formatRelative(deep.session.updatedAt)]
          .filter(Boolean)
          .join(' · '),
        snippet: deep.snippet,
        deepMatch: deep.matchedFields.includes('content'),
        archived: deep.session.archived === true,
        highlightTerms: query.trim().split(/\s+/).filter((term) => term && !term.includes(':')),
        keywords: `${deep.session.title ?? ''} ${hostLabel}`,
        run: () => {
          if (!isChatActivityId(activeActivity)) onSelectActivity('sessions');
          onSelectSession(hostId, deep.session.id);
        },
      });
    }
    return merged;
  }, [
    activeActivity,
    allSessionEntries,
    deepResults,
    hostNames,
    logicalProjects,
    onSelectActivity,
    onSelectSession,
    paletteArchive,
    paletteHost,
    paletteProject,
    paletteProvider,
    query,
  ]);
}
