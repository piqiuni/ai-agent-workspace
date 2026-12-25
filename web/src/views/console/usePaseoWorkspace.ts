import { useCallback, useMemo, useState } from 'react';
import {
  api,
  type ApprovalEvent,
  type Host,
  type LogicalProject,
  type ProjectInfo,
  type SessionSummary,
  type Workspace,
} from '../../lib/api';
import {
  findWorkspaceNode,
  groupHostWorkspaces,
  sessionsForWorkspace,
  type PaseoWorkspaceNode,
} from '../../lib/projectGroups';
import {
  parseWorkspaceKey,
  resolveWorkspaceKeyForSession,
} from '../../lib/workspaceTabs';
import { mergeManagedWorkspaces } from '../../lib/workspaceIdentity';
import {
  triggerBackgroundWorkspaceVerifies,
  triggerBackgroundWorkspaceVerify,
} from '../../lib/workspaceState';
import type {
  HistorySessionItem,
  WorkspaceHistoryMenuProps,
} from '../../components/WorkspaceHistoryMenu';
import type { NewSessionSeed } from './useConsoleDialogs';
import type { WorkspaceTabsController } from './useWorkspaceTabs';
import { messageOf } from './sessionEvents';
import { useT } from '../../i18n/store';

export interface UsePaseoWorkspaceOptions {
  hosts: Host[];
  sessionsByHost: Map<string, SessionSummary[]>;
  tabSessionsByHost: Map<string, SessionSummary[]>;
  projectsByHost: Map<string, ProjectInfo[]>;
  logicalProjects: LogicalProject[];
  workspaces: Workspace[];
  unread: Set<string>;
  selectedHostId: string | null;
  selectedSessionId: string | null;
  approvals: ApprovalEvent[];
  workspaceTabs: WorkspaceTabsController;
  setSelectedHostId: (hostId: string | null) => void;
  setSelectedSessionId: (sessionId: string | null) => void;
  setSession: (session: SessionSummary | null) => void;
  setDrawerOpen: (open: boolean) => void;
  setArtifactOpen: (open: boolean) => void;
  setError: (message: string) => void;
  openNewSession: (projectId?: string | null, seed?: NewSessionSeed) => void;
  refreshAfterProjectImport: () => void;
}

export function usePaseoWorkspace({
  hosts,
  sessionsByHost,
  tabSessionsByHost,
  projectsByHost,
  logicalProjects,
  workspaces,
  unread,
  selectedHostId,
  selectedSessionId,
  approvals,
  workspaceTabs,
  setSelectedHostId,
  setSelectedSessionId,
  setSession,
  setDrawerOpen,
  setArtifactOpen,
  setError,
  openNewSession,
  refreshAfterProjectImport,
}: UsePaseoWorkspaceOptions) {
  const { t } = useT();
  const [archivedByHost, setArchivedByHost] = useState<Map<string, SessionSummary[]>>(
    () => new Map(),
  );
  const [loadingArchived, setLoadingArchived] = useState(false);

  const allManagedWorkspaces = useMemo(
    () => mergeManagedWorkspaces(logicalProjects, workspaces),
    [logicalProjects, workspaces],
  );

  const approvalCounts = useMemo(() => {
    const counts = new Map<string, number>();
    if (selectedHostId && selectedSessionId && approvals.length > 0) {
      counts.set(`${selectedHostId}:${selectedSessionId}`, approvals.length);
    }
    return counts;
  }, [selectedHostId, selectedSessionId, approvals]);

  const hostNodes = useMemo(
    () =>
      groupHostWorkspaces(hosts, sessionsByHost, projectsByHost, logicalProjects, {
        workspaces: allManagedWorkspaces,
        unread,
        approvalCounts,
        ungroupedLabel: t('common.label.chats'),
      }),
    [
      hosts,
      sessionsByHost,
      projectsByHost,
      logicalProjects,
      allManagedWorkspaces,
      unread,
      approvalCounts,
      t,
    ],
  );

  const activeWorkspaceNode = useMemo(
    () => findWorkspaceNode(hostNodes, workspaceTabs.activeWorkspaceKey),
    [hostNodes, workspaceTabs.activeWorkspaceKey],
  );

  const hostNameById = useMemo(
    () => new Map(hosts.map((host) => [host.id, host.name])),
    [hosts],
  );

  const activeHistoryItems = useMemo<HistorySessionItem[]>(() => {
    const activeKey = workspaceTabs.activeWorkspaceKey;
    if (activeKey) {
      const parsed = parseWorkspaceKey(activeKey);
      const list = sessionsForWorkspace(
        activeKey,
        sessionsByHost,
        allManagedWorkspaces,
      ).filter((entry) => entry.archived !== true);
      return list.map((session) => {
        const hostId = session.hostId ?? parsed?.hostId ?? '';
        return { hostId, hostName: hostNameById.get(hostId), session };
      });
    }
    const flat: HistorySessionItem[] = [];
    for (const host of hosts) {
      for (const session of sessionsByHost.get(host.id) ?? []) {
        if (session.archived === true) continue;
        flat.push({ hostId: host.id, hostName: host.name, session });
      }
    }
    return flat.sort(
      (left, right) => (right.session.updatedAt ?? 0) - (left.session.updatedAt ?? 0),
    );
  }, [
    workspaceTabs.activeWorkspaceKey,
    sessionsByHost,
    allManagedWorkspaces,
    hosts,
    hostNameById,
  ]);

  const archivedHistoryItems = useMemo<HistorySessionItem[]>(() => {
    const activeKey = workspaceTabs.activeWorkspaceKey;
    const merged = new Map<string, SessionSummary[]>();
    for (const host of hosts) {
      const byId = new Map<string, SessionSummary>();
      for (const session of archivedByHost.get(host.id) ?? []) {
        if (session.archived !== false) byId.set(session.id, { ...session, archived: true });
      }
      for (const session of tabSessionsByHost.get(host.id) ?? []) {
        if (session.archived === true) byId.set(session.id, session);
        else byId.delete(session.id);
      }
      merged.set(host.id, [...byId.values()]);
    }

    if (activeKey) {
      const parsed = parseWorkspaceKey(activeKey);
      return sessionsForWorkspace(activeKey, merged, allManagedWorkspaces).map((session) => {
        const hostId = session.hostId ?? parsed?.hostId ?? '';
        return { hostId, hostName: hostNameById.get(hostId), session };
      });
    }
    const flat: HistorySessionItem[] = [];
    for (const host of hosts) {
      for (const session of merged.get(host.id) ?? []) {
        flat.push({ hostId: host.id, hostName: host.name, session });
      }
    }
    return flat.sort(
      (left, right) => (right.session.updatedAt ?? 0) - (left.session.updatedAt ?? 0),
    );
  }, [
    workspaceTabs.activeWorkspaceKey,
    hosts,
    archivedByHost,
    tabSessionsByHost,
    allManagedWorkspaces,
    hostNameById,
  ]);

  const openSessionKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const view of workspaceTabs.tabs) {
      if (view.tab.kind === 'agent' || view.tab.kind === 'terminal') {
        keys.add(`${view.tab.hostId}:${view.tab.sessionId}`);
      }
    }
    return keys;
  }, [workspaceTabs.tabs]);

  const loadArchivedSessions = useCallback(() => {
    const activeKey = workspaceTabs.activeWorkspaceKey;
    const parsed = parseWorkspaceKey(activeKey);
    setLoadingArchived(true);
    void api
      .indexedSessions({
        host: parsed?.hostId,
        archived: '1',
        limit: 200,
      })
      .then((result) => {
        setArchivedByHost((current) => {
          const next = new Map(current);
          if (parsed?.hostId) {
            next.set(parsed.hostId, []);
          } else {
            for (const host of hosts) next.set(host.id, []);
          }
          for (const entry of result.sessions) {
            const hostId = entry.hostId ?? parsed?.hostId ?? '';
            if (!hostId) continue;
            const list = next.get(hostId) ?? [];
            list.push({ ...entry, archived: true });
            next.set(hostId, list);
          }
          return next;
        });
      })
      .catch(() => {
        /* keep previous archived cache */
      })
      .finally(() => {
        setLoadingArchived(false);
      });
  }, [workspaceTabs.activeWorkspaceKey, hosts]);

  const syncArchivedCache = useCallback(
    (hostId: string, updated: SessionSummary) => {
      setArchivedByHost((current) => {
        const next = new Map(current);
        const existing = next.get(hostId) ?? [];
        if (updated.archived) {
          next.set(hostId, [
            updated,
            ...existing.filter((entry) => entry.id !== updated.id),
          ]);
        } else {
          next.set(
            hostId,
            existing.filter((entry) => entry.id !== updated.id),
          );
        }
        return next;
      });
    },
    [],
  );

  const selectWorkspace = useCallback(
    (node: PaseoWorkspaceNode) => {
      if (node.workspaceId) {
        const managed = allManagedWorkspaces.find((entry) => entry.id === node.workspaceId);
        const host = hosts.find((entry) => entry.id === node.hostId);
        if (managed) {
          void triggerBackgroundWorkspaceVerify(managed, host);
        }
      }
      const latestActive =
        node.sessions.find((entry) => entry.archived !== true) ?? null;
      workspaceTabs.selectWorkspace(
        node.workspaceKey,
        latestActive
          ? { hostId: node.hostId, sessionId: latestActive.id }
          : null,
      );
      setDrawerOpen(false);
      const existingBucket = workspaceTabs.store.buckets[node.workspaceKey];
      const willHaveTabs =
        (existingBucket?.tabs.length ?? 0) > 0 ||
        ((existingBucket?.closed.length ?? 0) === 0 && latestActive !== null);
      if (!willHaveTabs) {
        setSelectedHostId(node.hostId);
        setSelectedSessionId(null);
        setSession(null);
        setArtifactOpen(false);
      }
    },
    [
      allManagedWorkspaces,
      hosts,
      workspaceTabs,
      setDrawerOpen,
      setSelectedHostId,
      setSelectedSessionId,
      setSession,
      setArtifactOpen,
    ],
  );

  const manageWorkspace = useCallback(
    (node: PaseoWorkspaceNode) => {
      if (!node.cwd) return;
      void api
        .importProjects({
          targetProjectId: null,
          name: node.name,
          workspaces: [{ hostId: node.hostId, cwd: node.cwd }],
        })
        .then((result) => {
          void triggerBackgroundWorkspaceVerifies(result.workspaces, hosts);
          refreshAfterProjectImport();
        })
        .catch((cause: unknown) => {
          setError(messageOf(cause, t('console.error.refreshProjects')));
        });
    },
    [hosts, refreshAfterProjectImport, setError, t],
  );

  const resolveWorkspaceKey = useCallback(
    (hostId: string, sessionSummary: Pick<SessionSummary, 'cwd' | 'workspaceId'> | null) =>
      resolveWorkspaceKeyForSession(
        hostId,
        sessionSummary?.cwd ?? null,
        allManagedWorkspaces,
        sessionSummary?.workspaceId,
      ),
    [allManagedWorkspaces],
  );

  const openNewSessionForWorkspace = useCallback(
    (node: Pick<PaseoWorkspaceNode, 'hostId' | 'logicalProjectId' | 'cwd'>) => {
      openNewSession(node.logicalProjectId, {
        hostId: node.hostId,
        projectId: node.logicalProjectId,
        cwd: node.cwd,
      });
    },
    [openNewSession],
  );

  const openNewSessionForActiveWorkspace = useCallback(() => {
    if (activeWorkspaceNode) {
      openNewSessionForWorkspace(activeWorkspaceNode);
    } else {
      openNewSession();
    }
  }, [activeWorkspaceNode, openNewSession, openNewSessionForWorkspace]);

  const historyMenuProps: Omit<
    WorkspaceHistoryMenuProps,
    'onSelectSession' | 'onToggleArchive'
  > = {
    workspaceName: activeWorkspaceNode?.name ?? '',
    workspaceKey: workspaceTabs.activeWorkspaceKey,
    activeSessions: activeHistoryItems,
    archivedSessions: archivedHistoryItems,
    loadingArchived,
    openSessionKeys,
    activeSessionKey:
      selectedHostId && selectedSessionId
        ? `${selectedHostId}:${selectedSessionId}`
        : null,
    unread,
    onLoadArchived: loadArchivedSessions,
  };

  return {
    allManagedWorkspaces,
    hostNodes,
    approvalCounts,
    activeWorkspaceNode,
    activeHistoryItems,
    archivedHistoryItems,
    loadingArchived,
    openSessionKeys,
    historyMenuProps,
    loadArchivedSessions,
    syncArchivedCache,
    selectWorkspace,
    manageWorkspace,
    openNewSessionForWorkspace,
    openNewSessionForActiveWorkspace,
    resolveWorkspaceKey,
  };
}
