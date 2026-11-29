import { useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import {
  api,
  ApiError,
  type Host,
  type LogicalProject,
  type ModelInfo,
  type NewSessionResult,
  type HostProviderCapability,
  type HostRecommendation,
  type ProviderId,
  type Workspace,
} from '../lib/api';
import { FieldError, IconButton, Spinner } from '../components/ui';

type CreatableProvider = 'codex' | 'agy';
type PermissionMode = 'default' | 'readonly' | 'workspace' | 'full';

function supportsProvider(
  host: Host,
  provider: ProviderId,
  descriptors: HostProviderCapability[],
): boolean {
  if (host.enabled === false || provider === 'claude-code') return false;
  const descriptor = descriptors.find(
    (entry) => entry.hostId === host.id && entry.provider === provider,
  );
  if (descriptor) {
    return descriptor.availability === 'available' && descriptor.capabilities.send === 'supported';
  }
  if (provider === 'agy') return (host.providers ?? []).includes('agy');
  if (host.kind === 'agent' && Array.isArray(host.providers)) {
    return host.providers.includes('codex');
  }
  return true;
}

function canStartOnHost(host: Host): boolean {
  return host.status !== 'offline' && host.status !== 'auth-required';
}

function normalizePath(value: string | null | undefined): string {
  return (value ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function initialProvider(
  requested: ProviderId,
  hosts: Host[],
  descriptors: HostProviderCapability[],
): ProviderId {
  if (hosts.some((host) => supportsProvider(host, requested, descriptors))) return requested;
  if (hosts.some((host) => supportsProvider(host, 'codex', descriptors))) return 'codex';
  if (hosts.some((host) => supportsProvider(host, 'agy', descriptors))) return 'agy';
  return 'codex';
}

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

export function NewSessionDialog({
  hosts,
  projects,
  initialHostId,
  initialProvider: requestedProvider,
  initialCwd,
  onClose,
  onCreated,
}: {
  hosts: Host[];
  projects: LogicalProject[];
  initialHostId: string | null;
  initialProvider: ProviderId;
  initialCwd: string | null;
  onClose: () => void;
  onCreated: (hostId: string, result: NewSessionResult) => void;
}) {
  const [providerCapabilities, setProviderCapabilities] = useState<HostProviderCapability[]>([]);
  const [recommendations, setRecommendations] = useState<HostRecommendation[]>([]);
  const [recommendationWarning, setRecommendationWarning] = useState('');
  const [capabilityWarning, setCapabilityWarning] = useState('');
  const providerChanged = useRef(false);
  const hostChanged = useRef(Boolean(initialHostId));
  const [provider, setProvider] = useState<ProviderId>(() =>
    initialProvider(requestedProvider, hosts, []),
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
  const [permission, setPermission] = useState<PermissionMode>('readonly');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const providers: { id: ProviderId; label: string; available: boolean }[] = [
    {
      id: 'codex',
      label: 'Codex',
      available: hosts.some((host) => supportsProvider(host, 'codex', providerCapabilities)),
    },
    {
      id: 'agy',
      label: 'Antigravity AGY',
      available: hosts.some((host) => supportsProvider(host, 'agy', providerCapabilities)),
    },
    { id: 'claude-code', label: 'Claude Code (not available yet)', available: false },
  ];
  const providerHosts = useMemo(
    () => hosts.filter((host) => supportsProvider(host, provider, providerCapabilities)),
    [hosts, provider, providerCapabilities],
  );
  const selectedHost = providerHosts.find((host) => host.id === hostId) ?? null;
  const hostWorkspaces = workspaces.filter((workspace) => workspace.hostId === hostId);
  const selectedWorkspace = hostWorkspaces.find((workspace) => workspace.id === workspaceId) ?? null;

  useEffect(() => {
    let active = true;
    void api
      .providerCapabilities()
      .then((result) => {
        if (!active) return;
        setProviderCapabilities(result.providers);
        setCapabilityWarning('');
        if (!providerChanged.current) {
          setProvider(initialProvider(requestedProvider, hosts, result.providers));
        }
      })
      .catch((cause: unknown) => {
        if (active) setCapabilityWarning(messageOf(cause, 'Provider capabilities are unavailable'));
      });
    return () => {
      active = false;
    };
  }, [hosts, requestedProvider]);

  useEffect(() => {
    let active = true;
    void api
      .hostRecommendations()
      .then((result) => {
        if (!active) return;
        setRecommendations(result.recommendations);
        setRecommendationWarning('');
        if (!hostChanged.current && !initialHostId && result.recommendations[0]) {
          setHostId(result.recommendations[0].hostId);
        }
      })
      .catch((cause: unknown) => {
        if (active) {
          setRecommendations([]);
          setRecommendationWarning(messageOf(cause, 'Resource recommendations are unavailable'));
        }
      });
    return () => {
      active = false;
    };
  }, [initialHostId]);

  useEffect(() => {
    let active = true;
    setWorkspacesLoading(true);
    void api.workspaces()
      .then((result) => {
        if (active) setWorkspaces(result.workspaces);
      })
      .catch((cause: unknown) => {
        if (active) setWorkspaceWarning(messageOf(cause, 'Could not load workspaces'));
      })
      .finally(() => {
        if (active) setWorkspacesLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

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
        setModelWarning(messageOf(cause, 'Model list is unavailable'));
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
    if (next === 'claude-code') return;
    providerChanged.current = true;
    setProvider(next as CreatableProvider);
    setError('');
    setModelId('');
    setWorkspaceId('');
  };

  const changeHost = (next: string) => {
    hostChanged.current = true;
    setHostId(next);
    setWorkspaceId('');
    setModelId('');
    setError('');
  };

  const create = async () => {
    if (!selectedHost || !canStartOnHost(selectedHost) || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await api.createSession(selectedHost.id, {
        provider: provider as CreatableProvider,
        workspaceId: workspaceId || null,
        model: provider === 'codex' ? modelId || null : null,
        permission: provider === 'codex' ? permission : 'default',
      });
      onCreated(selectedHost.id, result);
    } catch (cause) {
      setError(messageOf(cause, 'Could not create a session'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="dialog-layer" role="presentation">
      <section className="dialog new-session-dialog" role="dialog" aria-modal="true" aria-labelledby="new-session-title">
        <header className="dialog-head">
          <h2 id="new-session-title">New session</h2>
          <span className="dialog-head-meta" />
          <IconButton icon={X} label="Close new session" onClick={onClose} />
        </header>

        <div className="dialog-body">
          <div className="form-row">
            <label className="field-label" htmlFor="new-session-provider">Provider</label>
            <select
              id="new-session-provider"
              value={provider}
              autoFocus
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
            <label className="field-label" htmlFor="new-session-host">Host</label>
            <select
              id="new-session-host"
              value={hostId}
              onChange={(event) => changeHost(event.target.value)}
              disabled={providerHosts.length === 0}
            >
              {providerHosts.length === 0 ? <option value="">No supported hosts</option> : null}
              {providerHosts.map((host) => {
                const descriptor = providerCapabilities.find(
                  (entry) => entry.hostId === host.id && entry.provider === provider,
                );
                const runtime = descriptor?.runtimeStatus;
                const status = runtime === 'unknown' ? 'unverified' : runtime ?? host.status;
                const recommendation = recommendations.find((entry) => entry.hostId === host.id);
                const score =
                  recommendation?.score === null || recommendation?.score === undefined
                    ? ''
                    : ` · ${recommendation.score} headroom`;
                return (
                  <option value={host.id} key={host.id} disabled={!canStartOnHost(host)}>
                    {host.name} · {status}{score}{descriptor?.version ? ` · ${descriptor.version}` : ''}
                  </option>
                );
              })}
            </select>
          </div>

          {providerHosts.length === 0 ? (
            <div className="field-error">
              {provider === 'agy'
                ? 'No host advertises AGY support.'
                : 'No host is available for this provider.'}
            </div>
          ) : null}
          {capabilityWarning ? <div className="field-hint">{capabilityWarning}</div> : null}
          {recommendationWarning ? <div className="field-hint">{recommendationWarning}</div> : null}
          {recommendations[0] && recommendations[0].hostId === hostId ? (
            <div className="field-hint">
              Recommended for available headroom ({recommendations[0].score ?? 'unrated'}); you can choose another Host.
            </div>
          ) : null}
          {selectedHost && !canStartOnHost(selectedHost) ? (
            <div className="field-error">{selectedHost.error || 'This host is unavailable.'}</div>
          ) : null}

          <div className="form-row">
            <label className="field-label" htmlFor="new-session-workspace">Workspace</label>
            <select
              id="new-session-workspace"
              value={workspaceId}
              onChange={(event) => setWorkspaceId(event.target.value)}
              disabled={workspacesLoading || !hostId}
            >
              <option value="">Provider default location</option>
              {hostWorkspaces.map((workspace) => {
                const projectName = projects.find((project) => project.id === workspace.projectId)?.name;
                const branch = workspace.branch ? ` · ${workspace.branch}` : '';
                const prefix = projectName ? `${projectName} · ` : '';
                return (
                  <option value={workspace.id} key={workspace.id}>
                    {prefix}{workspace.cwd}{branch}
                  </option>
                );
              })}
            </select>
          </div>
          {workspaceWarning ? <div className="field-hint">{workspaceWarning}</div> : null}

          {provider === 'codex' ? (
            <>
              <div className="form-row">
                <label className="field-label" htmlFor="new-session-model">Model</label>
                <select
                  id="new-session-model"
                  value={modelId}
                  onChange={(event) => setModelId(event.target.value)}
                  disabled={modelsLoading || !hostId}
                >
                  <option value="">Provider default</option>
                  {models.map((model) => (
                    <option value={model.id} key={model.id}>
                      {model.displayName}{model.isDefault ? ' · default' : ''}
                    </option>
                  ))}
                </select>
              </div>
              {modelWarning ? <div className="field-hint">{modelWarning}</div> : null}
              <div className="form-row">
                <label className="field-label" htmlFor="new-session-permission">Permission mode</label>
                <select
                  id="new-session-permission"
                  value={permission}
                  onChange={(event) => setPermission(event.target.value as PermissionMode)}
                >
                  <option value="default">Provider default</option>
                  <option value="readonly">Read only</option>
                  <option value="workspace">Workspace write</option>
                  <option value="full">Full access</option>
                </select>
              </div>
              {permission === 'full' ? (
                <div className="field-error">
                  Full access disables approval prompts and removes sandbox restrictions.
                </div>
              ) : null}
            </>
          ) : (
            <>
              <div className="form-row">
                <label className="field-label" htmlFor="new-session-agy-model">Model</label>
                <select id="new-session-agy-model" value="provider" disabled>
                  <option value="provider">Provider managed</option>
                </select>
              </div>
              <div className="form-row">
                <label className="field-label" htmlFor="new-session-agy-permission">Permission mode</label>
                <select id="new-session-agy-permission" value="provider" disabled>
                  <option value="provider">Provider managed</option>
                </select>
              </div>
            </>
          )}

          <FieldError>{error}</FieldError>
        </div>

        <footer className="dialog-foot">
          <button type="button" className="button button--small" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="button button--small button--accent"
            disabled={busy || !selectedHost || !canStartOnHost(selectedHost)}
            onClick={() => void create()}
          >
            {busy ? <Spinner /> : null}
            Create session
          </button>
        </footer>
      </section>
    </div>
  );
}
