import { useEffect, useMemo, useRef, useState } from 'react';
import '../i18n/dialogCatalogs';
import { X } from 'lucide-react';
import {
  api,
  type Host,
  type LogicalProject,
  type ModelInfo,
  type NewSessionResult,
  type HostProviderCapability,
  type HostRecommendation,
  type ProviderId,
  type ProviderProbe,
  type ProfileV1,
  type Workspace,
} from '../lib/api';
import { FieldError, IconButton, Spinner } from '../components/ui';
import { HostStatusDot } from '../components/HostStatusDot';
import { normalizeWorkspacePath } from '../lib/workspaceTabs';
import {
  recommendationBanner,
  recommendationEligible,
  recommendationForHost,
  recommendationScoreLabel,
} from '../lib/hostRecommendation';
import { newSessionScope, projectLaunchGate } from '../lib/newSessionScope';
import { codexCliPathLabel, codexReadinessView } from '../lib/codexReadiness';
import {
  describeWorkspaceVerification,
  localizedWorkspaceError,
  workspaceLaunchGate,
} from '../lib/workspaceVerification';
import {
  isWorkspaceVerifying,
  mergeWorkspaceState,
  refreshWorkspaceState,
  subscribeVerifyingWorkspaces,
  subscribeWorkspaceState,
  triggerBackgroundWorkspaceVerify,
  verifyWorkspaceAndRefresh,
} from '../lib/workspaceState';
import { useDialogFocus } from '../lib/dialogFocus';
import { useClaudeResumeMode } from '../lib/claudeMode';
import { useT } from '../i18n/store';
import { NewSessionProfileControls } from './NewSessionProfileControls';
import {
  canStartOnHost,
  hostStartBlock,
  initialProvider,
  loginStatusLabel,
  newSessionErrorMessage as messageOf,
  supportsProvider,
} from './newSessionHelpers';
import { NewSessionWorkspaceReadiness } from './NewSessionWorkspaceReadiness';

type PermissionMode = 'default' | 'readonly' | 'workspace' | 'full';

const normalizePath = normalizeWorkspacePath;

export function NewSessionDialog({
  hosts,
  projects,
  initialHostId,
  initialProjectId = null,
  initialProvider: requestedProvider,
  initialCwd,
  onClose,
  onCreated,
}: {
  hosts: Host[];
  projects: LogicalProject[];
  initialHostId: string | null;
  initialProjectId?: string | null;
  initialProvider: ProviderId;
  initialCwd: string | null;
  onClose: () => void;
  onCreated: (hostId: string, result: NewSessionResult) => void;
}) {
  const { t } = useT();
  const [claudeResumeMode] = useClaudeResumeMode();
  const projectSnapshot =
    initialProjectId === null
      ? null
      : projects.find((project) => project.id === initialProjectId) ?? null;
  const initialProjectHostIds = new Set(
    (projectSnapshot?.workspaces ?? []).map((workspace) => workspace.hostId),
  );
  const initialScopedHosts = projectSnapshot
    ? hosts.filter((host) => initialProjectHostIds.has(host.id))
    : hosts;
  const [providerCapabilities, setProviderCapabilities] = useState<HostProviderCapability[]>([]);
  const [recommendations, setRecommendations] = useState<HostRecommendation[]>([]);
  const [recommendationWarning, setRecommendationWarning] = useState('');
  const [capabilityWarning, setCapabilityWarning] = useState('');
  const providerChanged = useRef(false);
  const hostChanged = useRef(Boolean(initialHostId));
  const [provider, setProvider] = useState<ProviderId>(() =>
    initialProvider(requestedProvider, initialScopedHosts, [], claudeResumeMode),
  );
  const [hostId, setHostId] = useState(initialHostId ?? '');
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [workspacesLoading, setWorkspacesLoading] = useState(true);
  const [workspaceWarning, setWorkspaceWarning] = useState('');
  const [workspaceId, setWorkspaceId] = useState('');
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelWarning, setModelWarning] = useState('');
  const [modelId, setModelId] = useState('');
  const [effort, setEffort] = useState('');
  const [permission, setPermission] = useState<PermissionMode>('readonly');
  const [profileId, setProfileId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [codexProbe, setCodexProbe] = useState<ProviderProbe | null>(null);
  const [codexProbeHostId, setCodexProbeHostId] = useState<string | null>(null);
  const [codexProbeLoading, setCodexProbeLoading] = useState(false);
  const [codexProbeError, setCodexProbeError] = useState('');
  const [codexProbeAttempt, setCodexProbeAttempt] = useState(0);
  const [codexProbeForce, setCodexProbeForce] = useState(false);
  const [workspaceVerifyBusy, setWorkspaceVerifyBusy] = useState(false);
  const [verifyingIds, setVerifyingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [workspaceVerifyError, setWorkspaceVerifyError] = useState('');
  useEffect(() => subscribeVerifyingWorkspaces(setVerifyingIds), []);
  const { dialogRef, close, onKeyDown } = useDialogFocus(onClose, '#new-session-provider');

  const scope = useMemo(
    () => newSessionScope(projects, initialProjectId, hosts, workspaces),
    [projects, initialProjectId, hosts, workspaces],
  );
  const scopedHosts = scope.hosts;
  const launchGate = projectLaunchGate(scope, workspaceId, hostId);
  const providers: { id: ProviderId; label: string; available: boolean }[] = [
    {
      id: 'codex',
      label: 'Codex',
      available: scopedHosts.some((host) =>
        supportsProvider(host, 'codex', providerCapabilities, claudeResumeMode),
      ),
    },
    {
      id: 'agy',
      label: 'Antigravity AGY',
      available: scopedHosts.some((host) =>
        supportsProvider(host, 'agy', providerCapabilities, claudeResumeMode),
      ),
    },
    {
      id: 'claude-code',
      label: 'Claude Code',
      available: scopedHosts.some((host) =>
        supportsProvider(host, 'claude-code', providerCapabilities, claudeResumeMode),
      ),
    },
  ];
  const providerHosts = useMemo(
    () =>
      scopedHosts.filter((host) =>
        supportsProvider(host, provider, providerCapabilities, claudeResumeMode),
      ),
    [claudeResumeMode, scopedHosts, provider, providerCapabilities],
  );
  const selectedHost = providerHosts.find((host) => host.id === hostId) ?? null;
  const selectedDescriptor = selectedHost
    ? providerCapabilities.find(
        (entry) => entry.hostId === selectedHost.id && entry.provider === provider,
      )
    : undefined;
  const selectedHostBlock = selectedHost
    ? hostStartBlock(selectedHost, selectedDescriptor, provider, t)
    : null;
  const hostWorkspaces = scope.workspaces.filter((workspace) => workspace.hostId === hostId);
  const selectedWorkspace = hostWorkspaces.find((workspace) => workspace.id === workspaceId) ?? null;
  const effectiveWorkspaceVerifyBusy =
    workspaceVerifyBusy ||
    Boolean(
      selectedWorkspace &&
        (verifyingIds.has(selectedWorkspace.id) ||
          isWorkspaceVerifying(selectedWorkspace.id)),
    );
  const workspaceReadiness = selectedWorkspace
    ? describeWorkspaceVerification(selectedHost ?? undefined, selectedWorkspace, {
        t,
        verifying: effectiveWorkspaceVerifyBusy,
        allWorkspaces: workspaces,
        hosts,
      })
    : null;
  const workspaceGate = workspaceLaunchGate(
    selectedHost ?? undefined,
    selectedWorkspace,
    { t, allWorkspaces: workspaces, hosts },
  );
  const codexProbeable =
    provider === 'codex' &&
    (selectedHost?.kind === 'local' || selectedHost?.kind === 'ssh');
  const requestedProbeHostId = codexProbeable ? selectedHost?.id ?? null : null;
  // A probe result is only valid for the Host it was requested for; never let
  // a previous Host's authenticated result unblock a new selection.
  const activeProbe =
    codexProbeHostId === requestedProbeHostId ? codexProbe : null;
  const codexProbePending =
    codexProbeable && codexProbeHostId !== requestedProbeHostId;
  const codexProbeInFlight = codexProbeLoading || codexProbePending;
  const readiness = codexReadinessView(codexProbeable ? activeProbe : null, {
    loading: codexProbeLoading,
    error: codexProbeError,
    probeable: codexProbeable,
    hostName: selectedHost?.name ?? 'this Host',
    codexBin: selectedHost?.codexBin ?? '',
    requestedHostId: requestedProbeHostId,
    settledHostId: codexProbeHostId,
    translate: t,
  });
  const readinessBlocked = provider === 'codex' && readiness.blocked;
  const selectedRecommendable =
    selectedHost !== null &&
    recommendationEligible(selectedHost, selectedDescriptor) &&
    !readinessBlocked;
  const selectedRecommendation = selectedRecommendable
    ? recommendationForHost(recommendations, selectedHost!.id)
    : null;
  const showWorkspaceReadiness =
    workspaceReadiness !== null &&
    (workspaceGate.blocked ||
      workspaceReadiness.state === 'verified' ||
      workspaceReadiness.state === 'verifying');

  useEffect(() => {
    if (!requestedProbeHostId) {
      setCodexProbe(null);
      setCodexProbeHostId(null);
      setCodexProbeLoading(false);
      setCodexProbeError('');
      return;
    }
    let active = true;
    setCodexProbe(null);
    setCodexProbeLoading(true);
    setCodexProbeError('');
    const force = codexProbeForce;
    void api
      .probeProvider(requestedProbeHostId, 'codex', { force })
      .then((result) => {
        if (active) {
          setCodexProbeHostId(requestedProbeHostId);
          setCodexProbe(result);
        }
      })
      .catch((cause: unknown) => {
        if (active) {
          setCodexProbeHostId(requestedProbeHostId);
          setCodexProbeError(messageOf(cause, t('dialog.newSession.error.checkLogin')));
        }
      })
      .finally(() => {
        if (active) {
          setCodexProbeLoading(false);
          setCodexProbeForce(false);
        }
      });
    return () => {
      active = false;
    };
  }, [requestedProbeHostId, codexProbeAttempt]);

  useEffect(() => {
    let active = true;
    void api
      .providerCapabilities()
      .then((result) => {
        if (!active) return;
        setProviderCapabilities(result.providers);
        setCapabilityWarning('');
        if (!providerChanged.current) {
          setProvider(
            initialProvider(requestedProvider, scopedHosts, result.providers, claudeResumeMode),
          );
        }
      })
      .catch((cause: unknown) => {
        if (active) setCapabilityWarning(messageOf(cause, t('dialog.newSession.error.capabilities')));
      });
    return () => {
      active = false;
    };
  }, [claudeResumeMode, scopedHosts, requestedProvider]);

  useEffect(() => {
    let active = true;
    void api
      .hostRecommendations()
      .then((result) => {
        if (!active) return;
        setRecommendations(result.recommendations);
        setRecommendationWarning('');
        const preferred = result.recommendations.find((recommendation) => {
          const host = scopedHosts.find((entry) => entry.id === recommendation.hostId);
          if (!host || !canStartOnHost(host)) return false;
          const descriptor = providerCapabilities.find(
            (entry) => entry.hostId === host.id && entry.provider === provider,
          );
          return recommendationEligible(host, descriptor);
        });
        if (
          !hostChanged.current &&
          (!initialHostId || !scopedHosts.some((host) => host.id === initialHostId)) &&
          preferred
        ) {
          setHostId(preferred.hostId);
        }
      })
      .catch((cause: unknown) => {
        if (active) {
          setRecommendations([]);
          setRecommendationWarning(messageOf(cause, t('dialog.newSession.error.recommendations')));
        }
      });
    return () => {
      active = false;
    };
  }, [initialHostId, scopedHosts]);

  useEffect(() => {
    let active = true;
    setWorkspacesLoading(true);
    void refreshWorkspaceState()
      .then((result) => {
        if (active && result.published) setWorkspaces(result.workspaces);
      })
      .catch((cause: unknown) => {
        if (active) setWorkspaceWarning(messageOf(cause, t('dialog.newSession.error.workspaces')));
      })
      .finally(() => {
        if (active) setWorkspacesLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(
    () => subscribeWorkspaceState((detail) => setWorkspaces((current) => mergeWorkspaceState(current, detail))),
    [],
  );

  useEffect(() => {
    if (!providerHosts.some((host) => host.id === hostId)) {
      const preferred =
        providerHosts.find((host) => host.id === initialHostId && canStartOnHost(host)) ??
        providerHosts.find(canStartOnHost) ??
        providerHosts[0];
      setHostId(preferred?.id ?? '');
      setWorkspaceId('');
      setModelId('');
    }
  }, [providerHosts, hostId, initialHostId]);

  useEffect(() => {
    if (!hostId || !hostWorkspaces.length || workspaceId) return;
    const current = initialCwd
      ? hostWorkspaces.find((workspace) => normalizePath(workspace.cwd) === normalizePath(initialCwd))
      : undefined;
    const onlyWorkspace = hostWorkspaces.length === 1 ? hostWorkspaces[0] : undefined;
    const preferred = current ?? onlyWorkspace;
    if (preferred) setWorkspaceId(preferred.id);
  }, [hostId, hostWorkspaces, workspaceId, initialCwd]);

  useEffect(() => {
    if (provider !== 'codex' || !hostId) {
      setModels([]);
      setModelsLoading(false);
      setModelWarning('');
      setModelId('');
      return;
    }
    let active = true;
    setModelsLoading(true);
    setModelWarning('');
    void api.models(hostId)
      .then((result) => {
        if (!active) return;
        setModels(result.models);
        setModelWarning(result.warning ?? '');
        setModelId(result.models.find((model) => model.isDefault)?.id ?? '');
      })
      .catch((cause: unknown) => {
        if (!active) return;
        setModels([]);
        setModelWarning(messageOf(cause, t('dialog.newSession.error.models')));
        setModelId('');
      })
      .finally(() => {
        if (active) setModelsLoading(false);
      });
    return () => {
      active = false;
    };
  }, [provider, hostId]);

  const changeProvider = (next: ProviderId) => {
    providerChanged.current = true;
    setProvider(next);
    setError('');
    setWorkspaceVerifyError('');
    setModelId('');
    setEffort('');
    setProfileId('');
    setWorkspaceId('');
  };

  const changeHost = (next: string) => {
    hostChanged.current = true;
    setHostId(next);
    setWorkspaceId('');
    setModelId('');
    setEffort('');
    setProfileId('');
    setError('');
    setWorkspaceVerifyError('');
  };

  const applyProfile = (profile: ProfileV1 | null) => {
    setProfileId(profile?.id ?? '');
    if (!profile) return;
    if (profile.syncable.defaultModel) setModelId(profile.syncable.defaultModel);
    setEffort(profile.syncable.reasoningEffort ?? '');
    if (profile.syncable.defaultPermission) {
      setPermission(profile.syncable.defaultPermission);
    }
  };

  const create = async () => {
    if (!selectedHost || !canStartOnHost(selectedHost) || busy) return;
    if (readinessBlocked) {
      setError(readiness.detail);
      return;
    }
    if (workspaceGate.blocked) {
      setError(workspaceGate.message ?? t('dialog.newSession.error.unverified'));
      return;
    }
    if (launchGate.blocked) {
      setError(launchGate.message ?? t('dialog.newSession.error.projectGate'));
      return;
    }
    setBusy(true);
    setError('');
    setWorkspaceVerifyError('');
    try {
      let targetWorkspaceId = workspaceId || null;
      if (selectedWorkspace && workspaceGate.autoVerify) {
        setWorkspaceVerifyBusy(true);
        try {
          const verified = await verifyWorkspaceAndRefresh(selectedWorkspace.id);
          targetWorkspaceId = verified.workspace.id;
        } finally {
          setWorkspaceVerifyBusy(false);
        }
      }
      const result = await api.createSession(selectedHost.id, {
        provider,
        profileId: profileId || null,
        workspaceId: targetWorkspaceId,
        model: provider === 'codex' ? modelId || null : null,
        effort: effort || null,
        permission: provider === 'codex' || provider === 'claude-code' ? permission : 'default',
      });
      onCreated(selectedHost.id, result);
    } catch (cause) {
      setError(messageOf(cause, t('dialog.newSession.error.create')));
    } finally {
      setBusy(false);
    }
  };

  const verifySelectedWorkspace = async () => {
    if (!selectedWorkspace || workspaceVerifyBusy) return;
    setWorkspaceVerifyBusy(true);
    setWorkspaceVerifyError('');
    try {
      await verifyWorkspaceAndRefresh(selectedWorkspace.id);
    } catch (cause) {
      setWorkspaceVerifyError(
        localizedWorkspaceError(cause, t, 'dialog.newSession.error.verify'),
      );
      // The verify route persists the adapter's failed mapping before it
      // rejects the request, so refresh instead of keeping the pre-verify row.
      try {
        const refreshed = await refreshWorkspaceState(selectedWorkspace.id);
        if (refreshed.published) {
          setWorkspaces(refreshed.workspaces);
          setWorkspaceWarning('');
        }
      } catch (refreshCause) {
        setWorkspaceWarning(
          localizedWorkspaceError(
            refreshCause,
            t,
            'dialog.newSession.error.refreshAfterVerify',
          ),
        );
      }
    } finally {
      setWorkspaceVerifyBusy(false);
    }
  };

  return (
    <div className="dialog-layer" role="presentation" onKeyDown={onKeyDown}>
      <section
        className="dialog new-session-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-session-title"
        ref={dialogRef}
      >
        <header className="dialog-head">
          <h2 id="new-session-title">{t('dialog.newSession.title')}</h2>
          <span className="dialog-head-meta" title={scope.project?.name}>{scope.project?.name ?? ''}</span>
          <IconButton icon={X} label={t('dialog.newSession.close')} onClick={close} />
        </header>

        <div className="dialog-body">
          <div className="form-row">
            <label className="field-label" htmlFor="new-session-provider">
              {t('dialog.newSession.provider')}
            </label>
            <select
              id="new-session-provider"
              value={provider}
              onChange={(event) => changeProvider(event.target.value as ProviderId)}
            >
              {providers.map((option) => (
                <option
                  key={option.id}
                  value={option.id}
                  disabled={!option.available}
                >
                  {option.label}
                </option>
              ))}
            </select>
          </div>

          <div className="form-row">
            <label className="field-label" htmlFor="new-session-host">
              {t('dialog.newSession.host')}
            </label>
            <div className="host-select-with-dot">
              <HostStatusDot
                status={selectedHost?.status ?? 'unknown'}
                hostName={selectedHost?.name}
              />
              <select
                id="new-session-host"
                title={selectedHost?.name}
                value={hostId}
                onChange={(event) => changeHost(event.target.value)}
                disabled={providerHosts.length === 0}
              >
                {providerHosts.length === 0 ? (
                  <option value="">{t('dialog.newSession.noSupportedHosts')}</option>
                ) : null}
                {providerHosts.map((host) => {
                  const descriptor = providerCapabilities.find(
                    (entry) => entry.hostId === host.id && entry.provider === provider,
                  );
                  const runtime = descriptor?.runtimeStatus;
                  const status = runtime === 'unknown' ? 'unverified' : runtime ?? host.status;
                  const recommendation = recommendationEligible(host, descriptor)
                    ? recommendationForHost(recommendations, host.id)
                    : null;
                  const score = recommendationScoreLabel(recommendation);
                  return (
                    <option value={host.id} key={host.id} disabled={!canStartOnHost(host)}>
                      {host.name} · {status}{score}{descriptor?.version ? ` · ${descriptor.version}` : ''}
                    </option>
                  );
                })}
              </select>
            </div>
          </div>

          {providerHosts.length === 0 ? (
            <div className="field-error">
              {provider === 'agy'
                ? t('dialog.newSession.agyNoSupport')
                : t('dialog.newSession.noHostProvider')}
            </div>
          ) : null}
          {capabilityWarning ? <div className="field-hint">{capabilityWarning}</div> : null}
          {recommendationWarning ? <div className="field-hint">{recommendationWarning}</div> : null}
          {recommendationBanner(selectedRecommendation, hostId) ? (
            <div className="field-hint">
              {recommendationBanner(selectedRecommendation, hostId)}
            </div>
          ) : null}
          {selectedHostBlock ? (
            <div className="field-error">{selectedHostBlock}</div>
          ) : null}


          {provider === 'codex' && selectedHost && codexProbeable ? (
            <div
              className={`codex-readiness codex-readiness--${readiness.tone}`}
              role="group"
              aria-label={t('dialog.newSession.codexReadiness')}
            >
              <div className="codex-readiness__head">
                <span className="codex-readiness__label">{readiness.label}</span>
                <button
                  type="button"
                  className="button button--small"
                  disabled={codexProbeInFlight}
                  onClick={() => {
                    setCodexProbeForce(true);
                    setCodexProbeAttempt((attempt) => attempt + 1);
                  }}
                >
                  {codexProbeInFlight ? <Spinner /> : null}
                  {t('common.action.checkAgain')}
                </button>
              </div>
              <div className="codex-readiness__detail">{readiness.detail}</div>
              <div className="codex-readiness__meta">
                <span>
                  {activeProbe?.version
                    ? t('dialog.newSession.cliVersion', { version: activeProbe.version })
                    : t('dialog.newSession.cliVersionUnknown')}
                </span>
                <span>{codexCliPathLabel(selectedHost.codexBin, selectedHost.kind)}</span>
                <span>{loginStatusLabel(activeProbe?.loginStatus, t)}</span>
              </div>
            </div>
          ) : null}

          <div className="form-row">
            <label className="field-label" htmlFor="new-session-workspace">
              {t('dialog.newSession.workspace')}
            </label>
            <select
              id="new-session-workspace"
              title={
                selectedWorkspace
                  ? `${selectedHost?.name ?? hostId} · ${selectedWorkspace.cwd}`
                  : undefined
              }
              value={workspaceId}
              onChange={(event) => {
                const nextId = event.target.value;
                setWorkspaceId(nextId);
                setWorkspaceVerifyError('');
                const nextWorkspace = hostWorkspaces.find((entry) => entry.id === nextId);
                if (nextWorkspace) {
                  void triggerBackgroundWorkspaceVerify(nextWorkspace, selectedHost ?? undefined);
                }
              }}
              disabled={workspacesLoading || !hostId}
            >
              {scope.project ? (
                <option value="">
                  {workspacesLoading
                    ? t('dialog.newSession.loadingWorkspaces')
                    : t('dialog.newSession.selectWorkspace')}
                </option>
              ) : (
                <option value="">{t('dialog.newSession.providerDefaultLocation')}</option>
              )}
              {hostWorkspaces.map((workspace) => {
                const projectName = projects.find((project) => project.id === workspace.projectId)?.name;
                const branch = workspace.branch ? ` · ${workspace.branch}` : '';
                const prefix = projectName ? `${projectName} · ` : '';
                const optionView = describeWorkspaceVerification(
                  selectedHost ?? undefined,
                  workspace,
                  { t, allWorkspaces: workspaces, hosts },
                );
                const stateSuffix =
                  optionView.state === 'verified' ? '' : ` · ${optionView.label}`;
                return (
                  <option
                    value={workspace.id}
                    key={workspace.id}
                    data-workspace-verification-state={optionView.state}
                  >
                    {prefix}{workspace.cwd}{branch}{stateSuffix}
                  </option>
                );
              })}
            </select>
          </div>
          {workspaceWarning ? <div className="field-hint">{workspaceWarning}</div> : null}
          {showWorkspaceReadiness && workspaceReadiness && selectedWorkspace ? (
            <NewSessionWorkspaceReadiness
              workspaceId={selectedWorkspace.id}
              readiness={workspaceReadiness}
              gate={workspaceGate}
              verifying={effectiveWorkspaceVerifyBusy}
              onVerify={() => void verifySelectedWorkspace()}
            />
          ) : null}
          {workspaceVerifyError ? <div className="field-error">{workspaceVerifyError}</div> : null}
          {launchGate.message ? <div className="field-error">{launchGate.message}</div> : null}

          <NewSessionProfileControls
            provider={provider}
            models={models}
            modelsLoading={modelsLoading || !hostId}
            modelId={modelId}
            effort={effort}
            permission={permission}
            onModelChange={setModelId}
            onEffortChange={setEffort}
            onPermissionChange={setPermission}
            onProfileSelect={applyProfile}
          />
          {provider === 'codex' && modelWarning ? (
            <div className="field-hint">{modelWarning}</div>
          ) : null}

          <FieldError>{error}</FieldError>
        </div>

        <footer className="dialog-foot">
          <button type="button" className="button button--small" disabled={busy} onClick={close}>
            {t('common.action.cancel')}
          </button>
          <button
            type="button"
            className="button button--small button--accent"
            disabled={
              busy ||
              !selectedHost ||
              !canStartOnHost(selectedHost) ||
              launchGate.blocked ||
              readinessBlocked ||
              workspaceGate.blocked
            }
            onClick={() => void create()}
          >
            {busy ? <Spinner /> : null}
            {t('dialog.newSession.create')}
          </button>
        </footer>
      </section>
    </div>
  );
}
