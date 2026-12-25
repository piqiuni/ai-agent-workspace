import type { Host, LogicalProject } from './api';
import type {
  PaseoHostNode,
  PaseoWorkspaceNode,
  WorkspaceStatusSummary,
} from './projectGroups';

export interface ProjectFirstWorkspaceEntry {
  node: PaseoWorkspaceNode;
  host: Host;
}

export interface ProjectFirstGroup {
  projectId: string;
  name: string;
  workspaces: ProjectFirstWorkspaceEntry[];
  hosts: Host[];
  status: WorkspaceStatusSummary;
  latestUpdatedAt: number;
  hasPinned: boolean;
}

export interface ProjectFirstTreeModel {
  projects: ProjectFirstGroup[];
  standalone: ProjectFirstWorkspaceEntry[];
  unmanaged: ProjectFirstWorkspaceEntry[];
}

function emptyStatus(): WorkspaceStatusSummary {
  return {
    runningCount: 0,
    waitingCount: 0,
    approvalCount: 0,
    unreadCount: 0,
    sessionCount: 0,
    heartbeatActive: false,
    latestUpdatedAt: 0,
  };
}

function aggregateStatus(
  entries: readonly ProjectFirstWorkspaceEntry[],
): WorkspaceStatusSummary {
  const summary = emptyStatus();
  for (const { node } of entries) {
    summary.runningCount += node.status.runningCount;
    summary.waitingCount += node.status.waitingCount;
    summary.approvalCount += node.status.approvalCount;
    summary.unreadCount += node.status.unreadCount;
    summary.sessionCount += node.status.sessionCount;
    if (node.status.heartbeatActive) summary.heartbeatActive = true;
    if (node.status.latestUpdatedAt > summary.latestUpdatedAt) {
      summary.latestUpdatedAt = node.status.latestUpdatedAt;
    }
  }
  return summary;
}

function compareWorkspaceEntries(
  left: ProjectFirstWorkspaceEntry,
  right: ProjectFirstWorkspaceEntry,
): number {
  const leftPin = left.node.pinned ? 1 : 0;
  const rightPin = right.node.pinned ? 1 : 0;
  if (leftPin !== rightPin) return rightPin - leftPin;
  const delta = right.node.status.latestUpdatedAt - left.node.status.latestUpdatedAt;
  if (delta !== 0) return delta;
  const nameDiff = left.node.name.localeCompare(right.node.name);
  if (nameDiff !== 0) return nameDiff;
  return left.host.name.localeCompare(right.host.name);
}

/**
 * Transforms Host-grouped workspace nodes into a Project-first tree model:
 * - `projects`: Level-1 Logical Projects (`logicalProjectId !== null`) merged across Hosts.
 * - `standalone`: Active standalone workspaces (`logicalProjectId === null`), pinned first then recent.
 * - `unmanaged`: Unmanaged directories across Hosts, kept collapsed at the bottom.
 */
export function buildProjectFirstGroups(
  hostNodes: readonly PaseoHostNode[],
  logicalProjects: readonly LogicalProject[] = [],
): ProjectFirstTreeModel {
  const projectById = new Map(logicalProjects.map((project) => [project.id, project]));
  const projectBuckets = new Map<
    string,
    { name: string; entries: ProjectFirstWorkspaceEntry[] }
  >();
  const standalone: ProjectFirstWorkspaceEntry[] = [];
  const unmanaged: ProjectFirstWorkspaceEntry[] = [];

  for (const hostNode of hostNodes) {
    const { host } = hostNode;
    for (const node of hostNode.workspaces) {
      if (node.archived === true) continue;
      if (node.logicalProjectId === null) {
        standalone.push({ node, host });
        continue;
      }
      const projectId = node.logicalProjectId;
      let bucket = projectBuckets.get(projectId);
      if (!bucket) {
        const logical = projectById.get(projectId);
        bucket = {
          name: logical?.name || node.name || projectId,
          entries: [],
        };
        projectBuckets.set(projectId, bucket);
      }
      bucket.entries.push({ node, host });
    }
    for (const node of hostNode.unmanaged) {
      if (node.archived === true) continue;
      unmanaged.push({ node, host });
    }
  }

  const projects: ProjectFirstGroup[] = [...projectBuckets.entries()]
    .map(([projectId, bucket]) => {
      const sorted = bucket.entries.slice().sort(compareWorkspaceEntries);
      const seenHosts = new Set<string>();
      const hosts: Host[] = [];
      for (const entry of sorted) {
        if (seenHosts.has(entry.host.id)) continue;
        seenHosts.add(entry.host.id);
        hosts.push(entry.host);
      }
      const status = aggregateStatus(sorted);
      return {
        projectId,
        name: bucket.name,
        workspaces: sorted,
        hosts,
        status,
        latestUpdatedAt: status.latestUpdatedAt,
        hasPinned: sorted.some((entry) => entry.node.pinned === true),
      };
    })
    .sort((left, right) => {
      const leftPin = left.hasPinned ? 1 : 0;
      const rightPin = right.hasPinned ? 1 : 0;
      if (leftPin !== rightPin) return rightPin - leftPin;
      const delta = right.latestUpdatedAt - left.latestUpdatedAt;
      if (delta !== 0) return delta;
      return left.name.localeCompare(right.name);
    });

  standalone.sort(compareWorkspaceEntries);
  unmanaged.sort(compareWorkspaceEntries);

  return { projects, standalone, unmanaged };
}
