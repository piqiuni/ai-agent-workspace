import { useEffect, useState } from 'react';
import { FileDiff, X } from 'lucide-react';
import {
  api,
  ApiError,
  type AgentInfo,
  type Host,
  type Workspace,
} from '../lib/api';
import {
  buildDelegationCreateInput,
  delegationDefaults,
  delegationDraftError,
  unverifiedWorkspaceCount,
  verifiedWorkspacesOnHost,
  type DelegationDraft,
} from '../lib/delegationCompose';
import {
  DELEGATION_ACCEPTANCE_PROFILE_REGISTRY,
  PROVIDER_IDS,
  type DelegationPermission,
  type ProviderId,
} from '../../../server/src/contracts.js';
import { FieldError, IconButton, Spinner } from '../components/ui';

const PROVIDER_LABELS: Record<ProviderId, string> = {
  codex: 'Codex',
  agy: 'AGY',
  'claude-code': 'Claude Code',
};

const PERMISSION_LABELS: Array<{ id: DelegationPermission; label: string }> = [
  { id: 'readonly', label: 'Read only' },
  { id: 'workspace', label: 'Workspace write' },
  { id: 'full', label: 'Full access' },
];

/**
 * Creates a review-only delegation plan. It never dispatches a Provider,
 * creates a Worktree, or runs acceptance profiles.
 */
export function DelegationComposeDialog({
  hosts,
  workspaces,
  sessionHostId,
  sessionProviderId,
  onClose,
  onCreated,
}: {
  hosts: Host[];
  workspaces: Workspace[];
  sessionHostId: string | null;
  sessionProviderId: ProviderId | null;
  onClose: () => void;
  onCreated: (delegationId: string) => void;
}) {
  const defaults = delegationDefaults({
    hosts,
    workspaces,
    sessionHostId,
    sessionProviderId,
  });
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [agentsLoading, setAgentsLoading] = useState(true);
  const [agentsError, setAgentsError] = useState('');
  const [draft, setDraft] = useState<DelegationDraft>({
    sourceAgentId: '',
    targetHostId: defaults.targetHostId,
    targetWorkspaceId: defaults.targetWorkspaceId,
    targetProviderId: defaults.targetProviderId,
    taskPrompt: '',
    permission: 'readonly',
    acceptanceProfiles: [],
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    void api
      .agents()
      .then((result) => {
        if (!active) return;
        setAgents(result.agents);
        setDraft((current) =>
          current.sourceAgentId
            ? current
            : {
                ...current,
                sourceAgentId:
                  result.agents.find((agent) => agent.online)?.id ??
                  result.agents[0]?.id ??
                  '',
              },
        );
      })
      .catch((cause: unknown) => {
        if (active) setAgentsError(messageOf(cause, 'Could not load Agents'));
      })
      .finally(() => {
        if (active) setAgentsLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const targetWorkspaces = verifiedWorkspacesOnHost(workspaces, draft.targetHostId);
  const unverifiedCount = unverifiedWorkspaceCount(workspaces, draft.targetHostId);
  const blocker = delegationDraftError(draft);

  const changeHost = (hostId: string) => {
    const host = hosts.find((entry) => entry.id === hostId) ?? null;
    const advertised = host?.providers?.find((providerId) =>
      PROVIDER_IDS.includes(providerId),
    );
    setDraft((current) => ({
      ...current,
      targetHostId: hostId,
      targetWorkspaceId: verifiedWorkspacesOnHost(workspaces, hostId)[0]?.id ?? '',
      targetProviderId: advertised ?? current.targetProviderId,
    }));
  };

  const toggleProfile = (profileId: string) => {
    setDraft((current) => {
      const selected = current.acceptanceProfiles.includes(profileId);
      return {
        ...current,
        acceptanceProfiles: selected
          ? current.acceptanceProfiles.filter((id) => id !== profileId)
          : [...current.acceptanceProfiles, profileId],
      };
    });
  };

  const create = async () => {
    setBusy(true);
    setError('');
    try {
      const result = await api.createDelegation(buildDelegationCreateInput(draft));
      onCreated(result.delegation.id);
    } catch (cause) {
      setError(messageOf(cause, 'Could not create the delegation plan'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="dialog-layer" role="presentation">
      <section
        className="dialog delegation-compose-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="delegation-compose-title"
      >
        <header className="dialog-head">
          <FileDiff size={14} aria-hidden="true" />
          <h2 id="delegation-compose-title">Delegate task</h2>
          <div className="dialog-head-meta">
            <span className="chip">Plan only</span>
            <span>No execution</span>
          </div>
          <IconButton icon={X} label="Close delegate task" onClick={onClose} />
        </header>

        <div className="dialog-body">
          <div className="form-row">
            <label className="field-label" htmlFor="delegation-source-agent">
              Source Agent
            </label>
            <select
              id="delegation-source-agent"
              value={draft.sourceAgentId}
              disabled={agentsLoading || agents.length === 0}
              onChange={(event) =>
                setDraft((current) => ({ ...current, sourceAgentId: event.target.value }))
              }
            >
              {agents.length === 0 ? <option value="">No Agents</option> : null}
              {agents.map((agent) => (
                <option value={agent.id} key={agent.id}>
                  {agent.name} · {agent.online ? 'online' : 'offline'}
                </option>
              ))}
            </select>
          </div>
          {agentsLoading ? (
            <div className="field-hint">
              <Spinner size={12} /> Loading Agents
            </div>
          ) : null}
          {agentsError ? <FieldError>{agentsError}</FieldError> : null}
          {!agentsLoading && agents.length === 0 ? (
            <FieldError>No Agent is registered for this account.</FieldError>
          ) : null}
          {sessionHostId || sessionProviderId ? (
            <div className="field-hint">
              Current session ·{' '}
              {hosts.find((host) => host.id === sessionHostId)?.name ?? 'no Host'} ·{' '}
              {sessionProviderId ? PROVIDER_LABELS[sessionProviderId] : 'no Provider'}
            </div>
          ) : null}

          <div className="form-row">
            <label className="field-label" htmlFor="delegation-target-host">
              Target Host
            </label>
            <select
              id="delegation-target-host"
              value={draft.targetHostId}
              onChange={(event) => changeHost(event.target.value)}
            >
              {hosts
                .filter((host) => host.enabled !== false)
                .map((host) => (
                  <option value={host.id} key={host.id}>
                    {host.name} · {host.status}
                  </option>
                ))}
              {hosts.every((host) => host.enabled === false) ? (
                <option value="">No enabled Hosts</option>
              ) : null}
            </select>
          </div>

          <div className="form-row">
            <label className="field-label" htmlFor="delegation-target-workspace">
              Target Workspace
            </label>
            <select
              id="delegation-target-workspace"
              value={draft.targetWorkspaceId}
              disabled={targetWorkspaces.length === 0}
              onChange={(event) =>
                setDraft((current) => ({
                  ...current,
                  targetWorkspaceId: event.target.value,
                }))
              }
            >
              {targetWorkspaces.length === 0 ? (
                <option value="">No verified Workspace</option>
              ) : null}
              {targetWorkspaces.map((workspace) => (
                <option value={workspace.id} key={workspace.id}>
                  {workspace.cwd}
                  {workspace.branch ? ` · ${workspace.branch}` : ''}
                </option>
              ))}
            </select>
          </div>
          {targetWorkspaces.length === 0 ? (
            <FieldError>
              Verify a Workspace root on this Host before creating a delegation plan.
            </FieldError>
          ) : null}
          {unverifiedCount > 0 ? (
            <div className="field-hint">
              {unverifiedCount} Workspace
              {unverifiedCount === 1 ? '' : 's'} on this Host are not verified and cannot be
              selected.
            </div>
          ) : null}

          <div className="form-row">
            <label className="field-label" htmlFor="delegation-target-provider">
              Target Provider
            </label>
            <select
              id="delegation-target-provider"
              value={draft.targetProviderId}
              onChange={(event) =>
                setDraft((current) => ({
                  ...current,
                  targetProviderId: event.target.value as ProviderId,
                }))
              }
            >
              {PROVIDER_IDS.map((providerId) => (
                <option value={providerId} key={providerId}>
                  {PROVIDER_LABELS[providerId]}
                </option>
              ))}
            </select>
          </div>

          <div className="form-row">
            <label className="field-label" htmlFor="delegation-task">
              Task
            </label>
            <textarea
              id="delegation-task"
              className="delegation-compose-task"
              value={draft.taskPrompt}
              placeholder="Describe the task for the delegated Agent"
              onChange={(event) =>
                setDraft((current) => ({ ...current, taskPrompt: event.target.value }))
              }
            />
          </div>

          <div className="form-row">
            <label className="field-label" htmlFor="delegation-permission">
              Permission
            </label>
            <select
              id="delegation-permission"
              value={draft.permission}
              onChange={(event) =>
                setDraft((current) => ({
                  ...current,
                  permission: event.target.value as DelegationPermission,
                }))
              }
            >
              {PERMISSION_LABELS.map((option) => (
                <option value={option.id} key={option.id}>{option.label}</option>
              ))}
            </select>
          </div>
          {draft.permission === 'full' ? (
            <FieldError>Full access removes the Workspace write boundary.</FieldError>
          ) : null}

          <div className="form-row delegation-compose-profiles">
            <span className="field-label">Acceptance profiles</span>
            {DELEGATION_ACCEPTANCE_PROFILE_REGISTRY.map((profile) => (
              <label className="delegation-compose-profile" key={profile.id}>
                <input
                  type="checkbox"
                  checked={draft.acceptanceProfiles.includes(profile.id)}
                  onChange={() => toggleProfile(profile.id)}
                />
                <span>{profile.id} · v{profile.version}</span>
              </label>
            ))}
          </div>

          <FieldError>{error}</FieldError>
        </div>

        <footer className="dialog-foot">
          <button type="button" className="button button--small" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="button button--small button--accent"
            disabled={busy || Boolean(blocker)}
            title={blocker || 'Create delegation plan'}
            onClick={() => void create()}
          >
            {busy ? <Spinner /> : null}
            Create plan
          </button>
        </footer>
      </section>
    </div>
  );
}

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}
