// Barrel for the domain modules under ./api. Kept so existing `./api`
// consumers do not need to change their imports.
export * from './api/types';
export type {
  AgentMessageEvent,
  AgentMessageEventsResponse,
  AgentMessageMode,
  AgentMessageRecord,
  AgentMessageTargetCandidate,
  AgentMessageTargetIdentity,
  AgentMessageTargetsResponse,
  AgentTurnSettlementState,
  SubmitAgentMessageInput,
} from './api/agentMessages';
export type {
  TaskWorkspace,
  TaskWorkspaceSession,
  TaskWorkspacesResponse,
  TaskWorkspaceResponse,
  CreateTaskWorkspaceInput,
  UpdateTaskWorkspaceInput,
  UpdateTaskWorkspaceSessionInput,
  OpenFolderResponse,
} from './api/taskWorkspaces';
export type {
  TaskAvailability,
  TaskItem,
  TaskKind,
  TaskListQuery,
  TaskOperation,
  TaskOperationsResponse,
  TaskOperationOutcome,
  TaskSourceFreshness,
  TaskState,
  TasksResponse,
} from './api/tasks';
export type {
  GitChangedFile,
  GitCommitResponse,
  GitCommitSuggestionResponse,
  GitDiffResponse,
  GitDiffScope,
  GitFileDiff,
  GitPushResponse,
  GitStatusResponse,
  GitWorktreeEntry,
  GitWorktreePruneResponse,
  GitWorktreeRemoveResponse,
  GitWorktreeResponse,
  GitWorktreeSettings,
  GitWorktreesListResponse,
} from './api/git';
export type {
  DiscoveredMcpEntry,
  DiscoveredSkillEntry,
  HostSlashCommandsResponse,
  SlashCommandItem,
  SlashCommandSource,
} from './api/providers';
export type { HubClient, HubClientOptions } from './api/core';
export type {
  CrossAgentHandoffInput,
  CrossAgentHandoffResponse,
  TurnLinkRecord,
  TurnLinkSegment,
  TurnLinksResponse,
  UnifiedTurnLinkResponse,
} from './api/handoff';
export type {
  AgyAccountQuotaBucket,
  AgyAccountSummary,
  AgyAccountsOverview,
  AgyQuotaGroupId,
  AgyQuotaGroupSummary,
  AgyRelayStatus,
  AutoSwitchConfigDto,
  AutoSwitchLogEntry,
  AutoSwitchStatus,
  AutoSwitchView,
  CodexAccountSummary,
  CodexAccountsOverview,
  CodexRateLimitsSummary,
  CreateRelayStationInput,
  LocalCliCandidateDto,
  LocalCliDiscoveryResponse,
  LocalCliNonImportableReason,
  LocalCliSourceType,
  ProviderAccountsSnapshot,
  RelayImportSourceSummary,
  RelayNetworkClass,
  RelayScopeId,
  RelayStationAdapter,
  RelayStationKind,
  RelayStationsListResponse,
  RelayStationSummary,
  RelayTargetId,
  UpdateRelayStationInput,
} from './api/providerAccounts';
export type {
  SovrelRelayConfigResponse,
  SovrelRelayConfigUpdateInput,
  SovrelRelayTestResponse,
} from './api/githubAuth';
export type {
  AutomationActionKind,
  AutomationApprovalRecord,
  AutomationBrowserTab,
  AutomationDesktopScreen,
  AutomationDesktopStatus,
  AutomationDesktopWindow,
  AutomationMentionKind,
  AutomationMentionRequest,
  AutomationPolicy,
  AutomationPolicyUpdate,
  AutomationResolvedContextItem,
  AutomationStatusResponse,
  DesktopBridgeMode,
} from './api/automation';
export {
  ApiError,
  configureHubClient,
  createHubClient,
  fetchHubStream,
} from './api/core';
export { agyStreamPath, streamPath } from './api/streams';
export { sideChatStreamPath } from './api/sessions';
export { codexTerminalSocketUrl } from './api/terminal';
export { mediaUrlOf } from './api/media';

import { authApi } from './api/auth';
import { agentMessagesApi } from './api/agentMessages';
import { checkpointsApi } from './api/checkpoints';
import { providerAccountsApi } from './api/providerAccounts';
import { githubAuthApi } from './api/githubAuth';
import { gitApi } from './api/git';
import { delegationsApi } from './api/delegations';
import { handoffApi } from './api/handoff';
import { hostsApi } from './api/hosts';
import { mediaApi } from './api/media';
import { memoryApi } from './api/memory';
import { pluginsApi } from './api/plugins';
import { pmApi } from './api/pm';
import { projectsApi } from './api/projects';
export type {
  HostMetadataInstructions,
  ProtectedBoundaryDescriptor,
  ToolPolicyEvaluation,
  ToolPolicyResponse,
  ToolPreapprovalPolicy,
  ToolPreapprovalRule,
} from './api/toolPolicy';
import { providersApi } from './api/providers';
import { toolPolicyApi } from './api/toolPolicy';
import { quickWindowApi } from './api/quickWindow';
import { schedulesApi } from './api/schedules';
import { servicesApi } from './api/services';
import { sessionsApi } from './api/sessions';
import { storageApi } from './api/storage';
import { tasksApi } from './api/tasks';
import { taskWorkspacesApi } from './api/taskWorkspaces';
import { terminalApi } from './api/terminal';
import { usageApi } from './api/usage';
import { vaultApi } from './api/vault';
import { voiceApi } from './api/voice';
import { imageStudioApi } from './api/imageStudio';
import { automationApi } from './api/automation';
import { workersApi } from './api/workers';

type DevicesApi = typeof import('./api/devices').devicesApi;
type McpSkillsApi = typeof import('./api/mcpSkills').mcpSkillsApi;
type McpTokensApi = typeof import('./api/mcpTokens').mcpTokensApi;
type ProfilesApi = typeof import('./api/profiles').profilesApi;
export type {
  CreateExternalMcpTokenInput,
  CreateExternalMcpTokenResponse,
  ExternalMcpScope,
  ExternalMcpTokenStatus,
  ExternalMcpTokensListResponse,
  ExternalMcpTokenView,
  UpdateExternalMcpTokenInput,
} from './api/mcpTokens';

// Device pairing is settings-only. Keep the public barrel stable while loading
// its endpoints and implementation only when the lazy settings UI calls them.
const loadDevicesApi = async (): Promise<DevicesApi> =>
  (await import('./api/devices')).devicesApi;

const loadMcpSkillsApi = async (): Promise<McpSkillsApi> =>
  (await import('./api/mcpSkills')).mcpSkillsApi;

const loadMcpTokensApi = async (): Promise<McpTokensApi> =>
  (await import('./api/mcpTokens')).mcpTokensApi;

const loadProfilesApi = async (): Promise<ProfilesApi> =>
  (await import('./api/profiles')).profilesApi;

const lazyDevicesApi: DevicesApi = {
  devicePairing: (...args) =>
    loadDevicesApi().then((devices) => devices.devicePairing(...args)),
  createDevicePairingIntent: (...args) =>
    loadDevicesApi().then((devices) => devices.createDevicePairingIntent(...args)),
  cancelDevicePairingIntent: (...args) =>
    loadDevicesApi().then((devices) => devices.cancelDevicePairingIntent(...args)),
  devicePairingRequests: (...args) =>
    loadDevicesApi().then((devices) => devices.devicePairingRequests(...args)),
  approveDevicePairingRequest: (...args) =>
    loadDevicesApi().then((devices) => devices.approveDevicePairingRequest(...args)),
  denyDevicePairingRequest: (...args) =>
    loadDevicesApi().then((devices) => devices.denyDevicePairingRequest(...args)),
  devices: (...args) =>
    loadDevicesApi().then((devices) => devices.devices(...args)),
  revokeDevice: (...args) =>
    loadDevicesApi().then((devices) => devices.revokeDevice(...args)),
};

const lazyProfilesApi: ProfilesApi = {
  profiles: (...args) =>
    loadProfilesApi().then((profiles) => profiles.profiles(...args)),
  profile: (...args) =>
    loadProfilesApi().then((profiles) => profiles.profile(...args)),
  createProfile: (...args) =>
    loadProfilesApi().then((profiles) => profiles.createProfile(...args)),
  updateProfile: (...args) =>
    loadProfilesApi().then((profiles) => profiles.updateProfile(...args)),
  deleteProfile: (...args) =>
    loadProfilesApi().then((profiles) => profiles.deleteProfile(...args)),
  bindProfileHost: (...args) =>
    loadProfilesApi().then((profiles) => profiles.bindProfileHost(...args)),
  unbindProfileHost: (...args) =>
    loadProfilesApi().then((profiles) => profiles.unbindProfileHost(...args)),
  profileTargets: (...args) =>
    loadProfilesApi().then((profiles) => profiles.profileTargets(...args)),
  applyProfile: (...args) =>
    loadProfilesApi().then((profiles) => profiles.applyProfile(...args)),
  syncProfile: (...args) =>
    loadProfilesApi().then((profiles) => profiles.syncProfile(...args)),
  cliConfig: (...args) =>
    loadProfilesApi().then((profiles) => profiles.cliConfig(...args)),
  previewCliConfig: (...args) =>
    loadProfilesApi().then((profiles) => profiles.previewCliConfig(...args)),
  applyCliConfig: (...args) =>
    loadProfilesApi().then((profiles) => profiles.applyCliConfig(...args)),
  cliConfigBackups: (...args) =>
    loadProfilesApi().then((profiles) => profiles.cliConfigBackups(...args)),
  rollbackCliConfig: (...args) =>
    loadProfilesApi().then((profiles) => profiles.rollbackCliConfig(...args)),
  applyProfileNative: (...args) =>
    loadProfilesApi().then((profiles) => profiles.applyProfileNative(...args)),
  syncProfileNative: (...args) =>
    loadProfilesApi().then((profiles) => profiles.syncProfileNative(...args)),
  secretBundles: (...args) =>
    loadProfilesApi().then((profiles) => profiles.secretBundles(...args)),
  secretBundle: (...args) =>
    loadProfilesApi().then((profiles) => profiles.secretBundle(...args)),
};

const lazyMcpSkillsApi: McpSkillsApi = {
  mcpServers: (...args) =>
    loadMcpSkillsApi().then((mcpSkills) => mcpSkills.mcpServers(...args)),
  upsertMcpServer: (...args) =>
    loadMcpSkillsApi().then((mcpSkills) => mcpSkills.upsertMcpServer(...args)),
  deleteMcpServer: (...args) =>
    loadMcpSkillsApi().then((mcpSkills) => mcpSkills.deleteMcpServer(...args)),
  skills: (...args) =>
    loadMcpSkillsApi().then((mcpSkills) => mcpSkills.skills(...args)),
  skill: (...args) =>
    loadMcpSkillsApi().then((mcpSkills) => mcpSkills.skill(...args)),
  upsertSkill: (...args) =>
    loadMcpSkillsApi().then((mcpSkills) => mcpSkills.upsertSkill(...args)),
  deleteSkill: (...args) =>
    loadMcpSkillsApi().then((mcpSkills) => mcpSkills.deleteSkill(...args)),
};

const lazyMcpTokensApi: McpTokensApi = {
  listMcpTokens: (...args) =>
    loadMcpTokensApi().then((tokens) => tokens.listMcpTokens(...args)),
  createMcpToken: (...args) =>
    loadMcpTokensApi().then((tokens) => tokens.createMcpToken(...args)),
  updateMcpToken: (...args) =>
    loadMcpTokensApi().then((tokens) => tokens.updateMcpToken(...args)),
  revokeMcpToken: (...args) =>
    loadMcpTokensApi().then((tokens) => tokens.revokeMcpToken(...args)),
  deleteMcpToken: (...args) =>
    loadMcpTokensApi().then((tokens) => tokens.deleteMcpToken(...args)),
};

export const api = {
  ...authApi,
  agentMessages: agentMessagesApi,
  ...checkpointsApi,
  ...githubAuthApi,
  ...gitApi,
  ...lazyDevicesApi,
  ...lazyMcpSkillsApi,
  ...lazyMcpTokensApi,
  ...lazyProfilesApi,
  ...delegationsApi,
  ...handoffApi,
  ...hostsApi,
  ...providersApi,
  ...toolPolicyApi,
  ...quickWindowApi,
  ...schedulesApi,
  ...servicesApi,
  ...sessionsApi,
  ...storageApi,
  ...tasksApi,
  ...taskWorkspacesApi,
  ...pmApi,
  ...projectsApi,
  ...memoryApi,
  ...pluginsApi,
  ...providerAccountsApi,
  ...terminalApi,
  ...usageApi,
  ...vaultApi,
  ...voiceApi,
  ...imageStudioApi,
  ...automationApi,
  ...workersApi,
  ...mediaApi,
};
