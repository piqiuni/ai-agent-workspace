import { useEffect, useRef, type RefObject } from 'react';
import type { SessionSummary } from '../../lib/api';
import { isSessionRowActive } from '../../lib/workspaceTabsReconcile';

interface RailRevealWorkspace {
  workspaceKey: string;
}

interface RailRevealHostNode {
  workspaces: readonly RailRevealWorkspace[];
  unmanaged: readonly RailRevealWorkspace[];
}

export interface RailRevealInput {
  asideRef: RefObject<HTMLElement | null>;
  selectedWorkspaceKey: string | null;
  selectedHostId: string | null;
  selectedSessionId: string | null;
  hostNodes: readonly RailRevealHostNode[];
  sessionsByHost: ReadonlyMap<string, readonly SessionSummary[]>;
  expandedWorkspaces: ReadonlySet<string>;
  ensureExpanded: (workspaceKey: string) => void;
}

export function revealRailTarget(aside: HTMLElement, target: HTMLElement): void {
  const scroller = aside.querySelector<HTMLElement>('.rail-list') ?? aside;
  const asideRect = scroller.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  if (
    targetRect.top < asideRect.top + 8 ||
    targetRect.bottom > asideRect.bottom - 8
  ) {
    scroller.scrollTop += targetRect.top - asideRect.top - 16;
  }
}

/**
 * Auto-expansion belongs to a selection transition, not to a render pass.
 * Keeping this pure makes the collapse/expand matrix deterministic.
 */
export function shouldAutoExpandWorkspace(
  previousSelected: string | null,
  selected: string | null,
): boolean {
  return Boolean(selected && selected !== previousSelected);
}

/**
 * Keeps the left rail aligned with the active session tab. The index can load
 * after the tab selection, so this waits for both the workspace and session
 * evidence before scrolling and retries when that index changes.
 */
export function useRailReveal(input: RailRevealInput): void {
  const lastRevealRef = useRef('');
  const lastSelectionRef = useRef<string | null>(
    input.selectedHostId && input.selectedSessionId
      ? `${input.selectedHostId}:${input.selectedSessionId}`
      : null,
  );
  const lastSelectedWorkspaceRef = useRef<string | null>(input.selectedWorkspaceKey);

  useEffect(() => {
    const aside = input.asideRef.current;
    if (!aside || !input.selectedWorkspaceKey) return;

    const currentSelectionKey =
      input.selectedHostId && input.selectedSessionId
        ? `${input.selectedHostId}:${input.selectedSessionId}`
        : null;
    const selectionChanged =
      Boolean(currentSelectionKey && currentSelectionKey !== lastSelectionRef.current);
    const workspaceOnlyChanged =
      !currentSelectionKey &&
      shouldAutoExpandWorkspace(
        lastSelectedWorkspaceRef.current,
        input.selectedWorkspaceKey,
      );

    if (selectionChanged) {
      lastSelectionRef.current = currentSelectionKey;
      lastSelectedWorkspaceRef.current = input.selectedWorkspaceKey;
      input.ensureExpanded(input.selectedWorkspaceKey);
    } else if (workspaceOnlyChanged) {
      lastSelectedWorkspaceRef.current = input.selectedWorkspaceKey;
      input.ensureExpanded(input.selectedWorkspaceKey);
    } else {
      return;
    }
    const sessionLoaded =
      input.selectedHostId !== null &&
      input.selectedSessionId !== null &&
      (input.sessionsByHost.get(input.selectedHostId) ?? []).some((session) =>
        isSessionRowActive(
          input.selectedHostId,
          session,
          input.selectedHostId,
          input.selectedSessionId,
        ),
      );
    const workspaceLoaded = input.hostNodes.some(
      (hostNode) =>
        hostNode.workspaces.some(
          (workspace) => workspace.workspaceKey === input.selectedWorkspaceKey,
        ) ||
        hostNode.unmanaged.some(
          (workspace) => workspace.workspaceKey === input.selectedWorkspaceKey,
        ),
    );
    if (!workspaceLoaded && !sessionLoaded) return;

    const sessionNodes = [
      ...aside.querySelectorAll<HTMLElement>('[data-context-type="session"]'),
    ];
    const targetSession = sessionLoaded
      ? sessionNodes.find(
          (node) =>
            node.getAttribute('aria-current') === 'true' &&
            node.dataset.hostId === input.selectedHostId,
        ) ??
        sessionNodes.find(
          (node) =>
            node.dataset.hostId === input.selectedHostId &&
            node.dataset.sessionId === input.selectedSessionId,
        )
      : null;
    const targetWorkspace = [
      ...aside.querySelectorAll<HTMLElement>('[data-workspace-key]'),
    ].find((node) => node.dataset.workspaceKey === input.selectedWorkspaceKey);
    const target = targetSession ?? targetWorkspace;
    if (!target) return;

    const revealKey = `${input.selectedWorkspaceKey}:${
      targetSession ? input.selectedSessionId : ''
    }`;
    if (revealKey === lastRevealRef.current) return;
    lastRevealRef.current = revealKey;

    const frame =
      typeof globalThis.requestAnimationFrame === 'function'
        ? globalThis.requestAnimationFrame(() => revealRailTarget(aside, target))
        : null;
    return () => {
      if (frame !== null) globalThis.cancelAnimationFrame(frame);
    };
  }, [
    input.expandedWorkspaces,
    input.hostNodes,
    input.selectedHostId,
    input.selectedSessionId,
    input.selectedWorkspaceKey,
    input.sessionsByHost,
  ]);
}
