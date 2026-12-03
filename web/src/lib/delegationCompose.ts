import type { AgentInfo, CreateDelegationInput, Host, Workspace } from './api';
import '../i18n/dialogCatalogs';
import type { Translator } from '../i18n/store';
import {
  DELEGATION_ACCEPTANCE_PROFILE_REGISTRY,
  DELEGATION_PERMISSIONS,
  MAX_DELEGATION_TASK_PROMPT_LENGTH,
  PROVIDER_IDS,
  type DelegationPermission,
  type ProviderId,
} from '../../../server/src/contracts.js';

export interface DelegationDraft {
  sourceAgentId: string;
  targetHostId: string;
  targetWorkspaceId: string;
  targetProviderId: ProviderId | '';
  taskPrompt: string;
  permission: DelegationPermission;
  acceptanceProfiles: string[];
}

export interface DelegationDefaults {
  targetHostId: string;
  targetWorkspaceId: string;
  targetProviderId: ProviderId | '';
}

/**
 * Mirrors the Gateway's Provider listing rules: an explicit `providers` array
 * is an advertisement the Host can serve, while an omitted array falls back to
 * the adapters each Host kind supports. AGY is Agent-only; Claude Code needs a
 * local or SSH executable path.
 */
export function hostSupportsProvider(host: Host | null, providerId: ProviderId): boolean {
  if (!host || host.enabled === false) return false;
  if (Array.isArray(host.providers) && !host.providers.includes(providerId)) return false;
  if (providerId === 'agy') return host.kind === 'agent';
  if (providerId === 'claude-code') return host.kind === 'local' || host.kind === 'ssh';
  return true;
}

export function advertisedProvidersForHost(host: Host | null): ProviderId[] {
  return PROVIDER_IDS.filter((providerId) => hostSupportsProvider(host, providerId));
}

/**
 * A session can only name its source Agent when the caller resolved it. There
 * is no safe fallback: an unrelated Agent must never become the default
 * attribution for a delegation.
 */
export function initialSourceAgentId(
  agents: AgentInfo[],
  sessionAgentId: string | null,
): string {
  if (!sessionAgentId) return '';
  return agents.some((agent) => agent.id === sessionAgentId) ? sessionAgentId : '';
}

/**
 * Wraps a Tab/Shift+Tab stop inside the dialog instead of letting focus leave
 * the modal. `-1` means there is nothing focusable.
 */
export function nextTabStopIndex(activeIndex: number, count: number, backwards: boolean): number {
  if (count <= 0) return -1;
  if (activeIndex < 0) return backwards ? count - 1 : 0;
  return backwards ? (activeIndex - 1 + count) % count : (activeIndex + 1) % count;
}

export const DELEGATION_DIALOG_TAB_STOP_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Plan creation only accepts a Workspace whose root has a current verified
 * mapping. Unverified choices stay visible as context, never as submit targets.
 */
export function verifiedWorkspacesOnHost(
  workspaces: Workspace[],
  hostId: string,
): Workspace[] {
  return workspaces.filter(
    (workspace) => workspace.hostId === hostId && workspace.verification?.state === 'verified',
  );
}

export function unverifiedWorkspaceCount(workspaces: Workspace[], hostId: string): number {
  return workspaces.filter(
    (workspace) => workspace.hostId === hostId && workspace.verification?.state !== 'verified',
  ).length;
}

export function delegationDefaults({
  hosts,
  workspaces,
  sessionHostId,
  sessionProviderId,
}: {
  hosts: Host[];
  workspaces: Workspace[];
  sessionHostId: string | null;
  sessionProviderId: ProviderId | null;
}): DelegationDefaults {
  const enabledHosts = hosts.filter((host) => host.enabled !== false);
  const host =
    enabledHosts.find((entry) => entry.id === sessionHostId) ??
    enabledHosts[0] ??
    null;
  const advertised = advertisedProvidersForHost(host);
  const targetProviderId =
    sessionProviderId && advertised.includes(sessionProviderId)
      ? sessionProviderId
      : advertised[0] ?? '';
  const targetWorkspaceId =
    host ? verifiedWorkspacesOnHost(workspaces, host.id)[0]?.id ?? '' : '';
  return {
    targetHostId: host?.id ?? '',
    targetWorkspaceId,
    targetProviderId,
  };
}

/**
 * Returns the first human-readable blocker, or an empty string when valid.
 * Passing `hosts` also enforces the target Host's own Provider advertisement.
 */
export function delegationDraftError(
  draft: DelegationDraft,
  hosts?: Host[],
  t?: Translator['t'],
): string {
  if (!draft.sourceAgentId) {
    return t ? t('dialog.delegation.blocker.sourceAgent') : 'Choose a source Agent.';
  }
  if (!draft.targetHostId) {
    return t ? t('dialog.delegation.blocker.targetHost') : 'Choose a target Host.';
  }
  if (!draft.targetWorkspaceId) {
    return t
      ? t('dialog.delegation.blocker.verifiedWorkspace')
      : 'Choose a verified target Workspace.';
  }
  if (!draft.targetProviderId) {
    return t
      ? t('dialog.delegation.blocker.advertisedProvider')
      : 'Choose a Provider the target Host advertises.';
  }
  if (!PROVIDER_IDS.includes(draft.targetProviderId)) {
    return t ? t('dialog.delegation.blocker.validProvider') : 'Choose a valid Provider.';
  }
  if (hosts) {
    const host = hosts.find((entry) => entry.id === draft.targetHostId) ?? null;
    if (!hostSupportsProvider(host, draft.targetProviderId)) {
      return t
        ? t('dialog.delegation.blocker.hostProvider')
        : 'The target Host does not advertise this Provider.';
    }
  }
  if (!DELEGATION_PERMISSIONS.includes(draft.permission)) {
    return t ? t('dialog.delegation.blocker.permission') : 'Choose a valid permission.';
  }
  const taskPrompt = draft.taskPrompt.trim();
  if (!taskPrompt) return t ? t('dialog.delegation.blocker.task') : 'Describe the task.';
  if (taskPrompt.length > MAX_DELEGATION_TASK_PROMPT_LENGTH) {
    return t
      ? t('dialog.delegation.blocker.taskTooLong', {
          max: MAX_DELEGATION_TASK_PROMPT_LENGTH,
        })
      : `Keep the task under ${MAX_DELEGATION_TASK_PROMPT_LENGTH} characters.`;
  }
  if (
    draft.acceptanceProfiles.some(
      (id) => !DELEGATION_ACCEPTANCE_PROFILE_REGISTRY.some((profile) => profile.id === id),
    )
  ) {
    return t
      ? t('dialog.delegation.blocker.acceptanceProfiles')
      : 'Choose only registered acceptance profiles.';
  }
  if (new Set(draft.acceptanceProfiles).size !== draft.acceptanceProfiles.length) {
    return t
      ? t('dialog.delegation.blocker.duplicateProfiles')
      : 'Acceptance profiles must not repeat.';
  }
  return '';
}

export function buildDelegationCreateInput(
  draft: DelegationDraft,
  t?: Translator['t'],
  source?: { hostId?: string | null; sessionId?: string | null },
): CreateDelegationInput {
  const error = delegationDraftError(draft, undefined, t);
  if (error) throw new Error(error);
  return {
    sourceAgentId: draft.sourceAgentId,
    sourceHostId: source?.hostId || undefined,
    sourceSessionId: source?.sessionId || undefined,
    target: {
      providerId: draft.targetProviderId as ProviderId,
      hostId: draft.targetHostId,
      workspaceId: draft.targetWorkspaceId,
    },
    taskPrompt: draft.taskPrompt.trim(),
    permission: draft.permission,
    acceptanceProfiles: [...draft.acceptanceProfiles],
  };
}
