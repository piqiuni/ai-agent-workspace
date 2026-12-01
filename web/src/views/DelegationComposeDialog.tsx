import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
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
  DELEGATION_DIALOG_TAB_STOP_SELECTOR,
  advertisedProvidersForHost,
  delegationDefaults,
  delegationDraftError,
  initialSourceAgentId,
  nextTabStopIndex,
  unverifiedWorkspaceCount,
  verifiedWorkspacesOnHost,
  type DelegationDraft,
} from '../lib/delegationCompose';
import {
  DELEGATION_ACCEPTANCE_PROFILE_REGISTRY,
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
  sessionAgentId,
  onClose,
  onCreated,
}: {
  hosts: Host[];
  workspaces: Workspace[];
  sessionHostId: string | null;
  sessionProviderId: ProviderId | null;
  /** Only pass a resolved Agent; an ambiguous session must fall back to manual selection. */
  sessionAgentId?: string | null;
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
  const dialogRef = useRef<HTMLElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const previous = document.activeElement;
    restoreFocusRef.current =
      previous instanceof HTMLElement && !dialog.contains(previous) ? previous : null;
    const firstControl = dialog.querySelector<HTMLElement>(
      '#delegation-source-agent:enabled, #delegation-target-host:enabled, #delegation-task',
    );
    (firstControl ?? dialog.querySelector<HTMLElement>('#delegation-compose-title'))?.focus();
  }, []);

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
                sourceAgentId: initialSourceAgentId(result.agents, sessionAgentId ?? null),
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
  const selectedHost = hosts.find((host) => host.id === draft.targetHostId) ?? null;
  const targetProviders = advertisedProvidersForHost(selectedHost);
  const blocker = delegationDraftError(draft, hosts);
  const sessionAgent = sessionAgentId
    ? agents.find((agent) => agent.id === sessionAgentId) ?? null
    : null;

  const changeHost = (hostId: string) => {
    const host = hosts.find((entry) => entry.id === hostId) ?? null;
    const advertised = advertisedProvidersForHost(host);
    setDraft((current) => ({
      ...current,
      targetHostId: hostId,
      targetWorkspaceId: verifiedWorkspacesOnHost(workspaces, hostId)[0]?.id ?? '',
      targetProviderId: advertised[0] ?? '',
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
    if (blocker) {
      setError(blocker);
      return;
    }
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

  const closeDialog = () => {
    onClose();
    const target = restoreFocusRef.current;
    if (target?.isConnected) target.focus();
  };

  const onDialogKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeDialog();
      return;
    }
    if (event.key !== 'Tab') return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    // Keep focus inside the modal instead of letting Tab reach the page rail.
    const stops = Array.from(
      dialog.querySelectorAll<HTMLElement>(DELEGATION_DIALOG_TAB_STOP_SELECTOR),
    );
    const activeIndex = stops.findIndex((stop) => stop === document.activeElement);
    const next = nextTabStopIndex(activeIndex, stops.length, event.shiftKey);
    event.preventDefault();
    const target = next >= 0 ? stops[next] : null;
    target?.focus();
  };

  return (
    <div className="dialog-layer" role="presentation" onKeyDown={onDialogKeyDown}>
      <section
        className="dialog delegation-compose-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="delegation-compose-title"
        ref={dialogRef}
      >
        <header className="dialog-head">
          <FileDiff size={14} aria-hidden="true" />
          <h2 id="delegation-compose-title" tabIndex={-1}>Delegate task</h2>
          <div className="dialog-head-meta">
            <span className="chip">Plan only</span>
            <span>No execution</span>
          </div>
          <IconButton icon={X} label="Close delegate task" onClick={closeDialog} />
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
              {agents.length > 0 && !draft.sourceAgentId ? (
                <option value="">Select an Agent</option>
              ) : null}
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
          {sessionAgent ? (
            <div className="field-hint">
              Source Agent from the current session · {sessionAgent.name}
            </div>
          ) : (
            <div className="field-hint">
              Source Agent is manual attribution metadata; it is not inferred from the
              current session.
            </div>
          )}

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
              disabled={targetProviders.length === 0}
              onChange={(event) =>
                setDraft((current) => ({
                  ...current,
                  targetProviderId: event.target.value as ProviderId,
                }))
              }
            >
              {targetProviders.length === 0 ? (
                <option value="">No advertised Provider</option>
              ) : null}
              {targetProviders.map((providerId) => (
                <option value={providerId} key={providerId}>
                  {PROVIDER_LABELS[providerId]}
                </option>
              ))}
            </select>
          </div>
          {targetProviders.length === 0 ? (
            <FieldError>This Host does not advertise a Provider.</FieldError>
          ) : null}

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
          <button
            type="button"
            className="button button--small"
            disabled={busy}
            onClick={closeDialog}
          >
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
