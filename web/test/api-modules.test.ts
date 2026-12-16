import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ApiError,
  api,
  agyStreamPath,
  codexTerminalSocketUrl,
  configureHubClient,
  createHubClient,
  fetchHubStream,
  mediaUrlOf,
  streamPath,
} from '../src/lib/api';
import type {
  AgySwarmSnapshot,
  AgySwarmSummary,
  CheckpointDiffFile,
  CheckpointDiffResponse,
  CheckpointKind,
  CheckpointRestoreResponse,
  ClaudeModeSettingsResponse,
  ClaudeResumeMode,
  CodexSessionActionKind,
  CodexSessionActionResponse,
  CrossAgentHandoffInput,
  CrossAgentHandoffResponse,
  DelegationPlanRecord,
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
  GitHubAuthConfigUpdateRequest,
  GitHubAuthConfigUpdateResponse,
  GitHubAuthStatusResponse,
  GitHubDevicePollResponse,
  GitHubDeviceStartResponse,
  GitHubLinkedAccount,
  GitHubOAuthStartResponse,
  Host,
  HostConfigInventory,
  PaseoImportResult,
  McpListResponse,
  McpServerView,
  MemoryIndexResponse,
  OwnerSecretBundleSummary,
  SkillDetail,
  SkillsListResponse,
  SkillSummary,
  PluginCatalogEntry,
  PluginDeleteResponse,
  PluginInstallRequest,
  PluginInstallResponse,
  PluginManifestSummary,
  PluginsDiscoveryResponse,
  PluginValidateResponse,
  PluginValidationIssue,
  CollabTimelineEntry,
  CollabTimelineResponse,
  OwnerFileConflict,
  PhaseSummary,
  PmBootstrapFileEntry,
  PmBootstrapResult,
  PmCapabilities,
  PmDocEntry,
  PmMode,
  PmPromoteItemPlan,
  PmPromoteResult,
  PmSnapshotResult,
  PmStartWorkResult,
  ProfileV1,
  ProjectPmConfig,
  ProjectPmConfigPatch,
  ProviderCapabilityDescriptor,
  QuickWindowHistoryItem,
  QuickWindowMode,
  QuickWindowProjectRef,
  QuickWindowReopenBehavior,
  QuickWindowSettings,
  CreateQuickWindowSessionInput,
  CreateQuickWindowSessionResponse,
  ScheduleKind,
  ScheduledTaskRecord,
  ScheduledTaskRunRecord,
  ScheduledTaskRunStatus,
  ScheduledTaskRunTrigger,
  ScheduledTaskSource,
  CreateScheduledTaskRequest,
  UpdateScheduledTaskRequest,
  CodexAutomationCandidate,
  CodexAutomationsDiscoveryResponse,
  ImportCodexAutomationsResponse,
  TriggerScheduleResponse,
  RemoteEntryDescriptor,
  SessionSummary,
  StorageAgentId,
  StorageCategoryEntry,
  AgentStorageBucket,
  DeviceStorageReport,
  StorageCleanupItemResult,
  DeviceStorageCleanupResponse,
  TaskWorkspace,
  TaskWorkspaceSession,
  TaskWorkspacesResponse,
  TaskWorkspaceResponse,
  CreateTaskWorkspaceInput,
  DiscoveredMcpEntry,
  DiscoveredSkillEntry,
  HostSlashCommandsResponse,
  SlashCommandItem,
  SlashCommandSource,
  UpdateTaskWorkspaceInput,
  UpdateTaskWorkspaceSessionInput,
  OpenFolderResponse,
  TurnCheckpointSummary,
  TurnCheckpointsResponse,
  TurnLinkRecord,
  TurnLinkSegment,
  TurnLinksResponse,
  UnifiedTurnLinkResponse,
  UsageHostsResponse,
  UsageOverviewResponse,
  UsageSessionDetailResponse,
  UsageSessionsResponse,
  UsageSettingsResponse,
  UsageSpeedSnapshot,
  UsageSyncResponse,
  VaultBundleV1,
  VaultExportResponse,
  VaultPreviewResponse,
  VaultRestoreReport,
  VaultRestoreRequest,
  VoiceBackend,
  VoiceCliProbeResult,
  VoiceSettingsPublic,
  VoiceSettingsUpdateRequest,
  VoiceTranscribeRequest,
  VoiceTranscribeResponse,
  Workspace,
} from '../src/lib/api';
import { authApi } from '../src/lib/api/auth';
import { checkpointsApi } from '../src/lib/api/checkpoints';
import { githubAuthApi } from '../src/lib/api/githubAuth';
import { gitApi } from '../src/lib/api/git';
import { devicesApi } from '../src/lib/api/devices';
import { delegationsApi } from '../src/lib/api/delegations';
import { handoffApi } from '../src/lib/api/handoff';
import { hostsApi } from '../src/lib/api/hosts';
import { mcpSkillsApi } from '../src/lib/api/mcpSkills';
import { mediaApi } from '../src/lib/api/media';
import { memoryApi } from '../src/lib/api/memory';
import { pluginsApi } from '../src/lib/api/plugins';
import { pmApi } from '../src/lib/api/pm';
import { profilesApi } from '../src/lib/api/profiles';
import { projectsApi } from '../src/lib/api/projects';
import { providerAccountsApi } from '../src/lib/api/providerAccounts';
import { providersApi } from '../src/lib/api/providers';
import { quickWindowApi } from '../src/lib/api/quickWindow';
import { schedulesApi } from '../src/lib/api/schedules';
import { servicesApi } from '../src/lib/api/services';
import { sessionsApi } from '../src/lib/api/sessions';
import { storageApi } from '../src/lib/api/storage';
import { tasksApi } from '../src/lib/api/tasks';
import { taskWorkspacesApi } from '../src/lib/api/taskWorkspaces';
import { terminalApi } from '../src/lib/api/terminal';
import { usageApi } from '../src/lib/api/usage';
import { vaultApi } from '../src/lib/api/vault';
import { voiceApi } from '../src/lib/api/voice';
import { workersApi } from '../src/lib/api/workers';

const EXPECTED_METHODS = [
  'me', 'remoteEntry', 'devicePairing', 'createDevicePairingIntent', 'setupStatus',
  'listTurnCheckpoints', 'diffTurnCheckpoint', 'restoreTurnCheckpoint', 'runCodexSessionAction',
  'devicePairingRequests', 'approveDevicePairingRequest', 'denyDevicePairingRequest', 'devices', 'revokeDevice',
  'profiles', 'profile', 'createProfile', 'updateProfile', 'deleteProfile',
  'bindProfileHost', 'unbindProfileHost', 'secretBundles', 'secretBundle',
  'setup', 'login', 'logout', 'users', 'agents', 'createAgent', 'deleteAgent',
  'createUser', 'deleteUser', 'setUserPassword',
  'githubAuthStatus', 'updateGitHubAuthConfig', 'startGitHubDeviceFlow',
  'pollGitHubDeviceFlow', 'unlinkGitHubAccount', 'startGitHubOAuth', 'changeOwnPassword',
  'gitStatus', 'gitDiff', 'gitSuggestCommitMessage', 'gitCommit', 'gitPush', 'gitCreateWorktree',
  'gitWorktreeSettings', 'updateGitWorktreeSettings', 'gitWorktrees', 'gitRemoveWorktree', 'gitPruneWorktrees',
  'delegations', 'delegationReviews', 'delegationReviewController',
  'advanceDelegationReviewController', 'cancelDelegationReviewController',
  'aggregateDelegationReviewController', 'createDelegation', 'createDelegationBatch', 'delegation', 'delegationExecution',
  'delegationApplyPreflight',
  'delegationRuntime', 'cancelDelegationRuntime', 'delegationQueue', 'delegationSchedule',
  'prepareDelegationScheduleIntents', 'confirmDelegationScheduleIntents',
  'delegationDispatchIntent', 'createDelegationDispatchIntent',
  'confirmDelegationDispatchIntent', 'cancelDelegationDispatchIntent',
  'hosts', 'ensureLocalHost', 'hostEvents', 'createHost', 'updateHost',
  'deleteHost', 'probeHost', 'hostTelemetry', 'hostConfigInventory',
  'hostProviderAuth', 'refreshHostProviderAuth', 'importPaseoHost',
  'hostRecommendations', 'providerCapabilities', 'probeProvider', 'claudeModeSettings', 'updateClaudeModeSettings', 'slashCommands', 'sshConfigHosts',
  'mcpServers', 'upsertMcpServer', 'deleteMcpServer',
  'skills', 'skill', 'upsertSkill', 'deleteSkill',
  'services', 'serviceStatus', 'createService', 'deleteService',
  'listTasks', 'taskOperations', 'sessionFailures', 'sessionActivity', 'sessions', 'indexedSessions',
  'taskWorkspaces', 'createTaskWorkspace', 'updateTaskWorkspace', 'deleteTaskWorkspace',
  'updateTaskWorkspaceSession', 'openTaskWorkspaceFolder', 'openHostFolder',
  'taskWorkspaceGitContext', 'changeTaskWorkspaceWorktree',
  'hostStorage', 'cleanupHostStorage',
  'mentionIndex', 'resolveMention', 'updateSessionState', 'agyConversations',
  'agySession', 'agySend', 'agyInterrupt', 'agySetConfig', 'getAgySwarm', 'session', 'models', 'createSession',
  'forkPreview', 'createConversationFork', 'conversationFork', 'sendMessage',
  'turnLinks', 'handoffTurn',
  'interrupt', 'decideApproval', 'requests',
  'projects', 'logicalProjects', 'workspaces', 'createProject', 'updateProject',
  'deleteProject', 'importProjects', 'createWorkspace', 'updateWorkspace', 'verifyWorkspace',
  'deleteWorkspace',
  'workspaceMemory', 'memoryIndex', 'workspaceMemoryDiffIntent', 'workspaceMemoryApply',
  'workspaceMemoryEntryStaleIntent', 'workspaceMemoryEntryStaleApply',
  'userMemoryIndex', 'userMemoryIndexDiffIntent', 'userMemoryIndexApply',
  'userMemoryIndexHistory', 'userMemoryIndexRollback',
  'plugins', 'validatePlugin', 'installPlugin', 'uninstallPlugin', 'collabTimeline',
  'pluginControl', 'pluginControlPreferences', 'pluginCreationPrompt',
  'previewPluginInstall', 'installPluginFromControl', 'setPluginEnabled',
  'files', 'listHostFiles', 'fileText', 'mountMedia', 'revealLocalFile', 'openLocalFileDefault', 'legacyFileText', 'uploadMedia',
  'exec', 'reconcileCodexInput', 'startCodexTerminal', 'stopCodexTerminal',
  'startClaudeTerminal', 'stopClaudeTerminal',
  'usageSpeed', 'usageOverview', 'usageHosts', 'usageSessions', 'usageSessionDetail',
  'usageSync', 'usageSettings', 'updateUsageSettings', 'refreshUsagePricing',
  'exportVault', 'previewVaultRestore', 'restoreVault',
  'voiceSettings', 'updateVoiceSettings', 'probeVoiceCli', 'transcribeVoice',
  'workers', 'worker', 'startWorker', 'workerLog', 'cancelWorker', 'reinjectWorkerSummary',
  'cleanupWorkerWorktree', 'workerDiff', 'createWorkerReview', 'workerReview',
  'confirmWorkerReview', 'abandonWorkerReview', 'createWorkerReviewCandidate',
  'runWorkerCheck', 'workerSupervisor',
  'setWorkerSupervisor',
  'providerAccounts', 'switchAgyAccount', 'refreshAgyQuotas', 'snapshotCurrentAgyAccount', 'deleteAgyAccount',
  'snapshotCurrentCodexAccount', 'addCodexApiKeyAccount', 'switchCodexAccount', 'renameCodexAccount', 'deleteCodexAccount',
  'updateAutoSwitchConfig', 'checkAutoSwitchNow',
  'schedules', 'createSchedule', 'updateSchedule', 'deleteSchedule', 'runScheduleNow', 'scheduleRuns', 'codexAutomations', 'importCodexAutomations',
  'quickWindowSettings', 'updateQuickWindowSettings', 'createQuickWindowSession',
  'quickWindowHistory', 'promoteQuickWindowHistory', 'deleteQuickWindowHistory', 'pruneQuickWindowHistory',
  'pmConfig', 'updatePmConfig', 'pmCapabilities', 'pmBoard', 'pmPhases', 'pmDocs', 'pmDocContent', 'pmRuns', 'pmRun',
  'pmOpenDocumentIndex', 'pmCloseDocumentIndex',
  'projectDefinitionSelection', 'previewProjectDefinitionSource', 'confirmProjectDefinitionSource',
  'createPmItem', 'getPmItem', 'updatePmItem', 'appendPmComment', 'pmWaveCheck', 'pmBootstrap',
  'pmSyncSkills', 'pmPrepareIntake', 'pmStartWork', 'pmPromoteToGitHub', 'pmExportSnapshot',
];

const MODULES = {
  auth: authApi,
  checkpoints: checkpointsApi,
  githubAuth: githubAuthApi,
  git: gitApi,
  devices: devicesApi,
  delegations: delegationsApi,
  handoff: handoffApi,
  hosts: hostsApi,
  mcpSkills: mcpSkillsApi,
  media: mediaApi,
  memory: memoryApi,
  plugins: pluginsApi,
  pm: pmApi,
  profiles: profilesApi,
  projects: projectsApi,
  providerAccounts: providerAccountsApi,
  providers: providersApi,
  quickWindow: quickWindowApi,
  schedules: schedulesApi,
  services: servicesApi,
  sessions: sessionsApi,
  storage: storageApi,
  tasks: tasksApi,
  taskWorkspaces: taskWorkspacesApi,
  terminal: terminalApi,
  usage: usageApi,
  vault: vaultApi,
  voice: voiceApi,
  workers: workersApi,
};

test('barrel composes every domain module without duplicate methods', () => {
  const seen = new Map<string, string>();
  for (const [module, methods] of Object.entries(MODULES)) {
    for (const key of Object.keys(methods)) {
      const owner = seen.get(key);
      assert.equal(owner, undefined, `${key} is exported by both ${owner} and ${module}`);
      seen.set(key, module);
    }
  }

  assert.deepEqual(Object.keys(api).sort(), [...seen.keys()].sort());
  assert.deepEqual(Object.keys(api).sort(), [...EXPECTED_METHODS].sort());
  for (const method of EXPECTED_METHODS) {
    assert.equal(typeof (api as Record<string, unknown>)[method], 'function', `${method} missing`);
  }
});

test('barrel keeps the hub client, errors, and stream URL helpers', () => {
  for (const helper of [
    configureHubClient,
    createHubClient,
    fetchHubStream,
    agyStreamPath,
    codexTerminalSocketUrl,
    mediaUrlOf,
    streamPath,
  ]) {
    assert.equal(typeof helper, 'function');
  }
  assert.equal(ApiError.name, 'ApiError');
  assert.equal(new ApiError(403, 'denied').status, 403);
  assert.equal(createHubClient().baseUrl, '/api');
  assert.equal(streamPath('h1', 's 1'), '/hosts/h1/sessions/s%201/stream');
  assert.equal(agyStreamPath('h1', 'c1'), '/hosts/h1/agy/conversations/c1/stream');
  assert.equal(mediaUrlOf('h1', 'a.png'), '/api/hosts/h1/media?media=a.png');
});

test('barrel still exports the domain types', () => {
  type Surface = [
    Host,
    McpListResponse,
    McpServerView,
    SkillSummary,
    SkillDetail,
    SkillsListResponse,
    SessionSummary,
    AgySwarmSummary,
    AgySwarmSnapshot,
    CheckpointKind,
    TurnCheckpointSummary,
    TurnCheckpointsResponse,
    CheckpointDiffFile,
    CheckpointDiffResponse,
    CheckpointRestoreResponse,
    CodexSessionActionKind,
    CodexSessionActionResponse,
    ClaudeResumeMode,
    ClaudeModeSettingsResponse,
    DelegationPlanRecord,
    MemoryIndexResponse,
    PluginCatalogEntry,
    PluginDeleteResponse,
    PluginInstallRequest,
    PluginInstallResponse,
    PluginManifestSummary,
    PluginsDiscoveryResponse,
    PluginValidateResponse,
    PluginValidationIssue,
    PmMode,
    PmBootstrapFileEntry,
    PmBootstrapResult,
    PmCapabilities,
    PmDocEntry,
    PmPromoteItemPlan,
    PmPromoteResult,
    PmSnapshotResult,
    PmStartWorkResult,
    PhaseSummary,
    ProjectPmConfig,
    ProjectPmConfigPatch,
    OwnerFileConflict,
    CollabTimelineEntry,
    CollabTimelineResponse,
    ProfileV1,
    OwnerSecretBundleSummary,
    HostConfigInventory,
    PaseoImportResult,
    ProviderCapabilityDescriptor,
    QuickWindowMode,
    QuickWindowReopenBehavior,
    QuickWindowProjectRef,
    QuickWindowSettings,
    QuickWindowHistoryItem,
    CreateQuickWindowSessionInput,
    CreateQuickWindowSessionResponse,
    SlashCommandSource,
    SlashCommandItem,
    DiscoveredSkillEntry,
    DiscoveredMcpEntry,
    HostSlashCommandsResponse,
    Workspace,
    RemoteEntryDescriptor,
    UsageOverviewResponse,
    UsageHostsResponse,
    UsageSessionsResponse,
    UsageSessionDetailResponse,
    UsageSyncResponse,
    UsageSettingsResponse,
    UsageSpeedSnapshot,
    VaultBundleV1,
    VaultExportResponse,
    VaultPreviewResponse,
    VaultRestoreRequest,
    VaultRestoreReport,
    GitHubLinkedAccount,
    GitHubAuthStatusResponse,
    GitHubAuthConfigUpdateRequest,
    GitHubAuthConfigUpdateResponse,
    GitHubDeviceStartResponse,
    GitHubDevicePollResponse,
    GitHubOAuthStartResponse,
    TurnLinkRecord,
    TurnLinkSegment,
    TurnLinksResponse,
    UnifiedTurnLinkResponse,
    CrossAgentHandoffInput,
    CrossAgentHandoffResponse,
    GitChangedFile,
    GitStatusResponse,
    GitDiffScope,
    GitFileDiff,
    GitDiffResponse,
    GitCommitSuggestionResponse,
    GitCommitResponse,
    GitPushResponse,
    GitWorktreeResponse,
    GitWorktreeSettings,
    GitWorktreeEntry,
    GitWorktreesListResponse,
    GitWorktreeRemoveResponse,
    GitWorktreePruneResponse,
    TaskWorkspace,
    TaskWorkspaceSession,
    TaskWorkspacesResponse,
    TaskWorkspaceResponse,
    CreateTaskWorkspaceInput,
    UpdateTaskWorkspaceInput,
    UpdateTaskWorkspaceSessionInput,
    OpenFolderResponse,
    ScheduleKind,
    ScheduledTaskSource,
    ScheduledTaskRunTrigger,
    ScheduledTaskRunStatus,
    ScheduledTaskRecord,
    ScheduledTaskRunRecord,
    CreateScheduledTaskRequest,
    UpdateScheduledTaskRequest,
    CodexAutomationCandidate,
    CodexAutomationsDiscoveryResponse,
    ImportCodexAutomationsResponse,
    TriggerScheduleResponse,
    StorageAgentId,
    StorageCategoryEntry,
    AgentStorageBucket,
    DeviceStorageReport,
    StorageCleanupItemResult,
    DeviceStorageCleanupResponse,
    VoiceBackend,
    VoiceSettingsPublic,
    VoiceSettingsUpdateRequest,
    VoiceCliProbeResult,
    VoiceTranscribeRequest,
    VoiceTranscribeResponse,
  ];
  const surface: Surface | null = null;
  assert.equal(surface, null);
});

test('api submodules never import the barrel', () => {
  const apiDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'lib', 'api');
  for (const entry of readdirSync(apiDir)) {
    if (!entry.endsWith('.ts')) continue;
    const source = readFileSync(join(apiDir, entry), 'utf8');
    for (const match of source.matchAll(/from\s+'([^']+)'/g)) {
      const specifier = match[1];
      assert.ok(
        !(specifier === '../api' || specifier === './api' || specifier.endsWith('/lib/api')),
        `${entry} must not import the api barrel via ${specifier}`,
      );
    }
  }
});
