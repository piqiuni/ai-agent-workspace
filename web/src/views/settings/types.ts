import type {
  AgentInfo,
  DevicePairingRequest,
  DeviceRegistryResponse,
  DevicePairingDescriptor,
  Host,
  HostProviderAuthMatrix,
  HostTelemetry,
  LogicalProject,
  PairingScopeEntry,
  ProbeResult,
  RemoteEntryDescriptor,
  User,
} from '../../lib/api';
import type { GatewayStatus } from '../../lib/desktop';
import type { DiagnosticsView } from '../../lib/diagnostics';
import type { DevicePairingView } from '../../lib/devicePairing';
import type { EnvironmentDetailedCounts } from '../../lib/environmentsSummary';
import type {
  CodeDisplayPrefs,
  FontPreset,
  ThemeMode,
  ThemeSkin,
  UiFontPreset,
} from '../../lib/prefs';
import type { Locale } from '../../i18n/types';

export type AgentToken = { name: string; token: string } | null;

/**
 * A read-only snapshot of everything a group panel may display. Temporary
 * edit/confirm state stays in SettingsDrawer; panels never own it.
 */
export interface SettingsPanelSnapshot {
  user: User;
  hosts: Host[];
  displayHosts: Host[];
  hostCounts: EnvironmentDetailedCounts;
  logicalProjects: LogicalProject[];
  telemetry: Record<string, HostTelemetry | null>;
  probes: Record<string, ProbeResult>;
  samplingResources: boolean;
  probeBusyId: string | null;
  busy: boolean;
  providerAuth: HostProviderAuthMatrix | null;
  providerAuthBusy: boolean;
  providerAuthBusyTarget: string | null;
  providerAuthFeedback: string;
  providerAuthError: string;
  agents: AgentInfo[];
  agentName: string;
  agentToken: AgentToken;
  copied: boolean;
  revokeAgentFor: string | null;
  users: User[];
  loadingUsers: boolean;
  username: string;
  password: string;
  role: string;
  passwordFor: string | null;
  newPassword: string;
  deleteFor: string | null;
  fontPreset: FontPreset;
  uiFontSize: number;
  uiFont: UiFontPreset;
  customUiFont: string;
  codeDisplay: CodeDisplayPrefs;
  themeMode: ThemeMode;
  themeSkin: ThemeSkin;
  locale: Locale;
  attentionMuted: boolean;
  diagnostics: DiagnosticsView;
  pairingView: DevicePairingView | null;
  pairingWarnings: readonly string[];
  pairingBusy: boolean;
  devicePairingError: string;
  devicePairingErrorCode: string;
  devicePairing: DevicePairingDescriptor | null;
  pairingScope: readonly PairingScopeEntry[];
  pairingProfiles: readonly string[];
  pairingCode: string;
  pairingCopied: boolean;
  devicePairingRequests: DevicePairingRequest[];
  deviceRegistry: DeviceRegistryResponse | null;
  deviceRegistryBusy: boolean;
  deviceRegistryError: string;
  deviceApprovalScopes: Record<string, PairingScopeEntry[]>;
  deviceApproveFor: string | null;
  deviceDenyFor: string | null;
  deviceRevokeFor: string | null;
  remoteEntry: RemoteEntryDescriptor | null;
  remoteEntryError: string;
  gatewayStatus: GatewayStatus | null;
  gatewayBusy: boolean;
  gatewayError: string;
  logsError: string;
  quitConfirm: boolean;
  quitBusy: boolean;
  quitError: string;
}

/** Callbacks handed to panels. They mutate parent state, never panel state. */
export interface SettingsPanelActions {
  sampleResources: () => void;
  toggleHost: (base: Host, host: Host) => void;
  probeHost: (base: Host, host: Host) => void;
  onAddHost: () => void;
  onImportSshConfig: () => void;
  onEditHost: (host: Host) => void;
  refreshProviderAuth: (hostIds?: string[]) => void;
  createAgent: () => void;
  revokeAgent: (id: string) => void;
  copyToken: () => void;
  setAgentName: (name: string) => void;
  setRevokeAgentFor: (id: string | null) => void;
  createUser: () => void;
  signOut: () => void;
  setPasswordFor: (id: string | null) => void;
  setDeleteFor: (id: string | null) => void;
  setNewPassword: (value: string) => void;
  setUsername: (value: string) => void;
  setPassword: (value: string) => void;
  setRole: (value: string) => void;
  savePassword: () => void;
  removeUser: () => void;
  restartGateway: () => void;
  openLogs: () => void;
  quitApp: () => void;
  setQuitConfirm: (confirm: boolean) => void;
  setQuitError: (value: string) => void;
  setFontPreset: (preset: FontPreset) => void;
  setUiFontSize: (sizePx: number) => void;
  setUiFont: (preset: UiFontPreset, customStack?: string) => void;
  setCodeDisplay: (patch: Partial<CodeDisplayPrefs>) => void;
  setThemeMode: (mode: ThemeMode) => void;
  setThemeSkin: (skin: ThemeSkin) => void;
  resetAppearance: () => void;
  setLocale: (locale: Locale) => void;
  setAttentionMuted: (muted: boolean) => void;
  onAttentionMutedChange: (muted: boolean) => void;
  togglePairingScope: (entry: PairingScopeEntry) => void;
  createPairingIntent: (requestedScope: readonly PairingScopeEntry[]) => void;
  copyPairingCode: () => void;
  toggleDeviceApprovalScope: (
    requestId: string,
    entry: PairingScopeEntry,
  ) => void;
  setDeviceApproveFor: (requestId: string | null) => void;
  setDeviceDenyFor: (requestId: string | null) => void;
  setDeviceRevokeFor: (deviceId: string | null) => void;
  approveDeviceRequest: (requestId: string) => void;
  denyDeviceRequest: (requestId: string) => void;
  revokeDevice: (deviceId: string) => void;
  onLogicalProjectsChange: (projects: LogicalProject[]) => void;
  onProjectsImported: () => void;
  onNewSession: (projectId: string) => void;
  onDelegateTask: () => void;
  setServicesOpen: (open: boolean) => void;
  setDelegationReviewOpen: (open: boolean) => void;
}

export interface SettingsPanelProps {
  snapshot: SettingsPanelSnapshot;
  actions: SettingsPanelActions;
}
