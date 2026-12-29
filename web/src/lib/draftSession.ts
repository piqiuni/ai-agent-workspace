import {
  api,
  type AgyMode,
  type Host,
  type LogicalProject,
  type MediaRef,
  type NewSessionPermission,
  type NewSessionResult,
  type ProviderId,
  type SessionSummary,
  type Workspace,
} from './api';
import {
  normalizeWorkspacePath,
  resolveWorkspaceKeyForSession,
} from './workspaceTabs';

export const DRAFT_TAB_PREFIX = 'draft:';

export interface DraftSessionSeed {
  hostId?: string | null;
  projectId?: string | null;
  workspaceId?: string | null;
  cwd?: string | null;
  provider?: ProviderId;
  initialText?: string;
  lockWorkspace?: boolean;
  sourceLabel?: string | null;
}

export interface DraftSessionState {
  id: string;
  hostId: string;
  workspaceId: string | null;
  cwd: string | null;
  workspaceKey: string;
  provider: ProviderId;
  model: string;
  effort: string;
  agyMode?: AgyMode | '';
  permission: NewSessionPermission;
  initialText: string;
  lockWorkspace: boolean;
  sourceLabel: string | null;
}

export interface PendingCreatedDraftSession {
  hostId: string;
  provider: ProviderId;
  workspaceId: string | null;
  cwd: string | null;
  result: NewSessionResult;
}

export function canReusePendingCreatedSession(
  pending: PendingCreatedDraftSession | null,
  target: {
    hostId: string;
    provider: ProviderId;
    workspaceId: string | null;
    cwd: string | null;
  },
): boolean {
  if (!pending) return false;
  return (
    pending.hostId === target.hostId &&
    pending.provider === target.provider &&
    pending.workspaceId === target.workspaceId &&
    pending.cwd === target.cwd
  );
}

/**
 * Creates a session (or reuses an already-created pending session from a prior
 * failed send attempt so retries never create orphan empty sessions), then sends
 * the initial prompt with provider-appropriate parameters.
 */
export async function submitDraftSession(options: {
  host: Host;
  draft: DraftSessionState;
  prompt: string;
  images?: MediaRef[];
  context?: {
    citationSnapshotIds?: string[];
    workspaceMentions?: Array<{ path: string; kind: 'file' | 'dir' }>;
  };
  matchedWorkspace: Workspace | null;
  pendingCreated: PendingCreatedDraftSession | null;
  onPendingCreated: (next: PendingCreatedDraftSession | null) => void;
  isActive?: () => boolean;
}): Promise<SessionSummary> {
  const { host, draft, prompt, images, context, matchedWorkspace, pendingCreated, onPendingCreated } = options;
  const targetCwd = draft.cwd ?? matchedWorkspace?.cwd ?? null;
  const shouldPassWorkspaceId = Boolean(
    matchedWorkspace &&
      matchedWorkspace.verification?.state === 'verified',
  );
  const effectiveWorkspaceId = shouldPassWorkspaceId ? matchedWorkspace!.id : null;

  let created: NewSessionResult;
  if (
    pendingCreated &&
    canReusePendingCreatedSession(pendingCreated, {
      hostId: host.id,
      provider: draft.provider,
      workspaceId: effectiveWorkspaceId,
      cwd: targetCwd,
    })
  ) {
    created = pendingCreated.result;
  } else {
    created = await api.createSession(host.id, {
      provider: draft.provider,
      workspaceId: effectiveWorkspaceId ?? undefined,
      cwd: targetCwd ?? undefined,
      // AGY accepts model/effort on the turn invocation, not during conversation
      // creation. Passing them here used to be rejected before the first send.
      model: draft.provider === 'agy' ? undefined : draft.model || undefined,
      effort: draft.provider === 'agy' ? undefined : draft.effort || undefined,
      mode: draft.provider === 'agy' && draft.agyMode ? draft.agyMode : undefined,
      permission: draft.provider === 'codex' || draft.provider === 'claude-code'
        ? draft.permission
        : 'default',
    });
    onPendingCreated({
      hostId: host.id,
      provider: draft.provider,
      workspaceId: effectiveWorkspaceId,
      cwd: targetCwd,
      result: created,
    });
  }

  if (options.isActive && !options.isActive()) throw new DOMException('Draft closed', 'AbortError');
  if (created.provider === 'agy') {
    await api.agySend(host.id, created.sessionId, prompt, {
      model: draft.model || undefined,
      effort: draft.effort || undefined,
      mode: draft.agyMode || undefined,
      cwd: targetCwd ?? undefined,
      ...(images && images.length > 0 ? { images } : {}),
      ...(context ? { context } : {}),
    });
  } else {
    await api.sendMessage(host.id, created.sessionId, {
      text: prompt,
      images: images && images.length > 0 ? images : undefined,
      mode: 'auto',
      model: draft.model || undefined,
      effort: draft.effort || undefined,
      permission: draft.permission,
      ...(context ? { context } : {}),
    });
  }

  onPendingCreated(null);
  return {
    ...created.session,
    id: created.sessionId,
    cwd: created.session.cwd ?? targetCwd,
    workspaceId: created.session.workspaceId ?? matchedWorkspace?.id ?? null,
    provider: created.provider,
  };
}

export function isDraftTabId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.startsWith(DRAFT_TAB_PREFIX);
}

export function draftTabIdOf(draft: Pick<DraftSessionState, 'id'>): string {
  return `${DRAFT_TAB_PREFIX}${draft.id}`;
}

export function findMatchingWorkspaceForCwd(
  hostId: string,
  cwd: string | null | undefined,
  workspaces: readonly Workspace[],
  explicitWorkspaceId?: string | null,
): Workspace | null {
  if (explicitWorkspaceId) {
    const byId = workspaces.find(
      (ws) => ws.hostId === hostId && ws.id === explicitWorkspaceId,
    );
    if (byId) return byId;
  }
  const normalized = normalizeWorkspacePath(cwd);
  if (!normalized) return null;
  return (
    workspaces
      .filter((ws) => ws.hostId === hostId)
      .map((ws) => ({ ws, root: normalizeWorkspacePath(ws.cwd) }))
      .filter(
        ({ root }) =>
          Boolean(root) &&
          (normalized === root ||
            (root === '/' ? normalized.startsWith('/') : normalized.startsWith(`${root}/`))),
      )
      .sort((left, right) => right.root.length - left.root.length)[0]?.ws ?? null
  );
}

function defaultHostId(
  hosts: readonly Host[],
  preferredHostId: string | null | undefined,
): string {
  const enabled = hosts.filter((host) => host.enabled !== false);
  if (preferredHostId && enabled.some((host) => host.id === preferredHostId)) {
    return preferredHostId;
  }
  const online = enabled.find(
    (host) => host.status !== 'offline' && host.status !== 'auth-required',
  );
  return online?.id ?? enabled[0]?.id ?? hosts[0]?.id ?? '';
}

function defaultProviderForHost(
  host: Host | null,
  requested?: ProviderId,
): ProviderId {
  if (requested === 'codex' || requested === 'agy' || requested === 'claude-code') {
    return requested;
  }
  if (host?.kind === 'agent' && Array.isArray(host.providers)) {
    if (host.providers.includes('codex')) return 'codex';
    if (host.providers.includes('agy')) return 'agy';
  }
  return 'codex';
}

export function resolveDraftSession(options: {
  hosts: readonly Host[];
  logicalProjects: readonly LogicalProject[];
  workspaces: readonly Workspace[];
  activeWorkspace?: {
    hostId: string;
    workspaceId: string | null;
    cwd: string | null;
  } | null;
  selectedHostId?: string | null;
  selectedSession?: SessionSummary | null;
  seed?: DraftSessionSeed | null;
  id?: string;
}): DraftSessionState {
  const {
    hosts,
    logicalProjects,
    workspaces,
    activeWorkspace = null,
    selectedHostId = null,
    selectedSession = null,
    seed = null,
  } = options;

  let projectWorkspace: Workspace | null = null;
  if (seed?.projectId) {
    const project = logicalProjects.find((entry) => entry.id === seed.projectId) ?? null;
    if (project) {
      const enabledIds = new Set(
        hosts.filter((h) => h.enabled !== false).map((h) => h.id),
      );
      projectWorkspace =
        project.workspaces.find(
          (ws) =>
            (!seed.hostId || ws.hostId === seed.hostId) && enabledIds.has(ws.hostId),
        ) ??
        project.workspaces.find((ws) => enabledIds.has(ws.hostId)) ??
        project.workspaces[0] ??
        null;
    }
  }

  const preferredHostId =
    seed?.hostId ??
    projectWorkspace?.hostId ??
    activeWorkspace?.hostId ??
    selectedHostId ??
    selectedSession?.hostId ??
    null;
  const hostId = defaultHostId(hosts, preferredHostId);
  const host = hosts.find((entry) => entry.id === hostId) ?? null;

  const hasExplicitTarget = Boolean(seed?.workspaceId || seed?.cwd);
  const rawWorkspaceId = hasExplicitTarget
    ? (seed?.workspaceId ?? null)
    : (projectWorkspace?.id ??
      (activeWorkspace?.hostId === hostId ? activeWorkspace.workspaceId : null) ??
      (selectedSession?.hostId === hostId ? (selectedSession.workspaceId ?? null) : null));
  const rawCwd = hasExplicitTarget
    ? (seed?.cwd ?? null)
    : (projectWorkspace?.cwd ??
      (activeWorkspace?.hostId === hostId ? activeWorkspace.cwd : null) ??
      (selectedSession?.hostId === hostId ? (selectedSession.cwd ?? null) : null));

  const matchedWorkspace = findMatchingWorkspaceForCwd(
    hostId,
    rawCwd,
    workspaces,
    rawWorkspaceId,
  );
  const fallbackHostWorkspace =
    !hasExplicitTarget && !rawCwd && !matchedWorkspace
      ? (workspaces.find((ws) => ws.hostId === hostId) ?? null)
      : null;

  const workspaceId = matchedWorkspace?.id ?? fallbackHostWorkspace?.id ?? null;
  const cwd = rawCwd ?? matchedWorkspace?.cwd ?? fallbackHostWorkspace?.cwd ?? null;
  const workspaceKey = resolveWorkspaceKeyForSession(
    hostId,
    cwd,
    workspaces,
    workspaceId,
  );

  return {
    id: options.id ?? `new-${Date.now().toString(36)}`,
    hostId,
    workspaceId,
    cwd,
    workspaceKey,
    provider: defaultProviderForHost(host, seed?.provider),
    model: '',
    effort: '',
    agyMode: '',
    permission: 'default',
    initialText: seed?.initialText ?? '',
    lockWorkspace: Boolean(seed?.lockWorkspace),
    sourceLabel: seed?.sourceLabel ?? null,
  };
}

/** Focus the draft composer input and move the cursor to the end when prefilled text is loaded. */
export function scheduleDraftInputFocus(
  ref: { current: HTMLTextAreaElement | null },
  initialText: string,
): (() => void) | undefined {
  ref.current?.focus();
  if (!initialText || typeof window === 'undefined') return undefined;
  const frame = window.requestAnimationFrame(() => {
    const input = ref.current;
    if (!input) return;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  });
  return () => window.cancelAnimationFrame(frame);
}
