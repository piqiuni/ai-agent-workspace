import { useEffect, useRef, type RefObject } from 'react';
import type { TaskWorkspace } from '../../lib/api';
import type { PaseoHostNode } from '../../lib/projectGroups';
import type { SessionAliasIndex } from '../../lib/workspaceTabsReconcile';
import { computeActiveRevealTargets } from './taskWorkspaceMatch';

export interface UseRailActiveRevealOptions {
  asideRef: RefObject<HTMLElement | null>;
  selectedHostId: string | null | undefined;
  selectedSessionId: string | null | undefined;
  hostNodes: readonly PaseoHostNode[];
  taskWorkspaces: readonly TaskWorkspace[];
  parentWorkspaceKeyByTaskId: ReadonlyMap<string, string>;
  sessionIndex?: SessionAliasIndex;
  onRevealHosts: (hostIds: readonly string[]) => void;
  onRevealProjects?: (projectIds: readonly string[]) => void;
  onRevealWorkspaces: (workspaceKeys: readonly string[]) => void;
  onRevealUnmanaged: (unmanagedHostIds: readonly string[], hasUnmanaged: boolean) => void;
  onRevealTasks: (taskIds: readonly string[]) => void;
}

/**
 * Transitions ancestor collapse/expand state once whenever
 * `(selectedHostId, selectedSessionId)` changes to reveal the active row and
 * scroll it into view inside `.rail-list`.
 */
export function useRailActiveReveal({
  asideRef,
  selectedHostId,
  selectedSessionId,
  hostNodes,
  taskWorkspaces,
  parentWorkspaceKeyByTaskId,
  sessionIndex,
  onRevealHosts,
  onRevealProjects,
  onRevealWorkspaces,
  onRevealUnmanaged,
  onRevealTasks,
}: UseRailActiveRevealOptions): void {
  const lastRevealedKeyRef = useRef<string | null>(
    selectedHostId && selectedSessionId ? `${selectedHostId}:${selectedSessionId}` : null,
  );

  useEffect(() => {
    const key =
      selectedHostId && selectedSessionId ? `${selectedHostId}:${selectedSessionId}` : null;
    if (!key || key === lastRevealedKeyRef.current) return;
    const targets = computeActiveRevealTargets(
      selectedHostId,
      selectedSessionId,
      hostNodes,
      taskWorkspaces,
      parentWorkspaceKeyByTaskId,
      sessionIndex,
    );
    if (!targets.hostIds.length && !targets.workspaceKeys.length && !targets.taskIds.length) {
      return;
    }
    lastRevealedKeyRef.current = key;
    if (targets.hostIds.length) onRevealHosts(targets.hostIds);
    if (targets.projectIds.length) onRevealProjects?.(targets.projectIds);
    if (targets.workspaceKeys.length) onRevealWorkspaces(targets.workspaceKeys);
    if (targets.unmanagedHostIds.length || targets.hasUnmanaged) {
      onRevealUnmanaged(targets.unmanagedHostIds, targets.hasUnmanaged);
    }
    // Issue #653: Selecting a subtask or session must not auto-expand collapsed
    // subtasks in the left list; only explicit chevron clicks toggle them.
    void onRevealTasks;

    if (typeof requestAnimationFrame === 'function') {
      const frame = requestAnimationFrame(() => {
        const scroller = asideRef.current?.querySelector<HTMLElement>('.rail-list');
        const activeRow = scroller?.querySelector<HTMLElement>(
          '[data-context-type="session"][aria-current="true"]',
        );
        if (!scroller || !activeRow) return;
        const sRect = scroller.getBoundingClientRect();
        const rRect = activeRow.getBoundingClientRect();
        if (rRect.top < sRect.top + 8 || rRect.bottom > sRect.bottom - 8) {
          scroller.scrollTop += rRect.top - sRect.top - 16;
        }
      });
      return () => cancelAnimationFrame(frame);
    }
  }, [
    selectedHostId,
    selectedSessionId,
    hostNodes,
    taskWorkspaces,
    parentWorkspaceKeyByTaskId,
    sessionIndex,
  ]);
}
