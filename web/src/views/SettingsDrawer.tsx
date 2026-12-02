import { useEffect, useRef, useState } from 'react';
import {
  Bot,
  Copy,
  FileDiff,
  FlaskConical,
  FolderOpen,
  Globe,
  KeyRound,
  LogOut,
  Pencil,
  Plus,
  Power,
  RefreshCw,
  Server,
  ShieldCheck,
  Trash2,
  Type,
  UserRound,
  Users,
  Wrench,
  X,
} from 'lucide-react';
import {
  api,
  ApiError,
  type AgentInfo,
  type DevicePairingDescriptor,
  type Host,
  type HostTelemetry,
  type LogicalProject,
  type ProbeResult,
  type ProviderId,
  type ProviderProbe,
  type RemoteEntryDescriptor,
  type User,
} from '../lib/api';
import { desktopBridge, type GatewayStatus } from '../lib/desktop';
import {
  describeDiagnostics,
  describeLocalCliRows,
  enabledLocalHost,
  probeLocalClis,
  QUIT_APP_CONFIRMATION,
} from '../lib/diagnostics';
import { describeDevicePairingView, pairingIntentError } from '../lib/devicePairing';
import {
  batchItems,
  effectiveTelemetryStatus,
  environmentCounts,
  environmentSummaryLabel,
  hostTrouble,
  probeSummary,
  resourceMetrics,
  telemetryTargets,
} from '../lib/environmentsSummary';
import { formatRelative, shortId } from '../lib/format';
import {
  overlayHosts,
  reconcileHostOverlay,
  recordHostOverlay,
  type HostOverlay,
} from '../lib/hostOverlay';
import { describeRemoteEntryView } from '../lib/remoteEntry';
import {
  FONT_PRESETS,
  loadFontPreset,
  setFontPreset,
  type FontPreset,
} from '../lib/prefs';
import { loadAttentionMuted, saveAttentionMuted } from '../lib/attention';
import { FieldError, IconButton, Spinner, StatusDot } from '../components/ui';
import { ProjectWorkspaceSettings } from './ProjectWorkspaceSettings';
import { ServicesDialog } from './ServicesDialog';
import { DelegationReviewDialog } from './DelegationReviewDialog';
import { useDialogFocus } from '../lib/dialogFocus';

function shortVersion(value: string | null): string {
  return value ? value.split(/\s+/)[0] ?? value : '';
}

const TELEMETRY_LABELS: Record<string, string> = {
  fresh: 'Fresh',
  stale: 'Stale',
  offline: 'Offline',
  unsupported: 'Unsupported',
  error: 'Error',
};

export function SettingsDrawer({
  user,
  hosts,
  logicalProjects,
  onLogicalProjectsChange,
  onSetHostEnabled,
  onAddHost,
  onEditHost,
  onClose,
  onAttentionMutedChange,
  onSignedOut,
  onNewSession,
  onDelegateTask,
}: {
  user: User;
  hosts: Host[];
  logicalProjects: LogicalProject[];
  onLogicalProjectsChange: (projects: LogicalProject[]) => void;
  onSetHostEnabled: (host: Host, enabled: boolean) => Promise<Host>;
  onAddHost: () => void;
  onEditHost: (host: Host) => void;
  onClose: () => void;
  onAttentionMutedChange: (muted: boolean) => void;
  onSignedOut: () => void;
  onNewSession: (projectId: string) => void;
  onDelegateTask: () => void;
}) {
  const admin = user.role === 'admin';
  const [users, setUsers] = useState<User[]>([]);
  const [loading, setLoading] = useState(admin);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState('member');
  const [passwordFor, setPasswordFor] = useState<string | null>(null);
  const [newPassword, setNewPassword] = useState('');
  const [deleteFor, setDeleteFor] = useState<string | null>(null);
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [agentName, setAgentName] = useState('Local agent');
  const [agentToken, setAgentToken] = useState<{ name: string; token: string } | null>(null);
  const [revokeAgentFor, setRevokeAgentFor] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [fontPreset, setFontPresetState] = useState<FontPreset>(() => loadFontPreset());
  const [attentionMuted, setAttentionMutedState] = useState(() => loadAttentionMuted());
  const [servicesOpen, setServicesOpen] = useState(false);
  const [delegationReviewOpen, setDelegationReviewOpen] = useState(false);
  const [remoteEntry, setRemoteEntry] = useState<RemoteEntryDescriptor | null>(null);
  const [remoteEntryError, setRemoteEntryError] = useState('');
  const [devicePairing, setDevicePairing] = useState<DevicePairingDescriptor | null>(null);
  const [devicePairingError, setDevicePairingError] = useState('');
  const [pairingBusy, setPairingBusy] = useState(false);
  const [gatewayStatus, setGatewayStatus] = useState<GatewayStatus | null>(null);
  const [gatewayBusy, setGatewayBusy] = useState(false);
  const [gatewayError, setGatewayError] = useState('');
  const [logsError, setLogsError] = useState('');
  const [quitConfirm, setQuitConfirm] = useState(false);
  const [quitBusy, setQuitBusy] = useState(false);
  const [quitError, setQuitError] = useState('');
  const [telemetry, setTelemetry] = useState<Record<string, HostTelemetry | null>>({});
  const [probes, setProbes] = useState<Record<string, ProbeResult>>({});
  const [samplingResources, setSamplingResources] = useState(false);
  const [probeBusyId, setProbeBusyId] = useState<string | null>(null);
  const [localCliProbes, setLocalCliProbes] = useState<
    Partial<Record<ProviderId, ProviderProbe>>
  >({});
  const [localCliFailed, setLocalCliFailed] = useState<ProviderId[]>([]);
  const [localCliBusy, setLocalCliBusy] = useState(false);
  const { dialogRef, close, onKeyDown } = useDialogFocus(onClose, '.settings-head h2');
  // Probe and toggle results replace the prop snapshot they were based on.
  const [hostOverlay, setHostOverlay] = useState<HostOverlay>({});
  // A later sample supersedes an older one; stale batches never overwrite rows.
  const resourceRun = useRef(0);
  const displayHosts = overlayHosts(hosts, hostOverlay);
  const hostCounts = environmentCounts(displayHosts);
  const localCliHost = enabledLocalHost(displayHosts);

  // A parent revision wins over a probe result recorded against older props.
  useEffect(() => {
    setHostOverlay((current) => reconcileHostOverlay(hosts, current));
  }, [hosts]);

  useEffect(() => {
    let active = true;
    void desktopBridge
      .gatewayStatus()
      .then((status) => {
        if (active) setGatewayStatus(status);
      })
      .catch(() => {
        if (active) setGatewayStatus(null);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!localCliHost) {
      setLocalCliProbes({});
      setLocalCliFailed([]);
      return;
    }
    let active = true;
    setLocalCliBusy(true);
    void probeLocalClis(localCliHost.id, api.probeProvider, { force: false })
      .then((outcome) => {
        if (!active) return;
        setLocalCliProbes(outcome.probes);
        setLocalCliFailed(outcome.failed);
      })
      .finally(() => {
        if (active) setLocalCliBusy(false);
      });
    return () => {
      active = false;
    };
  }, [localCliHost?.id, localCliHost?.configRevision]);

  const checkLocalClis = async () => {
    if (!localCliHost || localCliBusy) return;
    setLocalCliBusy(true);
    try {
      const outcome = await probeLocalClis(localCliHost.id, api.probeProvider, {
        force: true,
      });
      setLocalCliProbes(outcome.probes);
      setLocalCliFailed(outcome.failed);
    } finally {
      setLocalCliBusy(false);
    }
  };

  const toggleHost = async (base: Host, host: Host) => {
    setBusy(true);
    setError('');
    try {
      const updated = await onSetHostEnabled(host, host.enabled === false);
      setHostOverlay((current) => recordHostOverlay(current, base, updated));
      if (updated.enabled !== false) {
        try {
          const sample = await api.hostTelemetry(updated.id);
          setTelemetry((current) => ({ ...current, [updated.id]: sample.telemetry }));
        } catch {
          setTelemetry((current) => ({ ...current, [updated.id]: null }));
        }
      }
    } catch (cause) {
      setError(messageOf(cause, `Could not update ${host.name}`));
    } finally {
      setBusy(false);
    }
  };

  const sampleResources = async () => {
    const run = ++resourceRun.current;
    setSamplingResources(true);
    try {
      for (const group of batchItems(telemetryTargets(displayHosts), 2)) {
        const results = await Promise.all(
          group.map(async (id): Promise<[string, HostTelemetry | null]> => {
            try {
              return [id, (await api.hostTelemetry(id)).telemetry];
            } catch {
              return [id, null];
            }
          }),
        );
        if (run !== resourceRun.current) return;
        setTelemetry((known) => {
          const next = { ...known };
          for (const [id, sample] of results) next[id] = sample;
          return next;
        });
      }
    } finally {
      if (run === resourceRun.current) setSamplingResources(false);
    }
  };

  const probeHost = async (base: Host, host: Host) => {
    if (probeBusyId || host.enabled === false) return;
    setProbeBusyId(host.id);
    setError('');
    try {
      const result = await api.probeHost(host.id);
      setProbes((current) => ({ ...current, [host.id]: result }));
      try {
        const refreshed = await api.hosts();
        const resolved = refreshed.hosts.find((entry) => entry.id === base.id);
        if (resolved) {
          setHostOverlay((current) => recordHostOverlay(current, base, resolved));
        }
      } catch {
        // The probe result stays visible even if the host list refresh fails.
      }
      try {
        const sample = await api.hostTelemetry(host.id);
        setTelemetry((current) => ({ ...current, [host.id]: sample.telemetry }));
      } catch {
        setTelemetry((current) => ({ ...current, [host.id]: null }));
      }
    } catch (cause) {
      setError(messageOf(cause, `Could not probe ${host.name}`));
    } finally {
      setProbeBusyId(null);
    }
  };

  useEffect(() => {
    void api
      .agents()
      .then((result) => setAgents(result.agents))
      .catch(() => setAgents([]));
  }, []);

  useEffect(() => {
    let active = true;
    void api
      .remoteEntry()
      .then((entry) => {
        if (active) setRemoteEntry(entry);
      })
      .catch((cause: unknown) => {
        if (active) setRemoteEntryError(messageOf(cause, 'Could not load remote entry status'));
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    void api
      .devicePairing()
      .then((descriptor) => {
        if (active) setDevicePairing(descriptor);
      })
      .catch((cause: unknown) => {
        if (active) setDevicePairingError(messageOf(cause, 'Could not load device pairing status'));
      });
    return () => {
      active = false;
    };
  }, []);

  const createPairingIntent = async () => {
    setPairingBusy(true);
    setDevicePairingError('');
    try {
      const descriptor = await api.createDevicePairingIntent();
      setDevicePairing(descriptor);
    } catch (cause) {
      setDevicePairingError(
        cause instanceof ApiError
          ? pairingIntentError(cause.status, cause.message)
          : messageOf(cause, 'Could not create a pairing intent'),
      );
    } finally {
      setPairingBusy(false);
    }
  };

  const createAgent = async () => {
    setBusy(true);
    setError('');
    try {
      const result = await api.createAgent(agentName.trim() || 'Local agent');
      setAgents((current) => [
        ...current,
        {
          id: result.agent.id,
          name: result.agent.name,
          online: false,
          createdAt: Date.now(),
          lastSeenAt: null,
          hosts: 0,
        },
      ]);
      setAgentToken({ name: result.agent.name, token: result.token });
      setAgentName('Local agent');
      setCopied(false);
    } catch (cause) {
      setError(messageOf(cause, 'Could not create an agent'));
    } finally {
      setBusy(false);
    }
  };

  const revokeAgent = async (id: string) => {
    setBusy(true);
    setError('');
    try {
      await api.deleteAgent(id);
      setAgents((current) => current.filter((entry) => entry.id !== id));
      setRevokeAgentFor(null);
    } catch (cause) {
      setError(messageOf(cause, 'Could not revoke the agent'));
    } finally {
      setBusy(false);
    }
  };

  const copyToken = async () => {
    if (!agentToken) return;
    try {
      await desktopBridge.copyText(agentToken.token);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  const restartGateway = async () => {
    if (!desktopBridge.hasNativeShell) return;
    setGatewayBusy(true);
    setGatewayError('');
    try {
      const status = await desktopBridge.restartGateway();
      if (!status) throw new Error('Gateway did not report a status');
      setGatewayStatus(status);
      if (status.phase === 'failed') {
        setGatewayError(status.message ?? 'Gateway restart failed');
      }
    } catch (cause) {
      setGatewayError(messageOf(cause, 'Could not restart Gateway'));
    } finally {
      setGatewayBusy(false);
    }
  };

  const openLogs = async () => {
    setLogsError('');
    const result = await desktopBridge.openLogsDir();
    if (!result) {
      setLogsError('Logs are only available in the desktop app');
      return;
    }
    if (!result.ok) {
      setLogsError(result.error?.message ?? 'Could not open the logs folder');
    }
  };

  const quitApp = async () => {
    setQuitBusy(true);
    setQuitError('');
    try {
      const accepted = await desktopBridge.quitApp();
      if (!accepted) setQuitError('Quit is only available in the desktop app');
    } catch (cause) {
      setQuitError(messageOf(cause, 'Could not quit the app'));
    } finally {
      setQuitBusy(false);
    }
  };

  useEffect(() => {
    if (!admin) return;
    let active = true;
    setLoading(true);
    void api.users()
      .then((result) => {
        if (active) setUsers(result.users);
      })
      .catch((cause: unknown) => {
        if (active) setError(messageOf(cause, 'Could not load users'));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [admin]);

  const signOut = async () => {
    setBusy(true);
    setError('');
    try {
      await api.logout();
      onSignedOut();
    } catch (cause) {
      setError(messageOf(cause, 'Could not sign out'));
      setBusy(false);
    }
  };

  const createUser = async () => {
    if (!username.trim() || !password) {
      setError('Username and password are required');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await api.createUser(username.trim(), password, role);
      setUsers((current) => [...current, result.user]);
      setUsername('');
      setPassword('');
      setRole('member');
    } catch (cause) {
      setError(messageOf(cause, 'Could not create user'));
    } finally {
      setBusy(false);
    }
  };

  const savePassword = async () => {
    if (!passwordFor || !newPassword) return;
    setBusy(true);
    setError('');
    try {
      await api.setUserPassword(passwordFor, newPassword);
      setPasswordFor(null);
      setNewPassword('');
    } catch (cause) {
      setError(messageOf(cause, 'Could not change password'));
    } finally {
      setBusy(false);
    }
  };

  const removeUser = async () => {
    if (!deleteFor) return;
    setBusy(true);
    setError('');
    try {
      await api.deleteUser(deleteFor);
      setUsers((current) => current.filter((item) => item.id !== deleteFor));
      setDeleteFor(null);
    } catch (cause) {
      setError(messageOf(cause, 'Could not delete user'));
    } finally {
      setBusy(false);
    }
  };

  const pairingView = devicePairing ? describeDevicePairingView(devicePairing) : null;
  const diagnostics = describeDiagnostics(gatewayStatus, desktopBridge.hasNativeShell);
  const localCliRows = describeLocalCliRows(localCliHost, localCliProbes, {
    loading: localCliBusy,
    failed: localCliFailed,
  });

  return (
    <div className="settings-layer" role="presentation">
      <aside
        className="settings-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        ref={dialogRef}
        onKeyDown={onKeyDown}
      >
        <header className="settings-head">
          <h2 tabIndex={-1}>Settings</h2>
          <IconButton icon={X} label="Close settings" onClick={close} />
        </header>

        <div className="settings-scroll">
          <section className="settings-section">
            <div className="settings-section-head">
              <Type size={13} aria-hidden="true" />
              <h3 className="settings-section-title">Preferences</h3>
            </div>
            <div className="settings-pref-row">
              <span className="settings-pref-label">Text size</span>
              <div className="segmented">
                {FONT_PRESETS.map((preset) => (
                  <button
                    type="button"
                    key={preset.value}
                    className={`segment${
                      fontPreset === preset.value ? ' segment--active' : ''
                    }`}
                    onClick={() => {
                      setFontPreset(preset.value);
                      setFontPresetState(preset.value);
                    }}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="settings-pref-row">
              <span className="settings-pref-label">Tray alerts</span>
              <span className="settings-pref-state">
                {attentionMuted ? 'Muted' : 'On'}
              </span>
              <button
                type="button"
                className={`toggle${attentionMuted ? '' : ' is-on'}`}
                aria-pressed={!attentionMuted}
                aria-label={attentionMuted ? 'Enable tray alerts' : 'Mute tray alerts'}
                title={attentionMuted ? 'Enable tray alerts' : 'Mute tray alerts'}
                onClick={() => {
                  const next = !attentionMuted;
                  saveAttentionMuted(next);
                  setAttentionMutedState(next);
                  onAttentionMutedChange(next);
                }}
              >
                <span className="toggle-knob" aria-hidden="true" />
              </button>
            </div>
          </section>

          <section className="settings-section">
            <div className="settings-section-head">
              <Wrench size={13} aria-hidden="true" />
              <h3 className="settings-section-title">Diagnostics</h3>
              <span className="settings-section-count">{diagnostics.phase}</span>
            </div>
            <div className="remote-entry-list">
              {diagnostics.rows.map((row) => (
                <div className="remote-entry-row" key={row.label}>
                  <span className="remote-entry-label">{row.label}</span>
                  <span
                    className={`remote-entry-value${
                      row.tone === 'warn' ? ' remote-entry-value--warn' : ''
                    }`}
                  >
                    {row.value}
                  </span>
                </div>
              ))}
            </div>
            <div className="settings-pref-row settings-cli-head">
              <span className="settings-pref-label">Local CLI</span>
              <span className="settings-pref-state">
                {localCliHost ? localCliHost.name : 'No enabled local Host'}
              </span>
              {localCliHost ? (
                <>
                  <button
                    type="button"
                    className="button button--small button--ghost"
                    disabled={localCliBusy}
                    onClick={() => void checkLocalClis()}
                  >
                    {localCliBusy ? (
                      <Spinner size={12} />
                    ) : (
                      <RefreshCw size={12} aria-hidden="true" />
                    )}
                    Check again
                  </button>
                  <button
                    type="button"
                    className="button button--small button--ghost"
                    onClick={() => onEditHost(localCliHost)}
                  >
                    <Pencil size={12} aria-hidden="true" />
                    Host settings
                  </button>
                </>
              ) : null}
            </div>
            {localCliRows.length > 0 ? (
              <div className="remote-entry-list local-cli-list" aria-label="Local CLI">
                {localCliRows.map((row) => (
                  <div
                    className="remote-entry-row local-cli-row"
                    key={row.provider}
                    data-cli-provider={row.provider}
                  >
                    <span className="remote-entry-label">{row.label}</span>
                    <span
                      className={`remote-entry-value local-cli-value local-cli-value--${row.tone}`}
                    >
                      <span className="local-cli-headline">{row.headline}</span>
                      <span className="local-cli-detail">{row.detail}</span>
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <p className="settings-note">
                Enable a Local Host to check Codex, Claude, and AGY on this computer.
              </p>
            )}
            {desktopBridge.hasNativeShell ? (
              <div className="settings-pref-row diagnostics-actions">
                <button
                  type="button"
                  className="button button--small button--ghost"
                  disabled={gatewayBusy}
                  onClick={() => void restartGateway()}
                >
                  {gatewayBusy ? (
                    <Spinner size={12} />
                  ) : (
                    <RefreshCw size={12} aria-hidden="true" />
                  )}
                  Restart Gateway
                </button>
                <button
                  type="button"
                  className="button button--small button--ghost"
                  onClick={() => void openLogs()}
                >
                  <FolderOpen size={12} aria-hidden="true" />
                  Open logs
                </button>
                <button
                  type="button"
                  className="button button--small button--danger"
                  onClick={() => {
                    setQuitError('');
                    setQuitConfirm(true);
                  }}
                >
                  <Power size={12} aria-hidden="true" />
                  Quit app
                </button>
              </div>
            ) : (
              <div className="settings-loading">
                Native app commands are unavailable in the browser preview.
              </div>
            )}
            <FieldError>{gatewayError || logsError}</FieldError>
            {quitConfirm ? (
              <div className="confirm-bar">
                <span>{QUIT_APP_CONFIRMATION}</span>
                <button
                  type="button"
                  className="button button--small"
                  onClick={() => setQuitConfirm(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="button button--small button--danger"
                  disabled={quitBusy}
                  onClick={() => void quitApp()}
                >
                  {quitBusy ? <Spinner size={12} /> : <Power size={12} aria-hidden="true" />}
                  Quit and stop Gateway
                </button>
              </div>
            ) : null}
            <FieldError>{quitError}</FieldError>
          </section>

          <section className="settings-section">
            <div className="settings-section-head">
              <KeyRound size={13} aria-hidden="true" />
              <h3 className="settings-section-title">Device pairing</h3>
              <span className="settings-section-count">no grant</span>
            </div>
            {pairingView ? (
              <>
                <div className="device-pairing-list">
                  {pairingView.rows.map((row) => (
                    <div className="device-pairing-row" key={row.label}>
                      <span className="device-pairing-label">{row.label}</span>
                      <span
                        className={`device-pairing-value${
                          row.tone === 'warn' ? ' device-pairing-value--warn' : ''
                        }`}
                      >
                        {row.value}
                      </span>
                    </div>
                  ))}
                </div>
                {pairingView.pending ? (
                  <div className="device-pairing-pending">
                    <div className="device-pairing-code">
                      <span className="device-pairing-label">Code</span>
                      <code>{pairingView.pending.code}</code>
                    </div>
                    <span className="device-pairing-expiry">
                      {pairingView.pending.expiryLabel}
                    </span>
                  </div>
                ) : null}
                <p className="device-pairing-note">
                  Pairing metadata is not a login and grants no session, cookie, or Host
                  access.
                </p>
                {pairingView.warnings.length > 0 ? (
                  <ul className="device-pairing-warnings">
                    {pairingView.warnings.map((warning) => (
                      <li key={warning}>{warning}</li>
                    ))}
                  </ul>
                ) : null}
                <div className="settings-pref-row device-pairing-actions">
                  <span className="settings-pref-label">Intent</span>
                  <button
                    type="button"
                    className="button button--small"
                    disabled={pairingBusy}
                    onClick={() => void createPairingIntent()}
                  >
                    {pairingBusy ? <Spinner size={12} /> : <KeyRound size={12} aria-hidden="true" />}
                    Create pairing intent
                  </button>
                </div>
                <FieldError>{devicePairingError}</FieldError>
              </>
            ) : devicePairingError ? (
              <div className="settings-loading">{devicePairingError}</div>
            ) : (
              <div className="settings-loading">Loading device pairing status</div>
            )}
          </section>

          <section className="settings-section">
            <div className="settings-section-head">
              <ShieldCheck size={13} aria-hidden="true" />
              <h3 className="settings-section-title">Remote entry</h3>
              <span className="settings-section-count">read-only</span>
            </div>
            {remoteEntry ? (
              <>
                <div className="remote-entry-list">
                  {describeRemoteEntryView(remoteEntry).rows.map((row) => (
                    <div className="remote-entry-row" key={row.label}>
                      <span className="remote-entry-label">{row.label}</span>
                      <span
                        className={`remote-entry-value${
                          row.tone === 'warn' ? ' remote-entry-value--warn' : ''
                        }`}
                      >
                        {row.value}
                      </span>
                    </div>
                  ))}
                </div>
                {remoteEntry.warnings.length > 0 ? (
                  <ul className="remote-entry-warnings">
                    {remoteEntry.warnings.map((warning) => (
                      <li key={warning}>{warning}</li>
                    ))}
                  </ul>
                ) : null}
              </>
            ) : remoteEntryError ? (
              <div className="settings-loading">{remoteEntryError}</div>
            ) : (
              <div className="settings-loading">Loading remote entry status</div>
            )}
          </section>

          <section className="settings-section">
            <div className="settings-section-head">
              <Globe size={13} aria-hidden="true" />
              <h3 className="settings-section-title">Web services</h3>
            </div>
            <div className="settings-pref-row">
              <span className="settings-pref-label">Services</span>
              <button
                type="button"
                className="button button--small button--ghost settings-head-action"
                onClick={() => setServicesOpen(true)}
              >
                <Globe size={12} aria-hidden="true" />
                Open service
              </button>
            </div>
          </section>

          <section className="settings-section" data-settings-section="labs">
            <div className="settings-section-head">
              <FlaskConical size={13} aria-hidden="true" />
              <h3 className="settings-section-title">Labs</h3>
              <span className="settings-section-count">review-only</span>
            </div>
            <div className="settings-pref-row">
              <span className="settings-pref-label">Delegate task</span>
              <button
                type="button"
                className="button button--small button--ghost settings-head-action"
                title="Creates a review plan only; it does not run an agent."
                onClick={onDelegateTask}
              >
                <FileDiff size={12} aria-hidden="true" />
                Plan
              </button>
            </div>
            <p className="settings-note">
              Creates a review plan only; it does not run an agent.
            </p>
            <div className="settings-pref-row">
              <span className="settings-pref-label">Execution diffs</span>
              <button
                type="button"
                className="button button--small button--ghost settings-head-action"
                onClick={() => setDelegationReviewOpen(true)}
              >
                <FileDiff size={12} aria-hidden="true" />
                Review
              </button>
            </div>
          </section>

          <ProjectWorkspaceSettings
            hosts={hosts}
            projects={logicalProjects}
            onProjectsChange={onLogicalProjectsChange}
            onNewSession={onNewSession}
          />

          <section className="settings-section">
            <div className="settings-section-head">
              <UserRound size={13} aria-hidden="true" />
              <h3 className="settings-section-title">Account</h3>
            </div>
            <div className="account-row">
              <div className="account-avatar">
                <UserRound size={16} aria-hidden="true" />
              </div>
              <div className="account-copy">
                <div className="account-name">{user.username}</div>
                <div className="account-meta">
                  <span className={`chip${admin ? ' chip--accent' : ''}`}>{user.role}</span>
                  <span className="muted">{shortId(user.id, 10)}</span>
                </div>
              </div>
              <button
                type="button"
                className="button button--small button--ghost"
                disabled={busy}
                onClick={() => void signOut()}
              >
                {busy ? <Spinner /> : <LogOut size={13} aria-hidden="true" />}
                Sign out
              </button>
            </div>
          </section>

          <section className="settings-section">
            <div className="settings-section-head">
              <Server size={13} aria-hidden="true" />
              <h3 className="settings-section-title">Hosts</h3>
              <span className="settings-section-count">
                {environmentSummaryLabel(hostCounts)}
              </span>
              <IconButton
                icon={RefreshCw}
                label="Refresh resources"
                disabled={samplingResources}
                onClick={() => void sampleResources()}
              />
              <button
                type="button"
                className="button button--small button--ghost settings-head-action"
                onClick={onAddHost}
              >
                <Plus size={12} aria-hidden="true" />
                Add host
              </button>
            </div>
            {displayHosts.length === 0 ? (
              <div className="settings-loading">No hosts yet</div>
            ) : (
              <div className="host-list">
                {displayHosts.map((current, index) => {
                  // The overlay preserves prop order, so this is the snapshot the
                  // resolved row replaced; fall back to it if the list shifted.
                  const host = hosts[index] ?? current;
                  const enabled = current.enabled !== false;
                  const sample = telemetry[host.id];
                  const metrics = resourceMetrics(sample ?? null);
                  const telemetryStatus = effectiveTelemetryStatus(sample);
                  const probe = probeSummary(probes[host.id] ?? null);
                  const trouble = hostTrouble(current);
                  return (
                    <div
                      className={`host-item${enabled ? '' : ' host-item--off'}`}
                      key={host.id}
                    >
                      <StatusDot status={current.status} />
                      <div className="host-copy">
                      <div className="host-name">{current.name}</div>
                        <div className="host-meta">
                          <span className="chip">{current.kind}</span>
                          <span
                            className={`chip${
                              enabled && current.status === 'online' ? ' chip--ok' : ''
                            }`}
                          >
                            {enabled ? current.status : 'disabled'}
                          </span>
                          <span className="muted" title={current.serverVersion ?? undefined}>
                            {enabled
                              ? shortVersion(current.serverVersion) ?? ''
                              : 'hidden from rail'}
                          </span>
                          {trouble ? (
                            <span className="chip chip--warn" title={trouble.detail}>
                              {trouble.label}
                            </span>
                          ) : null}
                          {trouble?.detail ? (
                            <span className="muted" title={trouble.detail}>
                              {trouble.detail.length > 80
                                ? `${trouble.detail.slice(0, 77)}...`
                                : trouble.detail}
                            </span>
                          ) : null}
                        </div>
                        {enabled ? (
                          <div className="host-meta">
                            {telemetryStatus ? (
                              <span
                                className={`telemetry-status telemetry-status--${telemetryStatus}`}
                              >
                                {TELEMETRY_LABELS[telemetryStatus] ?? telemetryStatus}
                              </span>
                            ) : samplingResources ? (
                              <span className="muted">
                                <Spinner size={10} /> Sampling resources
                              </span>
                            ) : (
                              <span className="muted">
                                {sample === null
                                  ? 'Resources unavailable'
                                  : 'Resources not sampled'}
                              </span>
                            )}
                            {metrics.map((metric) => (
                              <span className="muted" key={metric.key}>
                                {metric.label} {metric.percent}%
                              </span>
                            ))}
                            {sample?.sampledAt ? (
                              <span className="muted">
                                sampled {formatRelative(sample.sampledAt)}
                              </span>
                            ) : null}
                            {telemetryStatus && telemetryStatus !== 'fresh' && sample?.error ? (
                              <span className="muted" title={sample.error}>
                                {sample.error.length > 120
                                  ? `${sample.error.slice(0, 117)}...`
                                  : sample.error}
                              </span>
                            ) : null}
                          </div>
                        ) : null}
                        {probe ? (
                          <div className="probe-badge">
                            <span className="probe-state">{probe.label}</span>
                            {probe.detail ? (
                              <span className="probe-detail">{probe.detail}</span>
                            ) : null}
                            {probes[host.id]?.latencyMs !== undefined ? (
                              <span className="probe-latency">
                                {probes[host.id]?.latencyMs} ms
                              </span>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                      {enabled ? (
                        <IconButton
                          icon={RefreshCw}
                          label={`Probe ${current.name}`}
                          disabled={probeBusyId !== null}
                          onClick={() => void probeHost(host, current)}
                        />
                      ) : null}
                      <button
                        type="button"
                        className={`toggle${enabled ? ' is-on' : ''}`}
                        aria-pressed={enabled}
                        aria-label={`${enabled ? 'Disable' : 'Enable'} ${current.name}`}
                        title={enabled ? 'Disable host' : 'Enable host'}
                        disabled={busy}
                        onClick={() => void toggleHost(host, current)}
                      >
                        <span className="toggle-knob" aria-hidden="true" />
                      </button>
                      <IconButton
                        icon={Pencil}
                        label={`Edit ${current.name}`}
                        onClick={() => onEditHost(current)}
                      />
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section className="settings-section">
            <div className="settings-section-head">
              <Bot size={13} aria-hidden="true" />
              <h3 className="settings-section-title">Agents</h3>
              <span className="settings-section-count">{agents.length}</span>
            </div>
            {agents.length === 0 ? (
              <div className="settings-loading">No agents paired</div>
            ) : (
              <div className="host-list">
                {agents.map((agent) => (
                  <div className="host-item" key={agent.id}>
                    <StatusDot status={agent.online ? 'online' : 'offline'} />
                    <div className="host-copy">
                      <div className="host-name">{agent.name}</div>
                      <div className="host-meta">
                        <span className="chip">{agent.hosts} hosts</span>
                        <span className={`chip${agent.online ? ' chip--ok' : ''}`}>
                          {agent.online ? 'online' : 'offline'}
                        </span>
                        {agent.lastSeenAt ? (
                          <span className="muted">{formatRelative(agent.lastSeenAt)}</span>
                        ) : null}
                      </div>
                    </div>
                    <IconButton
                      icon={Trash2}
                      label={`Revoke ${agent.name}`}
                      variant="danger"
                      onClick={() => setRevokeAgentFor(agent.id)}
                    />
                  </div>
                ))}
              </div>
            )}
            {revokeAgentFor ? (
              <div className="confirm-bar">
                <span>Revoke this agent? Its hosts will disappear.</span>
                <button
                  type="button"
                  className="button button--small"
                  onClick={() => setRevokeAgentFor(null)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="button button--small button--danger"
                  disabled={busy}
                  onClick={() => void revokeAgent(revokeAgentFor)}
                >
                  Revoke
                </button>
              </div>
            ) : null}
            <div className="create-agent">
              <input
                value={agentName}
                placeholder="Agent name"
                aria-label="Agent name"
                onChange={(event) => setAgentName(event.target.value)}
              />
              <button
                type="button"
                className="button button--small"
                disabled={busy}
                onClick={() => void createAgent()}
              >
                <Plus size={12} aria-hidden="true" />
                Create token
              </button>
            </div>
            {agentToken ? (
              <div className="agent-token">
                <div className="agent-token-head">
                  <span>{agentToken.name}</span>
                  <button
                    type="button"
                    className="button button--small"
                    onClick={() => void copyToken()}
                  >
                    <Copy size={12} aria-hidden="true" />
                    {copied ? 'Copied' : 'Copy'}
                  </button>
                </div>
                <code className="agent-token-value">{agentToken.token}</code>
              </div>
            ) : null}
          </section>

          {admin ? (
            <section className="settings-section">
              <div className="settings-section-head">
                <Users size={13} aria-hidden="true" />
                <h3 className="settings-section-title">Users</h3>
                <span className="settings-section-count">{users.length}</span>
              </div>
              {loading ? (
                <div className="settings-loading">Loading users</div>
              ) : (
                <div className="user-list">
                  {users.map((member) => (
                    <div className="user-row" key={member.id}>
                      <span className="user-name">{member.username}</span>
                      <span className={`chip${member.role === 'admin' ? ' chip--accent' : ''}`}>
                        {member.role}
                      </span>
                      {member.createdAt ? (
                        <span className="user-created">{formatRelative(member.createdAt)}</span>
                      ) : null}
                      <div className="user-actions">
                        <IconButton
                          icon={KeyRound}
                          label={`Change password for ${member.username}`}
                          onClick={() => {
                            setPasswordFor(member.id);
                            setNewPassword('');
                            setDeleteFor(null);
                          }}
                        />
                        <IconButton
                          icon={Trash2}
                          label={`Delete ${member.username}`}
                          variant="danger"
                          onClick={() => {
                            setDeleteFor(member.id);
                            setPasswordFor(null);
                          }}
                        />
                      </div>
                      {passwordFor === member.id ? (
                        <div className="user-inline-form">
                          <input
                            type="password"
                            value={newPassword}
                            placeholder="New password"
                            aria-label={`New password for ${member.username}`}
                            onChange={(event) => setNewPassword(event.target.value)}
                          />
                          <button
                            type="button"
                            className="button button--small"
                            onClick={() => setPasswordFor(null)}
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            className="button button--small"
                            disabled={busy || !newPassword}
                            onClick={() => void savePassword()}
                          >
                            Save
                          </button>
                        </div>
                      ) : null}
                      {deleteFor === member.id ? (
                        <div className="user-inline-form">
                          <span>Delete {member.username}?</span>
                          <button
                            type="button"
                            className="button button--small"
                            onClick={() => setDeleteFor(null)}
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            className="button button--small button--danger"
                            disabled={busy}
                            onClick={() => void removeUser()}
                          >
                            Delete
                          </button>
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}

              <div className="create-user">
                <input
                  value={username}
                  placeholder="Username"
                  aria-label="New username"
                  onChange={(event) => setUsername(event.target.value)}
                />
                <input
                  type="password"
                  value={password}
                  placeholder="Password"
                  aria-label="New password"
                  onChange={(event) => setPassword(event.target.value)}
                />
                <select
                  value={role}
                  aria-label="New user role"
                  onChange={(event) => setRole(event.target.value)}
                >
                  <option value="member">member</option>
                  <option value="admin">admin</option>
                </select>
                <button
                  type="button"
                  className="button button--small"
                  disabled={busy || !username.trim() || !password}
                  onClick={() => void createUser()}
                >
                  <Plus size={13} aria-hidden="true" />
                  Add user
                </button>
              </div>
            </section>
          ) : null}

          <FieldError>{error}</FieldError>
        </div>
      </aside>
      {servicesOpen ? (
        <ServicesDialog
          hosts={hosts}
          initialHostId={hosts.find((host) => host.enabled !== false)?.id ?? null}
          onClose={() => setServicesOpen(false)}
        />
      ) : null}
      {delegationReviewOpen ? (
        <DelegationReviewDialog
          hosts={hosts}
          onClose={() => setDelegationReviewOpen(false)}
        />
      ) : null}
    </div>
  );
}

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}
