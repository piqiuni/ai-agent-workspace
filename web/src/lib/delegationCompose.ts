import type { CreateDelegationInput, Host, Workspace } from './api';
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
  targetProviderId: ProviderId;
  taskPrompt: string;
  permission: DelegationPermission;
  acceptanceProfiles: string[];
}

export interface DelegationDefaults {
  targetHostId: string;
  targetWorkspaceId: string;
  targetProviderId: ProviderId;
}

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
  const advertised = host?.providers?.find((providerId) =>
    PROVIDER_IDS.includes(providerId),
  );
  const targetProviderId =
    sessionProviderId && PROVIDER_IDS.includes(sessionProviderId)
      ? sessionProviderId
      : advertised ?? PROVIDER_IDS[0];
  const targetWorkspaceId =
    host ? verifiedWorkspacesOnHost(workspaces, host.id)[0]?.id ?? '' : '';
  return {
    targetHostId: host?.id ?? '',
    targetWorkspaceId,
    targetProviderId,
  };
}

/** Returns the first human-readable blocker, or an empty string when valid. */
export function delegationDraftError(draft: DelegationDraft): string {
  if (!draft.sourceAgentId) return 'Choose a source Agent.';
  if (!draft.targetHostId) return 'Choose a target Host.';
  if (!draft.targetWorkspaceId) return 'Choose a verified target Workspace.';
  if (!PROVIDER_IDS.includes(draft.targetProviderId)) return 'Choose a valid Provider.';
  if (!DELEGATION_PERMISSIONS.includes(draft.permission)) {
    return 'Choose a valid permission.';
  }
  const taskPrompt = draft.taskPrompt.trim();
  if (!taskPrompt) return 'Describe the task.';
  if (taskPrompt.length > MAX_DELEGATION_TASK_PROMPT_LENGTH) {
    return `Keep the task under ${MAX_DELEGATION_TASK_PROMPT_LENGTH} characters.`;
  }
  if (
    draft.acceptanceProfiles.some(
      (id) => !DELEGATION_ACCEPTANCE_PROFILE_REGISTRY.some((profile) => profile.id === id),
    )
  ) {
    return 'Choose only registered acceptance profiles.';
  }
  if (new Set(draft.acceptanceProfiles).size !== draft.acceptanceProfiles.length) {
    return 'Acceptance profiles must not repeat.';
  }
  return '';
}

export function buildDelegationCreateInput(draft: DelegationDraft): CreateDelegationInput {
  const error = delegationDraftError(draft);
  if (error) throw new Error(error);
  return {
    sourceAgentId: draft.sourceAgentId,
    target: {
      providerId: draft.targetProviderId,
      hostId: draft.targetHostId,
      workspaceId: draft.targetWorkspaceId,
    },
    taskPrompt: draft.taskPrompt.trim(),
    permission: draft.permission,
    acceptanceProfiles: [...draft.acceptanceProfiles],
  };
}
