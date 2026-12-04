import { useState } from 'react';
import { X } from 'lucide-react';
import type { Host, LogicalProject, User } from '../lib/api';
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
import { useSettingsHosts } from './settings/drawer/useSettingsHosts';
import { useSettingsDevices } from './settings/drawer/useSettingsDevices';
import { useSettingsAccounts } from './settings/drawer/useSettingsAccounts';
import { useSettingsGateway } from './settings/drawer/useSettingsGateway';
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [fontPreset, setFontPresetState] = useState(() => loadFontPreset());
  const [themeMode, setThemeModeState] = useState(() => loadThemeMode());
  const [attentionMuted, setAttentionMutedState] = useState(() => loadAttentionMuted());
  const [servicesOpen, setServicesOpen] = useState(false);
  const [delegationReviewOpen, setDelegationReviewOpen] = useState(false);
  const { dialogRef, close, onKeyDown } = useDialogFocus(onClose, '.settings-head h2');

  const hostsState = useSettingsHosts({
    hosts,
    onSetHostEnabled,
    setBusy,
    setError,
    t,
  });
  const devicesState = useSettingsDevices({ admin, t });
  const accountsState = useSettingsAccounts({
    admin,
    onSignedOut,
    setBusy,
    setError,
    t,
  });
  const gatewayState = useSettingsGateway({ t });

  const snapshot: SettingsPanelSnapshot = {
    user,
    hosts,
    displayHosts: hostsState.displayHosts,
    hostCounts: hostsState.hostCounts,
    logicalProjects,
    telemetry: hostsState.telemetry,
    probes: hostsState.probes,
    samplingResources: hostsState.samplingResources,
    probeBusyId: hostsState.probeBusyId,
    busy,
    providerAuth: hostsState.providerAuth,
    providerAuthBusy: hostsState.providerAuthBusy,
    providerAuthError: hostsState.providerAuthError,
    agents: accountsState.agents,
    agentName: accountsState.agentName,
    agentToken: accountsState.agentToken,
    copied: accountsState.copied,
    revokeAgentFor: accountsState.revokeAgentFor,
    users: accountsState.users,
    loadingUsers: accountsState.loadingUsers,
    username: accountsState.username,
    password: accountsState.password,
    role: accountsState.role,
    passwordFor: accountsState.passwordFor,
    newPassword: accountsState.newPassword,
    deleteFor: accountsState.deleteFor,
    fontPreset,
    themeMode,
    locale: getLocale(),
    attentionMuted,
    diagnostics: gatewayState.diagnostics,
    pairingView: devicesState.pairingView,
    pairingWarnings: devicesState.pairingWarnings,
    pairingBusy: devicesState.pairingBusy,
    devicePairingError: devicesState.devicePairingError,
    devicePairingErrorCode: devicesState.devicePairingErrorCode,
    devicePairing: devicesState.devicePairing,
    pairingScope: devicesState.pairingScope,
    pairingProfiles: [], // No object-level Profile listing exists in the current API.
    pairingCode: devicesState.pairingCode,
    pairingCopied: devicesState.pairingCopied,
    devicePairingRequests: devicesState.devicePairingRequests,
    deviceRegistry: devicesState.deviceRegistry,
    deviceRegistryBusy: devicesState.deviceRegistryBusy,
    deviceRegistryError: devicesState.deviceRegistryError,
    deviceApprovalScopes: devicesState.deviceApprovalScopes,
    deviceApproveFor: devicesState.deviceApproveFor,
    deviceDenyFor: devicesState.deviceDenyFor,
    deviceRevokeFor: devicesState.deviceRevokeFor,
    remoteEntry: devicesState.remoteEntry,
    remoteEntryError: devicesState.remoteEntryError,
    gatewayStatus: gatewayState.gatewayStatus,
    gatewayBusy: gatewayState.gatewayBusy,
    gatewayError: gatewayState.gatewayError,
    logsError: gatewayState.logsError,
    quitConfirm: gatewayState.quitConfirm,
    quitBusy: gatewayState.quitBusy,
    quitError: gatewayState.quitError,
  };

  const actions: SettingsPanelActions = {
    sampleResources: hostsState.sampleResources,
    toggleHost: hostsState.toggleHost,
    probeHost: hostsState.probeHost,
    onAddHost,
    onImportSshConfig,
    onEditHost,
    refreshProviderAuth: hostsState.refreshProviderAuth,
    createAgent: accountsState.createAgent,
    revokeAgent: accountsState.revokeAgent,
    copyToken: accountsState.copyToken,
    setAgentName: accountsState.setAgentName,
    setRevokeAgentFor: accountsState.setRevokeAgentFor,
    createUser: accountsState.createUser,
    signOut: accountsState.signOut,
    setPasswordFor: accountsState.setPasswordFor,
    setDeleteFor: accountsState.setDeleteFor,
    setNewPassword: accountsState.setNewPassword,
    setUsername: accountsState.setUsername,
    setPassword: accountsState.setPassword,
    setRole: accountsState.setRole,
    savePassword: accountsState.savePassword,
    removeUser: accountsState.removeUser,
    restartGateway: gatewayState.restartGateway,
    openLogs: gatewayState.openLogs,
    quitApp: gatewayState.quitApp,
    setQuitConfirm: gatewayState.setQuitConfirm,
    setQuitError: gatewayState.setQuitError,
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
    togglePairingScope: devicesState.togglePairingScope,
    createPairingIntent: devicesState.createPairingIntent,
    copyPairingCode: devicesState.copyPairingCode,
    toggleDeviceApprovalScope: devicesState.toggleDeviceApprovalScope,
    setDeviceApproveFor: devicesState.setDeviceApproveFor,
    setDeviceDenyFor: devicesState.setDeviceDenyFor,
    setDeviceRevokeFor: devicesState.setDeviceRevokeFor,
    approveDeviceRequest: devicesState.approveDeviceRequest,
    denyDeviceRequest: devicesState.denyDeviceRequest,
    revokeDevice: devicesState.revokeDevice,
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
