import type { PaseoWorkspaceNode } from './projectGroups';

export interface PartitionedWorkspaceNodes {
  /** Active managed workspaces attached to a logical project (`logicalProjectId !== null`). */
  projectWorkspaces: PaseoWorkspaceNode[];
  /** Active standalone workspaces without a project (`logicalProjectId === null`). */
  standaloneWorkspaces: PaseoWorkspaceNode[];
  /** Archived workspaces (excluded from the active rail, surfaced in Archived tab). */
  archivedWorkspaces: PaseoWorkspaceNode[];
}

export function isStandaloneWorkspaceNode(
  node: Pick<PaseoWorkspaceNode, 'logicalProjectId'>,
): boolean {
  return node.logicalProjectId === null;
}

/**
 * Sorts workspace nodes with pinned workspaces first, then most-recent
 * activity descending, and finally display name ascending.
 */
export function sortWorkspaceNodesWithPins(
  nodes: readonly PaseoWorkspaceNode[],
): PaseoWorkspaceNode[] {
  return nodes.slice().sort((left, right) => {
    const leftPin = left.pinned ? 1 : 0;
    const rightPin = right.pinned ? 1 : 0;
    if (leftPin !== rightPin) return rightPin - leftPin;
    const delta = right.status.latestUpdatedAt - left.status.latestUpdatedAt;
    if (delta !== 0) return delta;
    return left.name.localeCompare(right.name);
  });
}

/**
 * Splits managed workspace nodes into project-grouped, standalone ("No project"),
 * and archived collections without mutating the input array.
 */
export function partitionWorkspaceNodes(
  nodes: readonly PaseoWorkspaceNode[],
): PartitionedWorkspaceNodes {
  const projectWorkspaces: PaseoWorkspaceNode[] = [];
  const standaloneWorkspaces: PaseoWorkspaceNode[] = [];
  const archivedWorkspaces: PaseoWorkspaceNode[] = [];

  for (const node of nodes) {
    if (node.archived === true) {
      archivedWorkspaces.push(node);
      continue;
    }
    if (isStandaloneWorkspaceNode(node)) {
      standaloneWorkspaces.push(node);
    } else {
      projectWorkspaces.push(node);
    }
  }

  return {
    projectWorkspaces: sortWorkspaceNodesWithPins(projectWorkspaces),
    standaloneWorkspaces: sortWorkspaceNodesWithPins(standaloneWorkspaces),
    archivedWorkspaces: archivedWorkspaces
      .slice()
      .sort((a, b) => (b.archivedAt ?? b.status.latestUpdatedAt) - (a.archivedAt ?? a.status.latestUpdatedAt)),
  };
}
