import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import '../i18n/dialogCatalogs';
import { FileDiff, X } from 'lucide-react';
import {
  api,
  ApiError,
  type AgentInfo,
  type Host,
  type PluginWorkflowPreset,
  type Workspace,
} from '../lib/api';
import { formatWorkflowPresetPrompt } from '../lib/pluginContributions';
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
import { DelegationCapabilityIssuer } from '../components/DelegationCapabilityIssuer';
import { tNow, useT } from '../i18n/store';
import type { MessageKey } from '../i18n/types';
import {
  isWorkspaceScopeError,
  localizedWorkspaceError,
} from '../lib/workspaceVerification';
import {
  mergeWorkspaceState,
  subscribeWorkspaceState,
  verifyWorkspaceAndRefresh,
} from '../lib/workspaceState';

const PROVIDER_LABELS: Record<ProviderId, string> = {
  codex: 'Codex',
  agy: 'AGY',
  'claude-code': 'Claude Code',
};

const PERMISSION_LABELS: Array<{ id: DelegationPermission; label: MessageKey }> = [
  { id: 'readonly', label: 'dialog.delegation.permissionReadonly' },
  { id: 'workspace', label: 'dialog.delegation.permissionWorkspace' },
  { id: 'full', label: 'dialog.delegation.permissionFull' },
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
  sessionId,
  userId,
  initialPreset = null,
  onClose,
  onCreated,
}: {
  hosts: Host[];
  workspaces: Workspace[];
  sessionHostId: string | null;
  sessionProviderId: ProviderId | null;
  /** Only pass a resolved Agent; an ambiguous session must fall back to manual selection. */
  sessionAgentId?: string | null;
  sessionId?: string | null;
  userId?: string | null;
  initialPreset?: PluginWorkflowPreset | null;
  onClose: () => void;
  onCreated: (delegationId: string) => void;
}) {
  const { t } = useT();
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
    taskPrompt: initialPreset ? formatWorkflowPresetPrompt(initialPreset) : '',
    permission: 'readonly',
    acceptanceProfiles: [],
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [liveWorkspaces, setLiveWorkspaces] = useState<Workspace[]>(workspaces);
  const [verifyingWorkspaceId, setVerifyingWorkspaceId] = useState<string | null>(null);
  const [workspaceVerifyError, setWorkspaceVerifyError] = useState('');
  const dialogRef = useRef<HTMLElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => setLiveWorkspaces(workspaces), [workspaces]);
  useEffect(
    () =>
      subscribeWorkspaceState((detail) =>
        setLiveWorkspaces((current) => mergeWorkspaceState(current, detail)),
      ),
    [],
  );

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
        if (active) setAgentsError(messageOf(cause, t('dialog.delegation.error.agents')));
      })
      .finally(() => {
        if (active) setAgentsLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const targetWorkspaces = verifiedWorkspacesOnHost(liveWorkspaces, draft.targetHostId);
  const unverifiedCount = unverifiedWorkspaceCount(liveWorkspaces, draft.targetHostId);
  const unverifiedWorkspaces = liveWorkspaces.filter(
    (workspace) =>
      workspace.hostId === draft.targetHostId &&
      workspace.verification?.state !== 'verified',
  );
  const selectedHost = hosts.find((host) => host.id === draft.targetHostId) ?? null;
  const targetProviders = advertisedProvidersForHost(selectedHost);
  const blocker = delegationDraftError(draft, hosts, t);
  const sessionAgent = sessionAgentId
    ? agents.find((agent) => agent.id === sessionAgentId) ?? null
    : null;

  const changeHost = (hostId: string) => {
    const host = hosts.find((entry) => entry.id === hostId) ?? null;
    const advertised = advertisedProvidersForHost(host);
    setDraft((current) => ({
      ...current,
      targetHostId: hostId,
      targetWorkspaceId: verifiedWorkspacesOnHost(liveWorkspaces, hostId)[0]?.id ?? '',
      targetProviderId: advertised[0] ?? '',
    }));
  };

  const verifyTargetWorkspace = async (workspaceId: string) => {
    if (verifyingWorkspaceId) return;
    setVerifyingWorkspaceId(workspaceId);
    setWorkspaceVerifyError('');
    try {
      await verifyWorkspaceAndRefresh(workspaceId);
      setDraft((current) =>
        current.targetWorkspaceId
          ? current
          : { ...current, targetWorkspaceId: workspaceId },
      );
    } catch (cause) {
      setWorkspaceVerifyError(
        localizedWorkspaceError(cause, t, 'dialog.newSession.error.verify'),
      );
    } finally {
      setVerifyingWorkspaceId(null);
    }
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
      const result = await api.createDelegation(
        buildDelegationCreateInput(draft, t, {
          hostId: sessionHostId,
          sessionId,
        }),
      );
      onCreated(result.delegation.id);
    } catch (cause) {
      setError(messageOf(cause, t('dialog.delegation.error.create')));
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
          <h2 id="delegation-compose-title" tabIndex={-1}>
            {t('dialog.delegation.title')}
          </h2>
          <div className="dialog-head-meta">
            <span className="chip">{t('dialog.delegation.planOnly')}</span>
            <span>{t('dialog.delegation.noExecution')}</span>
          </div>
          <IconButton
            icon={X}
            label={t('dialog.delegation.close')}
            onClick={closeDialog}
          />
        </header>

        <div className="dialog-body">
          {initialPreset ? (
            <div className="field-hint" data-testid="delegation-preset-notice">
              {t('shell.orchestrate.presets.prefilledNotice', {
                title: initialPreset.title,
                role: initialPreset.role,
              })}
            </div>
          ) : null}
          <div className="form-row">
            <label className="field-label" htmlFor="delegation-source-agent">
              {t('dialog.delegation.sourceAgent')}
            </label>
            <select
              id="delegation-source-agent"
              value={draft.sourceAgentId}
              disabled={agentsLoading || agents.length === 0}
              onChange={(event) =>
                setDraft((current) => ({ ...current, sourceAgentId: event.target.value }))
              }
            >
              {agents.length === 0 ? (
                <option value="">{t('dialog.delegation.noAgents')}</option>
              ) : null}
              {agents.length > 0 && !draft.sourceAgentId ? (
                <option value="">{t('dialog.delegation.selectAgent')}</option>
              ) : null}
              {agents.map((agent) => (
                <option value={agent.id} key={agent.id}>
                  {agent.name} ·{' '}
                  {agent.online ? t('common.state.online') : t('common.state.offline')}
                </option>
              ))}
            </select>
          </div>
          {agentsLoading ? (
            <div className="field-hint">
              <Spinner size={12} /> {t('dialog.delegation.loadingAgents')}
            </div>
          ) : null}
          {agentsError ? <FieldError>{agentsError}</FieldError> : null}
          {!agentsLoading && agents.length === 0 ? (
            <FieldError>{t('dialog.delegation.noAgentRegistered')}</FieldError>
          ) : null}
          {sessionHostId || sessionProviderId ? (
            <div className="field-hint">
              {t('dialog.delegation.currentSession', {
                host:
                  hosts.find((host) => host.id === sessionHostId)?.name ??
                  t('dialog.delegation.noHost'),
                provider: sessionProviderId
                  ? PROVIDER_LABELS[sessionProviderId]
                  : t('dialog.delegation.noProviderShort'),
              })}
            </div>
          ) : null}
          {sessionAgent ? (
            <div className="field-hint">
              {t('dialog.delegation.sourceFromSession', { name: sessionAgent.name })}
            </div>
          ) : (
            <div className="field-hint">
              {t('dialog.delegation.sourceManual')}
            </div>
          )}

          {userId && sessionHostId && sessionId && draft.sourceAgentId ? (
            <DelegationCapabilityIssuer
              binding={{
                userId,
                sourceAgentId: draft.sourceAgentId,
                sourceHostId: sessionHostId,
                sourceSessionId: sessionId,
              }}
            />
          ) : null}

          <div className="form-row">
            <label className="field-label" htmlFor="delegation-target-host">
              {t('dialog.delegation.targetHost')}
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
                <option value="">{t('dialog.delegation.noHosts')}</option>
              ) : null}
            </select>
          </div>

          <div className="form-row">
            <label className="field-label" htmlFor="delegation-target-workspace">
              {t('dialog.delegation.targetWorkspace')}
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
                <option value="">{t('dialog.delegation.noWorkspace')}</option>
              ) : null}
              {targetWorkspaces.map((workspace) => (
                <option
                  value={workspace.id}
                  key={workspace.id}
                  data-workspace-verification-state="verified"
                >
                  {workspace.cwd}
                  {workspace.branch ? ` · ${workspace.branch}` : ''}
                </option>
              ))}
            </select>
          </div>
          {targetWorkspaces.length === 0 ? (
            <FieldError>
              {t('dialog.delegation.verifyWorkspaceRoot')}
            </FieldError>
          ) : null}
          {unverifiedCount > 0 ? (
            <div className="field-hint">
              {t('dialog.delegation.unverifiedCount', { count: unverifiedCount })}
            </div>
          ) : null}
          {unverifiedWorkspaces.length > 0 ? (
            <div className="field-hint" data-delegation-unverified-workspaces>
              {unverifiedWorkspaces.map((workspace) => (
                <span key={workspace.id}>
                  {workspace.cwd}
                  <button
                    type="button"
                    className="button button--small"
                    data-workspace-verify={workspace.id}
                    disabled={verifyingWorkspaceId !== null}
                    onClick={() => void verifyTargetWorkspace(workspace.id)}
                  >
                    {verifyingWorkspaceId === workspace.id ? (
                      <Spinner size={12} />
                    ) : null}
                    {verifyingWorkspaceId === workspace.id
                      ? t('settings.projects.verifying')
                      : t('dialog.newSession.verifyWorkspace')}
                  </button>
                </span>
              ))}
            </div>
          ) : null}
          {workspaceVerifyError ? <FieldError>{workspaceVerifyError}</FieldError> : null}

          <div className="form-row">
            <label className="field-label" htmlFor="delegation-target-provider">
              {t('dialog.delegation.targetProvider')}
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
                <option value="">{t('dialog.delegation.noProvider')}</option>
              ) : null}
              {targetProviders.map((providerId) => (
                <option value={providerId} key={providerId}>
                  {PROVIDER_LABELS[providerId]}
                </option>
              ))}
            </select>
          </div>
          {targetProviders.length === 0 ? (
            <FieldError>{t('dialog.delegation.hostNoProvider')}</FieldError>
          ) : null}

          <div className="form-row">
            <label className="field-label" htmlFor="delegation-task">
              {t('dialog.delegation.task')}
            </label>
            <textarea
              id="delegation-task"
              className="delegation-compose-task"
              value={draft.taskPrompt}
              placeholder={t('dialog.delegation.taskPlaceholder')}
              onChange={(event) =>
                setDraft((current) => ({ ...current, taskPrompt: event.target.value }))
              }
            />
          </div>

          <div className="form-row">
            <label className="field-label" htmlFor="delegation-permission">
              {t('dialog.delegation.permission')}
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
                <option value={option.id} key={option.id}>
                  {t(option.label)}
                </option>
              ))}
            </select>
          </div>
          {draft.permission === 'full' ? (
            <FieldError>{t('dialog.delegation.fullAccessWarning')}</FieldError>
          ) : null}

          <div className="form-row delegation-compose-profiles">
            <span className="field-label">{t('dialog.delegation.acceptanceProfiles')}</span>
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
            {t('common.action.cancel')}
          </button>
          <button
            type="button"
            className="button button--small button--accent"
            disabled={busy || Boolean(blocker)}
            title={blocker || t('dialog.delegation.createPlan')}
            onClick={() => void create()}
          >
            {busy ? <Spinner /> : null}
            {t('dialog.delegation.createPlanAction')}
          </button>
        </footer>
      </section>
    </div>
  );
}

function messageOf(cause: unknown, fallback: string): string {
  if (isWorkspaceScopeError(cause)) return localizedWorkspaceError(cause, tNow);
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}
