import type {
  DeviceAuditEntry,
  DeviceRecord,
  Host,
  ProfileCodexSshTransport,
  ProfileCreateInput,
  ProfileMcpServer,
  ProfileMcpTransport,
  ProfileMode,
  ProfilePermission,
  ProfileRevisionConflict,
  ProfileSecretRef,
  ProfileSecretRefKind,
  ProfileUnknownField,
  ProfileUpdateInput,
  ProfileV1,
  ProviderId,
} from './api';
import type {
  SecretBundleEntryInput,
  SecretBundleSealRecipientInput,
} from './desktop';

export const PROFILE_PERMISSIONS: readonly ProfilePermission[] = [
  'readonly',
  'workspace',
  'full',
];

export const PROFILE_CODEX_SSH_TRANSPORTS: readonly ProfileCodexSshTransport[] = [
  'proxy',
  'managed-websocket',
];

export const PROFILE_MODES: readonly ProfileMode[] = [
  'default',
  'plan',
  'accept-edits',
  'auto',
];

const MCP_TRANSPORTS = new Set<ProfileMcpTransport>([
  'stdio',
  'http',
  'sse',
  'streamable-http',
  'websocket',
]);

const SECRET_REF_KINDS = new Set<ProfileSecretRefKind>(['keychain', 'env', 'file']);

export const SECRET_BUNDLE_AUDIT_ACTIONS = new Set([
  'secret_bundle_create',
  'secret_bundle_fetch',
  'secret_bundle_rekey',
  'secret_bundle_rejected',
]);

export interface ProfileFormDraft {
  providerId: ProviderId;
  displayName: string;
  defaultModel: string;
  defaultMode: '' | ProfileMode;
  reasoningEffort: string;
  endpointBaseUrl: string;
  defaultPermission: '' | ProfilePermission;
  codexSshTransport: '' | ProfileCodexSshTransport;
  mcpServersText: string;
  cliExecutable: string;
  secretRefsText: string;
  hostAliasesText: string;
  workspacePathsText: string;
  systemPrompt: string;
}

export interface ProfileDraftDiffRow {
  field: string;
  serverValue: string;
  localValue: string;
}

export interface ProfileConflictState {
  profileId: string;
  expectedRevision: number;
  currentRevision: number;
  currentDigest: string;
  incomingDigest: string;
  serverProfile: ProfileV1 | null;
  localDraft: ProfileFormDraft;
  diffs: ProfileDraftDiffRow[];
}

export function shortDigest(value: string, head = 8, tail = 6): string {
  if (!value) return '';
  if (value.length <= head + tail + 1) return value;
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}

export function emptyProfileDraft(providerId: ProviderId = 'codex'): ProfileFormDraft {
  return {
    providerId,
    displayName: '',
    defaultModel: '',
    defaultMode: '',
    reasoningEffort: '',
    endpointBaseUrl: '',
    defaultPermission: '',
    codexSshTransport: '',
    mcpServersText: '',
    cliExecutable: '',
    secretRefsText: '',
    hostAliasesText: '',
    workspacePathsText: '',
    systemPrompt: '',
  };
}

export function formatMcpServersText(servers: readonly ProfileMcpServer[] | undefined): string {
  if (!servers || servers.length === 0) return '';
  return servers
    .map((server) => `${server.name} | ${server.transport} | ${server.url ?? server.command ?? ''}`)
    .join('\n');
}

export function formatSecretRefsText(refs: readonly ProfileSecretRef[] | undefined): string {
  if (!refs || refs.length === 0) return '';
  return refs.map((ref) => `${ref.kind}:${ref.name}`).join('\n');
}

export function draftFromProfile(profile: ProfileV1): ProfileFormDraft {
  return {
    providerId: profile.providerId,
    displayName: profile.displayName,
    defaultModel: profile.syncable.defaultModel ?? '',
    defaultMode: profile.syncable.defaultMode ?? '',
    reasoningEffort: profile.syncable.reasoningEffort ?? '',
    endpointBaseUrl: profile.syncable.endpointBaseUrl ?? '',
    defaultPermission: profile.syncable.defaultPermission ?? '',
    codexSshTransport: profile.syncable.codexSshTransport ?? '',
    mcpServersText: formatMcpServersText(profile.syncable.mcpServers),
    cliExecutable: profile.reference.cliExecutable ?? '',
    secretRefsText: formatSecretRefsText(profile.reference.secretRefs),
    hostAliasesText: (profile.reference.hostAliases ?? []).join('\n'),
    workspacePathsText: (profile.reference.workspacePaths ?? []).join('\n'),
    systemPrompt: profile.syncable.systemPrompt ?? '',
  };
}

function splitNonEmptyLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export type BuildProfilePayloadResult =
  | { ok: true; payload: ProfileCreateInput }
  | {
      ok: false;
      errorKind: 'displayName' | 'secretRef' | 'mcp';
      detail?: string;
    };

/**
 * Serialize only ADR 0024 whitelisted `syncable` and `reference` fields.
 * Never emits `local-only` or `authorization` properties.
 */
export function buildProfilePayloadFromDraft(
  draft: ProfileFormDraft,
  existingUnknownFields?: readonly ProfileUnknownField[],
): BuildProfilePayloadResult {
  const displayName = draft.displayName.trim();
  if (!displayName) {
    return { ok: false, errorKind: 'displayName' };
  }

  const syncable: NonNullable<ProfileCreateInput['syncable']> = {};
  if (draft.defaultModel.trim()) syncable.defaultModel = draft.defaultModel.trim();
  if (draft.defaultMode) syncable.defaultMode = draft.defaultMode;
  if (draft.reasoningEffort.trim()) syncable.reasoningEffort = draft.reasoningEffort.trim();
  if (draft.endpointBaseUrl.trim()) syncable.endpointBaseUrl = draft.endpointBaseUrl.trim();
  if (draft.defaultPermission) syncable.defaultPermission = draft.defaultPermission;
  if (draft.codexSshTransport) syncable.codexSshTransport = draft.codexSshTransport;
  if (draft.systemPrompt.trim()) syncable.systemPrompt = draft.systemPrompt.trim();

  const mcpLines = splitNonEmptyLines(draft.mcpServersText);
  if (mcpLines.length > 0) {
    const mcpServers: ProfileMcpServer[] = [];
    for (const line of mcpLines) {
      const parts = line.split('|').map((part) => part.trim());
      if (parts.length !== 3 || !parts[0] || !parts[2]) {
        return { ok: false, errorKind: 'mcp', detail: line };
      }
      const [name, transportRaw, target] = parts;
      if (!MCP_TRANSPORTS.has(transportRaw as ProfileMcpTransport)) {
        return { ok: false, errorKind: 'mcp', detail: line };
      }
      const transport = transportRaw as ProfileMcpTransport;
      const isUrl = /^https?:\/\//i.test(target);
      mcpServers.push(
        isUrl ? { name, transport, url: target } : { name, transport, command: target },
      );
    }
    syncable.mcpServers = mcpServers;
  }

  const reference: NonNullable<ProfileCreateInput['reference']> = {};
  if (draft.cliExecutable.trim()) reference.cliExecutable = draft.cliExecutable.trim();

  const refLines = splitNonEmptyLines(draft.secretRefsText);
  if (refLines.length > 0) {
    const secretRefs: ProfileSecretRef[] = [];
    for (const line of refLines) {
      const idx = line.indexOf(':');
      if (idx <= 0) return { ok: false, errorKind: 'secretRef', detail: line };
      const kind = line.slice(0, idx).trim() as ProfileSecretRefKind;
      const name = line.slice(idx + 1).trim();
      if (!SECRET_REF_KINDS.has(kind) || !name) {
        return { ok: false, errorKind: 'secretRef', detail: line };
      }
      secretRefs.push({ kind, name });
    }
    reference.secretRefs = secretRefs;
  }

  const hostAliases = splitNonEmptyLines(draft.hostAliasesText);
  if (hostAliases.length > 0) reference.hostAliases = hostAliases;

  const workspacePaths = splitNonEmptyLines(draft.workspacePathsText);
  if (workspacePaths.length > 0) reference.workspacePaths = workspacePaths;

  const payload: ProfileCreateInput = {
    schemaVersion: 'profile-v1',
    providerId: draft.providerId,
    displayName,
    syncable,
    reference,
    ...(existingUnknownFields && existingUnknownFields.length > 0
      ? { unknownFields: [...existingUnknownFields] }
      : {}),
  };

  return { ok: true, payload };
}

function normText(value: string): string {
  return value.trim() || '—';
}

export function computeProfileDraftDiff(
  serverProfile: ProfileV1,
  localDraft: ProfileFormDraft,
): ProfileDraftDiffRow[] {
  const remote = draftFromProfile(serverProfile);
  const fields: Array<[string, string, string]> = [
    ['displayName', remote.displayName, localDraft.displayName],
    ['providerId', remote.providerId, localDraft.providerId],
    ['syncable.defaultModel', remote.defaultModel, localDraft.defaultModel],
    ['syncable.defaultMode', remote.defaultMode, localDraft.defaultMode],
    ['syncable.reasoningEffort', remote.reasoningEffort, localDraft.reasoningEffort],
    ['syncable.systemPrompt', remote.systemPrompt, localDraft.systemPrompt],
    ['syncable.endpointBaseUrl', remote.endpointBaseUrl, localDraft.endpointBaseUrl],
    ['syncable.defaultPermission', remote.defaultPermission, localDraft.defaultPermission],
    ['syncable.codexSshTransport', remote.codexSshTransport, localDraft.codexSshTransport],
    ['syncable.mcpServers', remote.mcpServersText, localDraft.mcpServersText],
    ['reference.cliExecutable', remote.cliExecutable, localDraft.cliExecutable],
    ['reference.secretRefs', remote.secretRefsText, localDraft.secretRefsText],
    ['reference.hostAliases', remote.hostAliasesText, localDraft.hostAliasesText],
    ['reference.workspacePaths', remote.workspacePathsText, localDraft.workspacePathsText],
  ];

  const diffs: ProfileDraftDiffRow[] = [];
  for (const [field, serverRaw, localRaw] of fields) {
    const s = serverRaw.trim();
    const l = localRaw.trim();
    if (s !== l) {
      diffs.push({ field, serverValue: normText(s), localValue: normText(l) });
    }
  }
  return diffs;
}

export function createConflictState(
  conflict: ProfileRevisionConflict,
  localDraft: ProfileFormDraft,
  serverProfile: ProfileV1 | null,
): ProfileConflictState {
  return {
    profileId: conflict.profileId,
    expectedRevision: conflict.expectedRevision,
    currentRevision: serverProfile?.revision ?? conflict.currentRevision,
    currentDigest: serverProfile?.digest ?? conflict.currentDigest,
    incomingDigest: conflict.incomingDigest,
    serverProfile,
    localDraft,
    diffs: serverProfile ? computeProfileDraftDiff(serverProfile, localDraft) : [],
  };
}

/** Explicit user resolution #1: reload remote server revision and discard conflicting draft. */
export function resolveConflictReloadRemote(
  state: ProfileConflictState,
): {
  profile: ProfileV1;
  draft: ProfileFormDraft;
  conflict: null;
} | null {
  if (!state.serverProfile) return null;
  return {
    profile: state.serverProfile,
    draft: draftFromProfile(state.serverProfile),
    conflict: null,
  };
}

/**
 * Explicit user resolution #2: build a PUT payload pinned to the latest server
 * revision/digest. Only called upon explicit user confirmation (never LWW).
 */
export function buildConflictResubmitPayload(
  state: ProfileConflictState,
): { ok: true; input: ProfileUpdateInput } | { ok: false; errorKind: 'displayName' | 'secretRef' | 'mcp'; detail?: string } {
  const built = buildProfilePayloadFromDraft(
    state.localDraft,
    state.serverProfile?.unknownFields,
  );
  if (!built.ok) return built;
  return {
    ok: true,
    input: {
      ...built.payload,
      expectedRevision: state.currentRevision,
      expectedDigest: state.currentDigest,
    },
  };
}

export function isSecretBundleAuditAction(action: string): boolean {
  return SECRET_BUNDLE_AUDIT_ACTIONS.has(action);
}

export function filterSecretBundleAudit(
  audit: readonly DeviceAuditEntry[],
  onlySecretBundles: boolean,
): DeviceAuditEntry[] {
  return onlySecretBundles
    ? audit.filter((entry) => isSecretBundleAuditAction(entry.action))
    : [...audit];
}

export function activeAuthorizedDevices(devices: readonly DeviceRecord[]): DeviceRecord[] {
  return devices.filter(
    (device) => device.status === 'active' && device.key && device.key.revokedAt == null,
  );
}

export function describeSecretScope(
  scopeType: 'profile' | 'provider' | 'host',
  scopeId: string,
  hosts: readonly Host[],
  profiles: readonly ProfileV1[],
): string {
  if (scopeType === 'host') {
    const match = hosts.find((host) => host.id === scopeId);
    return match ? `host:${match.name}` : `host:${scopeId}`;
  }
  if (scopeType === 'profile') {
    const match = profiles.find((profile) => profile.id === scopeId);
    return match ? `profile:${match.displayName} (${shortDigest(scopeId, 14, 6)})` : `profile:${scopeId}`;
  }
  return `provider:${scopeId}`;
}

export function buildSealUploadPayloadInputs(params: {
  entryName: string;
  entryKind: string;
  entryValue: string;
  recipientDevice: DeviceRecord | undefined;
  recipientX25519PublicKey: string;
}): {
  ok: true;
  entries: SecretBundleEntryInput[];
  recipients: SecretBundleSealRecipientInput[];
} | { ok: false } {
  const name = params.entryName.trim();
  const kind = params.entryKind.trim() || 'api_key';
  const value = params.entryValue;
  const x25519 = params.recipientX25519PublicKey.trim();
  const device = params.recipientDevice;
  if (
    !name ||
    !value ||
    !device ||
    device.status !== 'active' ||
    !device.key ||
    device.key.revokedAt != null ||
    !x25519
  ) {
    return { ok: false };
  }
  return {
    ok: true,
    entries: [{ name, kind, value }],
    recipients: [
      {
        recipientDeviceId: device.id,
        recipientKeyEpoch: device.key.keyEpoch,
        recipientX25519PublicKey: x25519,
        keyFingerprint: device.keyFingerprint,
      },
    ],
  };
}
