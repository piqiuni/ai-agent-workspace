import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import {
  api,
  ApiError,
  type AgentInfo,
  type DevicePairingDescriptor,
  type DevicePairingRequest,
  type DeviceRegistryResponse,
  type Host,
  type HostProviderAuthMatrix,
  type HostTelemetry,
  type LogicalProject,
  type PairingScopeEntry,
  type ProbeResult,
  type RemoteEntryDescriptor,
  type User,
} from '../lib/api';
import { desktopBridge, type GatewayStatus } from '../lib/desktop';
import { describeDiagnostics } from '../lib/diagnostics';
import {
  dedupePairingWarnings,
  describeDevicePairingView,
  isPairingScopeSubset,
  normalizePairingScope,
  pairingIntentError,
  pairingErrorCodeOf,
  togglePairingApprovalScope,
  togglePairingScopeEntry,
} from '../lib/devicePairing';
import {
  batchItems,
  environmentCounts,
  telemetryTargets,
} from '../lib/environmentsSummary';
import {
  overlayHosts,
  reconcileHostOverlay,
  recordHostOverlay,
  type HostOverlay,
} from '../lib/hostOverlay';
import { providerAuthTargets } from '../lib/providerAuth';
import { loadAttentionMuted, saveAttentionMuted } from '../lib/attention';
import {
  loadFontPreset,
  loadThemeMode,
  setFontPreset,
  setThemeMode,
} from '../lib/prefs';
import { LazyPanel } from '../components/LazyPanel';
import { FieldError, IconButton } from '../components/ui';
import { useDialogFocus } from '../lib/dialogFocus';
import {
  DEFAULT_SETTINGS_GROUP,
  isSettingsGroupId,
  settingsGroupDefinition,
  type SettingsGroupId,
} from './settings/groups';
import { SettingsGroupTabs } from './settings/SettingsGroupTabs';
import { HostsPanel } from './settings/HostsPanel';
import { ProjectsPanel } from './settings/ProjectsPanel';
import { GeneralPanel } from './settings/GeneralPanel';
import { DiagnosticsPanel } from './settings/DiagnosticsPanel';
import { SecurityPanel } from './settings/SecurityPanel';
import type {
  SettingsPanelActions,
  SettingsPanelSnapshot,
} from './settings/types';
import { getLocale, setLocale, useT } from '../i18n/store';
import '../i18n/settingsCatalogs';

export function SettingsDrawer({
  user,
  hosts,
  logicalProjects,
  onLogicalProjectsChange,
  onProjectsImported,
  onSetHostEnabled,
  onAddHost,
  onImportSshConfig,
  onEditHost,
  onClose,
  onAttentionMutedChange,
  onSignedOut,
  onNewSession,
  onDelegateTask,
  initialGroup = DEFAULT_SETTINGS_GROUP,
}: {
  user: User;
  hosts: Host[];
  logicalProjects: LogicalProject[];
  onLogicalProjectsChange: (projects: LogicalProject[]) => void;
  onProjectsImported?: () => void;
  onSetHostEnabled: (host: Host, enabled: boolean) => Promise<Host>;
  onAddHost: () => void;
  onImportSshConfig: () => void;
  onEditHost: (host: Host) => void;
  onClose: () => void;
  onAttentionMutedChange: (muted: boolean) => void;
  onSignedOut: () => void;
  onNewSession: (projectId: string) => void;
  onDelegateTask: () => void;
  initialGroup?: SettingsGroupId;
}) {
  const { t } = useT();
  const admin = user.role === 'admin';
  const [group, setGroup] = useState<SettingsGroupId>(() =>
    isSettingsGroupId(initialGroup) ? initialGroup : DEFAULT_SETTINGS_GROUP,
  );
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
  const [fontPreset, setFontPresetState] = useState(() => loadFontPreset());
  const [themeMode, setThemeModeState] = useState(() => loadThemeMode());
  const [attentionMuted, setAttentionMutedState] = useState(() => loadAttentionMuted());
  const [servicesOpen, setServicesOpen] = useState(false);
  const [delegationReviewOpen, setDelegationReviewOpen] = useState(false);
  const [remoteEntry, setRemoteEntry] = useState<RemoteEntryDescriptor | null>(null);
  const [remoteEntryError, setRemoteEntryError] = useState('');
  const [devicePairing, setDevicePairing] = useState<DevicePairingDescriptor | null>(null);
  const [devicePairingError, setDevicePairingError] = useState('');
  const [devicePairingErrorCode, setDevicePairingErrorCode] = useState('');
  const [pairingScope, setPairingScope] = useState<PairingScopeEntry[]>([]);
  const [pairingCode, setPairingCode] = useState('');
  const [pairingCopied, setPairingCopied] = useState(false);
  const [pairingBusy, setPairingBusy] = useState(false);
  const [devicePairingRequests, setDevicePairingRequests] = useState<DevicePairingRequest[]>([]);
  const [deviceRegistry, setDeviceRegistry] = useState<DeviceRegistryResponse | null>(null);
  const [deviceRegistryBusy, setDeviceRegistryBusy] = useState(false);
  const [deviceRegistryError, setDeviceRegistryError] = useState('');
  const [deviceApprovalScopes, setDeviceApprovalScopes] = useState<Record<string, PairingScopeEntry[]>>({});
  const [deviceApproveFor, setDeviceApproveFor] = useState<string | null>(null);
  const [deviceDenyFor, setDeviceDenyFor] = useState<string | null>(null);
  const [deviceRevokeFor, setDeviceRevokeFor] = useState<string | null>(null);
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
  const [providerAuth, setProviderAuth] = useState<HostProviderAuthMatrix | null>(null);
  const [providerAuthBusy, setProviderAuthBusy] = useState(false);
  const [providerAuthError, setProviderAuthError] = useState('');
  const { dialogRef, close, onKeyDown } = useDialogFocus(onClose, '.settings-head h2');
  // Probe and toggle results replace the prop snapshot they were based on.
  const [hostOverlay, setHostOverlay] = useState<HostOverlay>({});
  // A later sample supersedes an older one; stale batches never overwrite rows.
  const resourceRun = useRef(0);
  const displayHosts = overlayHosts(hosts, hostOverlay);
  const hostCounts = environmentCounts(displayHosts);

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

  // Passive read: this loads the Gateway's cached CLI results and never asks a
  // Host to run anything. Refresh is a separate, explicit action.
  useEffect(() => {
    let active = true;
    setProviderAuthBusy(true);
    setProviderAuthError('');
    void api
      .hostProviderAuth()
      .then((matrix) => {
        if (active) setProviderAuth(matrix);
      })
      .catch((cause: unknown) => {
        if (active) {
          setProviderAuthError(messageOf(cause, t('settings.error.loadProviderAuth')));
        }
      })
      .finally(() => {
        if (active) setProviderAuthBusy(false);
      });
    return () => {
      active = false;
    };
  }, [hosts.map((host) => `${host.id}:${host.configRevision ?? ''}`).join(',')]);

  const refreshProviderAuth = async (hostIds?: string[]) => {
    const targets = providerAuthTargets(providerAuth, hostIds);
    if (targets.length === 0 || providerAuthBusy) return;
    setProviderAuthBusy(true);
    setProviderAuthError('');
    try {
      await api.refreshHostProviderAuth(targets);
      setProviderAuth(await api.hostProviderAuth());
    } catch (cause) {
      setProviderAuthError(messageOf(cause, t('settings.error.refreshProviderAuth')));
    } finally {
      setProviderAuthBusy(false);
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
      try {
        setProviderAuth(await api.hostProviderAuth());
      } catch {
        // The next drawer open retries the passive matrix; the toggle itself
        // already succeeded.
      }
    } catch (cause) {
      setError(
        messageOf(cause, t('settings.error.updateHost', { name: host.name })),
      );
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
      setError(
        messageOf(cause, t('settings.error.probeHost', { name: host.name })),
      );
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
        if (active) {
          setRemoteEntryError(messageOf(cause, t('settings.error.loadRemoteEntry')));
        }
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
        if (active) {
          setDevicePairingError(messageOf(cause, t('settings.error.loadDevicePairing')));
          setDevicePairingErrorCode(pairingErrorCodeOf(cause));
        }
      });
    return () => {
      active = false;
    };
  }, []);

  const loadDeviceRegistry = async () => {
    setDeviceRegistryBusy(true);
    setDeviceRegistryError('');
    try {
      const requests = await api.devicePairingRequests();
      const registry = await api.devices();
      setDevicePairingRequests(requests.requests);
      setDeviceRegistry(registry);
    } catch (cause) {
      setDeviceRegistryError(messageOf(cause, t('settings.error.loadDeviceRegistry')));
    } finally {
      setDeviceRegistryBusy(false);
    }
  };

  useEffect(() => {
    if (!admin) return;
    void loadDeviceRegistry();
  }, [admin]);

  const togglePairingScope = (entry: PairingScopeEntry) => {
    setPairingScope((current) => togglePairingScopeEntry(current, entry));
    setDevicePairingError('');
    setDevicePairingErrorCode('');
  };

  const createPairingIntent = async (requestedScope: readonly PairingScopeEntry[]) => {
    if (requestedScope.length === 0) {
      setDevicePairingError(t('settings.security.pairingScopeRequired'));
      setDevicePairingErrorCode('');
      return;
    }
    setPairingBusy(true);
    setDevicePairingError('');
    setDevicePairingErrorCode('');
    try {
      const descriptor = await api.createDevicePairingIntent(requestedScope);
      setDevicePairing(
        descriptor.pending
          ? {
              ...descriptor,
              pending: { ...descriptor.pending, code: '' },
            }
          : descriptor,
      );
      setPairingCode(descriptor.pending?.code ?? '');
      setPairingCopied(false);
    } catch (cause) {
      setDevicePairingError(
        cause instanceof ApiError
          ? pairingIntentError(cause.status, cause.message, t)
          : messageOf(cause, t('settings.error.createPairingIntent')),
      );
      setDevicePairingErrorCode(pairingErrorCodeOf(cause));
    } finally {
      setPairingBusy(false);
    }
  };

  const toggleDeviceApprovalScope = (requestId: string, entry: PairingScopeEntry) => {
    const request = devicePairingRequests.find((current) => current.id === requestId);
    if (!request) return;
    setDeviceApprovalScopes((current) => ({
      ...current,
      [requestId]: togglePairingApprovalScope(
        request.requestedScope,
        current[requestId] ?? [],
        entry,
      ),
    }));
    setDeviceRegistryError('');
  };

  const approveDeviceRequest = async (requestId: string) => {
    const request = devicePairingRequests.find((current) => current.id === requestId);
    const approvedScope = normalizePairingScope(deviceApprovalScopes[requestId] ?? []);
    if (
      !request ||
      approvedScope.length === 0 ||
      !isPairingScopeSubset(approvedScope, request.requestedScope)
    ) {
      setDeviceRegistryError(t('settings.security.deviceApprovalRequired'));
      setDeviceApproveFor(null);
      return;
    }
    await changeDevices(
      () => api.approveDevicePairingRequest(requestId, approvedScope),
      t('settings.error.approveDeviceRequest'),
      () => {
        setDeviceApproveFor(null);
        setDeviceApprovalScopes((current) => {
          const next = { ...current };
          delete next[requestId];
          return next;
        });
      },
    );
  };

  const changeDevices = async (write: () => Promise<unknown>, error: string, done: () => void) => {
    setDeviceRegistryBusy(true);
    setDeviceRegistryError('');
    try {
      await write();
      done();
      await loadDeviceRegistry();
    } catch (cause) {
      setDeviceRegistryError(messageOf(cause, error));
    } finally {
      setDeviceRegistryBusy(false);
    }
  };

  const denyDeviceRequest = async (requestId: string) => changeDevices(
    () => api.denyDevicePairingRequest(requestId),
    t('settings.error.denyDeviceRequest'),
    () => setDeviceDenyFor(null),
  );

  const revokeDevice = async (deviceId: string) => changeDevices(
    () => api.revokeDevice(deviceId),
    t('settings.error.revokeDevice'),
    () => setDeviceRevokeFor(null),
  );

  const copyPairingCode = async () => {
    if (!pairingCode) return;
    try {
      await desktopBridge.copyText(pairingCode);
      setPairingCopied(true);
      window.setTimeout(() => setPairingCopied(false), 1500);
    } catch {
      setPairingCopied(false);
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
      setError(messageOf(cause, t('settings.error.createAgent')));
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
      setError(messageOf(cause, t('settings.error.revokeAgent')));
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
      if (!status) throw new Error(t('settings.error.gatewayNoStatus'));
      setGatewayStatus(status);
      if (status.phase === 'failed') {
        setGatewayError(status.message ?? t('settings.error.gatewayRestartFailed'));
      }
    } catch (cause) {
      setGatewayError(messageOf(cause, t('settings.error.restartGateway')));
    } finally {
      setGatewayBusy(false);
    }
  };

  const openLogs = async () => {
    setLogsError('');
    const result = await desktopBridge.openLogsDir();
    if (!result) {
      setLogsError(t('settings.error.logsDesktopOnly'));
      return;
    }
    if (!result.ok) {
      setLogsError(result.error?.message ?? t('settings.error.openLogs'));
    }
  };

  const quitApp = async () => {
    setQuitBusy(true);
    setQuitError('');
    try {
      const accepted = await desktopBridge.quitApp();
      if (!accepted) setQuitError(t('settings.error.quitDesktopOnly'));
    } catch (cause) {
      setQuitError(messageOf(cause, t('settings.error.quit')));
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
        if (active) setError(messageOf(cause, t('settings.error.loadUsers')));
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
      setError(messageOf(cause, t('settings.error.signOut')));
      setBusy(false);
    }
  };

  const createUser = async () => {
    if (!username.trim() || !password) {
      setError(t('settings.security.usersRequired'));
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
      setError(messageOf(cause, t('settings.error.createUser')));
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
      setError(messageOf(cause, t('settings.error.changePassword')));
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
      setError(messageOf(cause, t('settings.error.deleteUser')));
    } finally {
      setBusy(false);
    }
  };

  const pairingView = devicePairing ? describeDevicePairingView(devicePairing, Date.now(), t) : null;
  const diagnostics = describeDiagnostics(gatewayStatus, desktopBridge.hasNativeShell, t);

  const snapshot: SettingsPanelSnapshot = {
    user,
    hosts,
    displayHosts,
    hostCounts,
    logicalProjects,
    telemetry,
    probes,
    samplingResources,
    probeBusyId,
    busy,
    providerAuth,
    providerAuthBusy,
    providerAuthError,
    agents,
    agentName,
    agentToken,
    copied,
    revokeAgentFor,
    users,
    loadingUsers: loading,
    username,
    password,
    role,
    passwordFor,
    newPassword,
    deleteFor,
    fontPreset,
    themeMode,
    locale: getLocale(),
    attentionMuted,
    diagnostics,
    pairingView,
    pairingWarnings: pairingView ? dedupePairingWarnings(pairingView.warnings) : [],
    pairingBusy,
    devicePairingError,
    devicePairingErrorCode,
    devicePairing,
    pairingScope,
    pairingProfiles: [], // No object-level Profile listing exists in the current API.
    pairingCode,
    pairingCopied,
    devicePairingRequests,
    deviceRegistry,
    deviceRegistryBusy,
    deviceRegistryError,
    deviceApprovalScopes,
    deviceApproveFor,
    deviceDenyFor,
    deviceRevokeFor,
    remoteEntry,
    remoteEntryError,
    gatewayStatus,
    gatewayBusy,
    gatewayError,
    logsError,
    quitConfirm,
    quitBusy,
    quitError,
  };

  const actions: SettingsPanelActions = {
    sampleResources,
    toggleHost,
    probeHost,
    onAddHost,
    onImportSshConfig,
    onEditHost,
    refreshProviderAuth,
    createAgent,
    revokeAgent,
    copyToken,
    setAgentName,
    setRevokeAgentFor,
    createUser,
    signOut,
    setPasswordFor,
    setDeleteFor,
    setNewPassword,
    setUsername,
    setPassword,
    setRole,
    savePassword,
    removeUser,
    restartGateway,
    openLogs,
    quitApp,
    setQuitConfirm,
    setQuitError,
    setFontPreset: (preset) => {
      setFontPreset(preset);
      setFontPresetState(preset);
    },
    setThemeMode: (mode) => {
      setThemeMode(mode);
      setThemeModeState(mode);
    },
    setLocale,
    setAttentionMuted: (muted) => {
      saveAttentionMuted(muted);
      setAttentionMutedState(muted);
    },
    onAttentionMutedChange,
    togglePairingScope,
    createPairingIntent,
    copyPairingCode,
    toggleDeviceApprovalScope,
    setDeviceApproveFor,
    setDeviceDenyFor,
    setDeviceRevokeFor,
    approveDeviceRequest,
    denyDeviceRequest,
    revokeDevice,
    onLogicalProjectsChange,
    onProjectsImported: onProjectsImported ?? (() => {}),
    onNewSession,
    onDelegateTask,
    setServicesOpen,
    setDelegationReviewOpen,
  };

  const groupDefinition = settingsGroupDefinition(group);
  const panel =
    group === 'hosts' ? (
      <HostsPanel snapshot={snapshot} actions={actions} />
    ) : group === 'projects' ? (
      <ProjectsPanel snapshot={snapshot} actions={actions} />
    ) : group === 'general' ? (
      <GeneralPanel snapshot={snapshot} actions={actions} />
    ) : group === 'diagnostics' ? (
      <DiagnosticsPanel snapshot={snapshot} actions={actions} />
    ) : (
      <SecurityPanel snapshot={snapshot} actions={actions} />
    );

  return (
    <div className="settings-layer" role="presentation">
      <aside
        className="settings-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={t('settings.title')}
        ref={dialogRef}
        onKeyDown={onKeyDown}
      >
        <header className="settings-head">
          <h2 tabIndex={-1}>{t('settings.title')}</h2>
          <IconButton icon={X} label={t('common.action.closeSettings')} onClick={close} />
        </header>

        <div className="settings-body">
          <SettingsGroupTabs active={group} onSelect={setGroup} />
          <div className="settings-scroll">
            <div
              className="settings-panel"
              id="settings-panel"
              role="tabpanel"
              aria-label={t(groupDefinition.labelKey)}
            >
              {panel}
            </div>
            <FieldError>{error}</FieldError>
          </div>
        </div>
      </aside>
      {servicesOpen ? (
        <LazyPanel
          label={t('settings.section.webServices')}
          onClose={() => setServicesOpen(false)}
          load={() =>
            import('./ServicesDialog').then((module) => ({
              default: module.ServicesDialog,
            }))
          }
          render={(ServicesDialog) => (
            <ServicesDialog
              hosts={hosts}
              initialHostId={hosts.find((host) => host.enabled !== false)?.id ?? null}
              onClose={() => setServicesOpen(false)}
            />
          )}
        />
      ) : null}
      {delegationReviewOpen ? (
        <LazyPanel
          label={t('common.action.review')}
          onClose={() => setDelegationReviewOpen(false)}
          load={() =>
            import('./DelegationReviewDialog').then((module) => ({
              default: module.DelegationReviewDialog,
            }))
          }
          render={(DelegationReviewDialog) => (
            <DelegationReviewDialog
              hosts={hosts}
              userId={user.id}
              onClose={() => setDelegationReviewOpen(false)}
            />
          )}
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
