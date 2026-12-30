import type {
  ApprovalEvent,
  LogicalProject,
  ServiceInfo,
  SessionSummary,
} from '../../lib/api';
import type { InspectorMode } from '../../components/WorkspaceHeader';
import type { WorkspaceTabItem } from '../../components/WorkspaceTabBar';
import { basename, normalizeTimestamp } from '../../lib/format';
import { swarmLiveActiveCount } from '../../lib/agySwarmModel';
import { normalizeSessionOwnership } from '../../lib/readonlySession';
import {
  isSessionActivelyRunning,
  isSessionWaitingApproval,
} from '../../lib/sessionStatus';
import type { WorkspaceTab, WorkspaceTabView } from '../../lib/workspaceTabs';
import type { Translator } from '../../i18n/store';
import { sessionKey } from './sessionEvents';

export function buildWorkspaceTabItems({
  views,
  tabSessionsByHost,
  services,
  selectedSessionId,
  selectedHostId = null,
  activeSession = null,
  approvals,
  unread,
  t,
}: {
  views: WorkspaceTabView[];
  tabSessionsByHost: Map<string, SessionSummary[]>;
  services: ServiceInfo[];
  selectedSessionId: string | null;
  selectedHostId?: string | null;
  activeSession?: SessionSummary | null;
  approvals: ApprovalEvent[];
  unread?: ReadonlySet<string>;
  t: Translator['t'];
}): WorkspaceTabItem[] {
  return views.flatMap<WorkspaceTabItem>((view) => {
    const { tab } = view;
    if (tab.kind === 'service') {
      const service = services.find(
        (entry) => entry.hostId === tab.hostId && entry.id === tab.serviceId,
      );
      return [{
        id: tab.id,
        kind: tab.kind,
        title: service?.label ?? `Service ${tab.serviceId.slice(0, 6)}`,
        running: false,
        approval: false,
        dormant: view.dormant,
      }];
    }
    const hostRows = tabSessionsByHost.get(tab.hostId) ?? [];
    const exactRow = hostRows.find((entry) => entry.id === tab.sessionId) ?? null;
    const aliasRow =
      exactRow ??
      hostRows.find(
        (entry) =>
          entry.nativeId === tab.sessionId ||
          (entry.nativeId ? `agy:${entry.nativeId}` === tab.sessionId : false) ||
          (entry.nativeId ? `claude:${entry.nativeId}` === tab.sessionId : false),
      ) ??
      null;
    const activeFallback =
      !aliasRow &&
      tab.kind === 'agent' &&
      activeSession &&
      tab.hostId === selectedHostId &&
      (activeSession.id === tab.sessionId || activeSession.nativeId === tab.sessionId)
        ? activeSession
        : null;
    const row = aliasRow ?? activeFallback;
    const indexed = row ? normalizeSessionOwnership(row) : null;
    // Suppress ghost agent tabs with no backing session record so the empty
    // start view never displays a phantom "Untitled session •" tab.
    if (tab.kind === 'agent' && !indexed) {
      return [];
    }
    const key = sessionKey(tab.hostId, tab.sessionId);
    return [{
      id: tab.id,
      kind: tab.kind,
      title:
        tab.kind === 'terminal'
          ? `Terminal · ${indexed?.title || 'session'}`
          : indexed?.title || t('console.title.untitledSession'),
      running:
        isSessionActivelyRunning(indexed) || isSessionWaitingApproval(indexed),
      approval:
        tab.kind === 'agent' &&
        tab.sessionId === selectedSessionId &&
        approvals.length > 0,
      dormant: view.dormant,
      waitingCount:
        tab.kind === 'agent' ? Math.max(0, Math.trunc(indexed?.waitingCount ?? 0)) : 0,
      heartbeatActive:
        tab.kind === 'agent' ? Boolean(indexed?.heartbeatActive) : false,
      swarmActiveCount:
        tab.kind === 'agent' ? swarmLiveActiveCount(indexed?.swarmSummary, indexed?.status) : 0,
      hostId: tab.hostId,
      session: indexed,
      isUnread:
        indexed?.markedUnread === true || Boolean(unread?.has(key)),
    }];
  });
}

export function activeServiceFor({
  activeTab,
  services,
}: {
  activeTab: WorkspaceTab | null;
  services: ServiceInfo[];
}): ServiceInfo | null {
  return activeTab?.kind === 'service'
    ? services.find(
        (entry) =>
          entry.hostId === activeTab.hostId && entry.id === activeTab.serviceId,
      ) ?? null
    : null;
}

export function deriveProjectTitle({
  activeTab,
  currentService,
  session,
  selectedHostId,
  logicalProjects,
  projectFilter,
  activeWorkspaceName = null,
  t,
}: {
  activeTab: WorkspaceTab | null;
  currentService: ServiceInfo | null;
  session: SessionSummary | null;
  selectedHostId: string | null;
  logicalProjects: LogicalProject[];
  projectFilter: string;
  activeWorkspaceName?: string | null;
  t: Translator['t'];
}): string {
  if (activeTab?.kind === 'service') {
    return currentService?.label ?? t('console.title.servicePreview');
  }
  if (activeWorkspaceName) {
    return activeWorkspaceName;
  }
  const cwd = session?.cwd ?? null;
  if (cwd && selectedHostId) {
    const normalize = (value: string) =>
      value.replace(/\\/g, '/').replace(/\/+$/, '');
    const target = normalize(cwd);
    const logical = logicalProjects.find((project) =>
      project.workspaces.some((workspace) => {
        if (workspace.hostId !== selectedHostId) return false;
        const root = normalize(workspace.cwd);
        return target === root || target.startsWith(`${root}/`);
      }),
    );
    if (logical) return logical.name;
  }
  if (session?.projectId) {
    const named = logicalProjects.find(
      (project) => project.id === session.projectId,
    );
    if (named) return named.name;
  }
  if (cwd) return basename(cwd) || t('console.title.workspace');
  if (projectFilter !== 'all') {
    return (
      logicalProjects.find((project) => project.id === projectFilter)?.name ??
      t('console.title.selectedProject')
    );
  }
  return t('console.title.workspace');
}

export function unreadSessionKeys(
  sessionsByHost: Map<string, SessionSummary[]>,
  readMap: Record<string, number>,
): Set<string> {
  const unread = new Set<string>();
  for (const [hostId, sessions] of sessionsByHost) {
    for (const entry of sessions) {
      const key = sessionKey(hostId, entry.id);
      if (entry.markedUnread === true) {
        unread.add(key);
        continue;
      }
      const updatedAt = normalizeTimestamp(entry.updatedAt);
      const locallyRead =
        updatedAt !== null && (readMap[key] ?? 0) >= updatedAt;
      const isUnread = locallyRead
        ? false
        : entry.unread ??
          (updatedAt !== null && (readMap[key] ?? 0) < updatedAt);
      if (isUnread) unread.add(key);
    }
  }
  return unread;
}

export function inspectorAvailability(
  session: SessionSummary | null,
  selectedSessionId: string | null,
  selectedClaude: boolean,
  serviceCount: number,
  activeCwd?: string | null,
): Partial<Record<InspectorMode, boolean>> {
  return {
    changes: Boolean(session) && !selectedClaude,
    git: Boolean(session?.cwd || activeCwd),
    terminal: Boolean(selectedSessionId),
    preview: serviceCount > 0,
  };
}
