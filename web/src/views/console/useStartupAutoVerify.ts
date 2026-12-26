import { useEffect, useRef } from 'react';
import type { Host, Workspace } from '../../lib/api';
import {
  canAutoVerifyWorkspace,
  triggerBackgroundWorkspaceVerifies,
} from '../../lib/workspaceState';

/**
 * Triggers a silent Host status refresh once session discovery completes, and
 * auto-verifies pre-existing unverified workspaces once per host-status state.
 */
export function useStartupAutoVerify({
  hosts,
  workspaces,
  sessionsLoading,
  refreshHosts,
}: {
  hosts: readonly Host[];
  workspaces: readonly Workspace[];
  sessionsLoading: boolean;
  refreshHosts: () => Promise<void>;
}): void {
  const prevLoadingRef = useRef(sessionsLoading);
  const attemptedRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const wasLoading = prevLoadingRef.current;
    prevLoadingRef.current = sessionsLoading;
    if (wasLoading && !sessionsLoading) {
      void refreshHosts();
    }
  }, [sessionsLoading, refreshHosts]);

  useEffect(() => {
    if (hosts.length === 0 || workspaces.length === 0) return;
    const hostById = new Map(hosts.map((host) => [host.id, host] as const));
    const pending: Workspace[] = [];
    for (const ws of workspaces) {
      const host = hostById.get(ws.hostId);
      if (!canAutoVerifyWorkspace(host, ws)) continue;
      const attemptKey = `${ws.id}:${host?.status ?? 'unknown'}:${host?.hostReachable ? 1 : 0}`;
      if (attemptedRef.current.has(attemptKey)) continue;
      attemptedRef.current.add(attemptKey);
      pending.push(ws);
    }
    if (pending.length === 0) return;
    void triggerBackgroundWorkspaceVerifies(pending, hosts);
  }, [hosts, workspaces]);
}
