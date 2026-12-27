import type { SessionSummary, TaskWorkspace, Workspace } from '../../lib/api';
import type { PaseoHostNode, PaseoWorkspaceNode } from '../../lib/projectGroups';
import { normalizeWorkspacePath } from '../../lib/workspaceTabs';
import {
  isSessionRowActive,
  type SessionAliasIndex,
} from '../../lib/workspaceTabsReconcile';

function stripPrefix(id: string): string {
  if (id.startsWith('paseo:')) return id.slice('paseo:'.length);
  if (id.startsWith('agy:')) return id.slice('agy:'.length);
  if (id.startsWith('claude:')) return id.slice('claude:'.length);
  return id;
}

function isPrefixMatch(candidate: string, root: string): boolean {
  if (!candidate || !root) return false;
  if (candidate === root) return true;
  if (root === '/') return candidate.startsWith('/');
  return candidate.startsWith(`${root}/`);
}

/**
 * Normalizes POSIX `/home/<user>/...` and `/homes/<user>/...` prefixes into a
 * host-relative key so symlinked/aliased SSH homes (e.g. `/home/ldl/nav_agent`
 * vs `/homes/250404017/nav_agent`) map to the same parent workspace node.
 */
function posixHomeAliasPath(normalized: string): string | null {
  const match = normalized.match(/^\/homes?\/[^/]+\/(.+)$/);
  return match ? `~/${match[1]}` : null;
}

function nodeCandidateRoots(
  node: PaseoWorkspaceNode,
  workspaceById: ReadonlyMap<string, Workspace>,
): string[] {
  const roots = new Set<string>();
  const cwd = normalizeWorkspacePath(node.cwd);
  if (cwd) roots.add(cwd);
  if (node.workspaceId) {
    const ws = workspaceById.get(node.workspaceId);
    const hostRoot = normalizeWorkspacePath(ws?.verification?.hostRoot);
    if (hostRoot) roots.add(hostRoot);
  }
  return [...roots];
}

function matchPathScore(twPath: string, root: string): number {
  if (!twPath || !root) return 0;
  if (twPath === root) return 10_000 + root.length;
  if (isPrefixMatch(twPath, root)) return 5_000 + root.length;
  const twHome = posixHomeAliasPath(twPath);
  const rootHome = posixHomeAliasPath(root);
  if (twHome && rootHome) {
    if (twHome === rootHome) return 3_000 + rootHome.length;
    if (isPrefixMatch(twHome, rootHome)) return 2_000 + rootHome.length;
  }
  return 0;
}

export function resolveSessionByAlias(
  hostId: string,
  sessionId: string,
  index: SessionAliasIndex,
): SessionSummary | null {
  const key = `${hostId}:${sessionId}`;
  const direct = index.direct.get(key);
  if (direct) return direct;
  const remapped = index.aliases.get(key);
  if (remapped) {
    const hit = index.direct.get(`${hostId}:${remapped}`);
    if (hit) return hit;
  }
  const stripped = stripPrefix(sessionId);
  if (stripped && stripped !== sessionId) {
    const strippedKey = `${hostId}:${stripped}`;
    const hit = index.direct.get(strippedKey);
    if (hit) return hit;
    const strippedRemap = index.aliases.get(strippedKey);
    if (strippedRemap) {
      const remappedHit = index.direct.get(`${hostId}:${strippedRemap}`);
      if (remappedHit) return remappedHit;
    }
  }
  return null;
}

export function resolveBoundTaskSessions(
  tw: TaskWorkspace,
  index: SessionAliasIndex | undefined,
  options: { includeArchived?: boolean } = {},
): SessionSummary[] {
  if (!index) return [];
  const ordered = tw.sessions
    .slice()
    .sort((left, right) => left.sortOrder - right.sortOrder || left.addedAt - right.addedAt);
  const out: SessionSummary[] = [];
  const seen = new Set<string>();
  for (const bound of ordered) {
    const matched = resolveSessionByAlias(bound.hostId, bound.sessionId, index);
    if (!matched) continue;
    if (!options.includeArchived && !tw.archived && matched.archived === true) continue;
    if (seen.has(matched.id)) continue;
    seen.add(matched.id);
    out.push(matched);
  }
  return out;
}

export function taskWorkspaceHasActiveSession(
  tw: TaskWorkspace,
  selectedHostId: string | null | undefined,
  selectedSessionId: string | null | undefined,
  index?: SessionAliasIndex,
): boolean {
  if (!selectedHostId || !selectedSessionId) return false;
  if (index) {
    const resolved = resolveBoundTaskSessions(tw, index, { includeArchived: true });
    if (
      resolved.some((session) =>
        isSessionRowActive(session.hostId ?? tw.hostId, session, selectedHostId, selectedSessionId),
      )
    ) {
      return true;
    }
  }
  return tw.sessions.some((bound) =>
    isSessionRowActive(bound.hostId, { id: bound.sessionId }, selectedHostId, selectedSessionId),
  );
}

export function buildBoundSessionKeySet(
  childTasks: readonly TaskWorkspace[],
  index?: SessionAliasIndex,
): Set<string> {
  const keys = new Set<string>();
  for (const tw of childTasks) {
    for (const bound of tw.sessions) {
      keys.add(`${bound.hostId}:${bound.sessionId}`);
      const stripped = stripPrefix(bound.sessionId);
      if (stripped) keys.add(`${bound.hostId}:${stripped}`);
      if (index) {
        const resolved = resolveSessionByAlias(bound.hostId, bound.sessionId, index);
        if (resolved) {
          keys.add(`${resolved.hostId ?? bound.hostId}:${resolved.id}`);
          keys.add(`${resolved.hostId ?? bound.hostId}:${stripPrefix(resolved.id)}`);
          if (resolved.nativeId) keys.add(`${resolved.hostId ?? bound.hostId}:${resolved.nativeId}`);
          if (resolved.paseoAgentId) {
            const bare = stripPrefix(resolved.paseoAgentId);
            keys.add(`${resolved.hostId ?? bound.hostId}:paseo:${bare}`);
            keys.add(`${resolved.hostId ?? bound.hostId}:${bare}`);
          }
        }
      }
    }
  }
  return keys;
}

export function isSessionBoundToAnyTask(
  hostId: string,
  session: SessionSummary,
  boundKeys: ReadonlySet<string>,
): boolean {
  if (boundKeys.size === 0) return false;
  const candidates = [session.id, stripPrefix(session.id)];
  if (session.nativeId) {
    candidates.push(session.nativeId, stripPrefix(session.nativeId));
  }
  if (session.conversationId) {
    candidates.push(session.conversationId, stripPrefix(session.conversationId));
  }
  if (session.paseoAgentId) {
    const bare = stripPrefix(session.paseoAgentId);
    candidates.push(`paseo:${bare}`, bare);
  }
  return candidates.some((id) => Boolean(id) && boundKeys.has(`${hostId}:${id}`));
}

export interface MatchedTaskWorkspacesResult {
  byWorkspaceKey: Map<string, TaskWorkspace[]>;
  orphansByProjectKey: Map<string, TaskWorkspace[]>;
  parentWorkspaceKeyByTaskId: Map<string, string>;
}

/**
 * Matches TaskWorkspaces to parent PaseoWorkspaceNodes on the same host via:
 * 1) normalized equality on projectCwd/worktreePath vs ws.cwd/hostRoot,
 * 2) longest prefix match,
 * 3) POSIX `/home/<user>` vs `/homes/<user>` alias match,
 * 4) unique bound-session overlap on that host.
 */
export function matchTaskWorkspacesToHostNodes(
  taskWorkspaces: readonly TaskWorkspace[],
  hostNodes: readonly PaseoHostNode[],
  workspaces: readonly Workspace[] = [],
  sessionIndex?: SessionAliasIndex,
): MatchedTaskWorkspacesResult {
  const workspaceById = new Map(workspaces.map((ws) => [ws.id, ws]));
  const nodesByHost = new Map<
    string,
    Array<{ node: PaseoWorkspaceNode; managed: boolean; roots: string[]; sessionIds: Set<string> }>
  >();

  for (const hostNode of hostNodes) {
    const entries: Array<{
      node: PaseoWorkspaceNode;
      managed: boolean;
      roots: string[];
      sessionIds: Set<string>;
    }> = [];
    for (const node of hostNode.workspaces) {
      entries.push({
        node,
        managed: true,
        roots: nodeCandidateRoots(node, workspaceById),
        sessionIds: new Set(node.sessions.flatMap((s) => [s.id, stripPrefix(s.id)])),
      });
    }
    for (const node of hostNode.unmanaged) {
      entries.push({
        node,
        managed: false,
        roots: nodeCandidateRoots(node, workspaceById),
        sessionIds: new Set(node.sessions.flatMap((s) => [s.id, stripPrefix(s.id)])),
      });
    }
    nodesByHost.set(hostNode.host.id, entries);
  }

  const byWorkspaceKey = new Map<string, TaskWorkspace[]>();
  const orphansByProjectKey = new Map<string, TaskWorkspace[]>();
  const parentWorkspaceKeyByTaskId = new Map<string, string>();

  for (const tw of taskWorkspaces) {
    const candidates = nodesByHost.get(tw.hostId) ?? [];
    const twPaths = [
      normalizeWorkspacePath(tw.projectCwd),
      normalizeWorkspacePath(tw.worktreePath),
    ].filter(Boolean);

    let bestNode: PaseoWorkspaceNode | null = null;
    let bestScore = 0;

    for (const entry of candidates) {
      const managedBonus = entry.managed ? 1 : 0;
      let entryScore = 0;
      for (const twPath of twPaths) {
        for (const root of entry.roots) {
          const score = matchPathScore(twPath, root);
          if (score > entryScore) entryScore = score;
        }
      }
      if (entryScore > 0) {
        const total = entryScore * 2 + managedBonus;
        if (total > bestScore) {
          bestScore = total;
          bestNode = entry.node;
        }
      }
    }

    if (!bestNode && tw.sessions.length > 0) {
      const sessionMatches = candidates.filter((entry) =>
        tw.sessions.some((bound) => {
          if (entry.sessionIds.has(bound.sessionId) || entry.sessionIds.has(stripPrefix(bound.sessionId))) {
            return true;
          }
          if (!sessionIndex) return false;
          const resolved = resolveSessionByAlias(bound.hostId, bound.sessionId, sessionIndex);
          return Boolean(
            resolved && (entry.sessionIds.has(resolved.id) || entry.sessionIds.has(stripPrefix(resolved.id))),
          );
        }),
      );
      if (sessionMatches.length === 1) {
        bestNode = sessionMatches[0]!.node;
      }
    }

    if (bestNode) {
      const list = byWorkspaceKey.get(bestNode.workspaceKey) ?? [];
      list.push(tw);
      byWorkspaceKey.set(bestNode.workspaceKey, list);
      parentWorkspaceKeyByTaskId.set(tw.id, bestNode.workspaceKey);
    } else {
      const fallbackKey = `${tw.hostId}::${normalizeWorkspacePath(tw.projectCwd)}`;
      const list = orphansByProjectKey.get(fallbackKey) ?? [];
      list.push(tw);
      orphansByProjectKey.set(fallbackKey, list);
    }
  }

  return { byWorkspaceKey, orphansByProjectKey, parentWorkspaceKeyByTaskId };
}

export function workspaceParentDisambiguator(cwd: string | null): string {
  if (!cwd) return '';
  const parts = cwd.replace(/\\/g, '/').replace(/\/+$/, '').split('/').filter(Boolean);
  if (parts.length < 2) return '';
  return `…/${parts[parts.length - 2]}`;
}

export interface ActiveRevealTargets {
  hostIds: string[];
  projectIds: string[];
  workspaceKeys: string[];
  unmanagedHostIds: string[];
  hasUnmanaged: boolean;
  taskIds: string[];
}

/**
 * Finds the ancestor host, logical project, workspace node, unmanaged flag,
 * and subtask IDs that contain `(selectedHostId, selectedSessionId)` so both
 * sidebars auto-expand cleanly to reveal the active row.
 */
export function computeActiveRevealTargets(
  selectedHostId: string | null | undefined,
  selectedSessionId: string | null | undefined,
  hostNodes: readonly PaseoHostNode[],
  taskWorkspaces: readonly TaskWorkspace[],
  parentWorkspaceKeyByTaskId: ReadonlyMap<string, string>,
  sessionIndex?: SessionAliasIndex,
): ActiveRevealTargets {
  const hostIds = new Set<string>();
  const projectIds = new Set<string>();
  const workspaceKeys = new Set<string>();
  const unmanagedHostIds = new Set<string>();
  const taskIds = new Set<string>();
  let hasUnmanaged = false;

  if (!selectedHostId || !selectedSessionId) {
    return {
      hostIds: [],
      projectIds: [],
      workspaceKeys: [],
      unmanagedHostIds: [],
      hasUnmanaged: false,
      taskIds: [],
    };
  }

  const nodeByKey = new Map<string, { node: PaseoWorkspaceNode; hostId: string; unmanaged: boolean }>();
  for (const hostNode of hostNodes) {
    for (const node of hostNode.workspaces) {
      nodeByKey.set(node.workspaceKey, { node, hostId: hostNode.host.id, unmanaged: false });
      if (
        node.sessions.some((session) =>
          isSessionRowActive(
            session.hostId ?? hostNode.host.id,
            session,
            selectedHostId,
            selectedSessionId,
          ),
        )
      ) {
        hostIds.add(hostNode.host.id);
        workspaceKeys.add(node.workspaceKey);
        if (node.logicalProjectId) projectIds.add(node.logicalProjectId);
      }
    }
    for (const node of hostNode.unmanaged) {
      nodeByKey.set(node.workspaceKey, { node, hostId: hostNode.host.id, unmanaged: true });
      if (
        node.sessions.some((session) =>
          isSessionRowActive(
            session.hostId ?? hostNode.host.id,
            session,
            selectedHostId,
            selectedSessionId,
          ),
        )
      ) {
        hostIds.add(hostNode.host.id);
        workspaceKeys.add(node.workspaceKey);
        unmanagedHostIds.add(hostNode.host.id);
        hasUnmanaged = true;
      }
    }
  }

  for (const tw of taskWorkspaces) {
    if (!taskWorkspaceHasActiveSession(tw, selectedHostId, selectedSessionId, sessionIndex)) {
      continue;
    }
    taskIds.add(tw.id);
    hostIds.add(tw.hostId);
    const parentKey = parentWorkspaceKeyByTaskId.get(tw.id);
    if (parentKey) {
      workspaceKeys.add(parentKey);
      const info = nodeByKey.get(parentKey);
      if (info) {
        if (info.node.logicalProjectId) projectIds.add(info.node.logicalProjectId);
        if (info.unmanaged) {
          unmanagedHostIds.add(info.hostId);
          hasUnmanaged = true;
        }
      }
    } else {
      workspaceKeys.add(`${tw.hostId}::${normalizeWorkspacePath(tw.projectCwd)}`);
    }
  }

  return {
    hostIds: [...hostIds],
    projectIds: [...projectIds],
    workspaceKeys: [...workspaceKeys],
    unmanagedHostIds: [...unmanagedHostIds],
    hasUnmanaged,
    taskIds: [...taskIds],
  };
}

