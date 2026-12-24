import { assertNoRawAbsolutePath, assertNoSecretText } from '../cache/validation';
import { containsLoneSurrogate } from '../cache/strictJson';
import type {
  ComposeAssistantTarget,
  ComposeCreateSupport,
  ComposeHostStatus,
  ComposeHostTarget,
  ComposeProviderCapability,
  ComposeProviderId,
  ComposeResultRef,
  ComposeTargetsPayload,
  ComposeWorkspaceReason,
  ComposeWorkspaceTarget,
  ComposeWorkspaceVerificationState,
} from './types';

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const CONTROL_FORMAT_RE = /[\p{C}\p{Zl}\p{Zp}]/u;
const PROVIDERS = new Set<ComposeProviderId>(['codex', 'claude', 'agy']);
const CREATE_SUPPORTS = new Set<ComposeCreateSupport>(['supported', 'unsupported', 'unknown']);
const HOST_STATUSES = new Set<ComposeHostStatus>(['online', 'offline', 'degraded', 'unknown']);
const VERIFICATION_STATES = new Set<ComposeWorkspaceVerificationState>([
  'verified',
  'unverified',
  'missing',
  'host_offline',
  'conflict',
]);
const WORKSPACE_REASONS = new Set<ComposeWorkspaceReason>([
  'workspace_unverified',
  'missing_path',
  'host_offline',
  'mapping_conflict',
]);
const MAX_HOSTS = 100;
const MAX_WORKSPACES = 300;
const MAX_ASSISTANTS = 100;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const allowed = new Set([...required, ...optional]);
  return (
    required.every((key) => Object.prototype.hasOwnProperty.call(value, key)) &&
    Object.keys(value).every((key) => allowed.has(key))
  );
}

export function isSafeComposeId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    SAFE_ID_RE.test(value) &&
    !containsLoneSurrogate(value) &&
    !value.includes('://')
  );
}

function isSafeLabel(value: unknown, maxLength: number): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > maxLength ||
    containsLoneSurrogate(value) ||
    CONTROL_FORMAT_RE.test(value)
  ) {
    return false;
  }
  try {
    assertNoSecretText(value);
    assertNoRawAbsolutePath(value);
  } catch {
    return false;
  }
  return true;
}

function isSafeModelId(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 200 ||
    value.trim() !== value ||
    containsLoneSurrogate(value) ||
    CONTROL_FORMAT_RE.test(value) ||
    value.includes('://')
  ) {
    return false;
  }
  try {
    assertNoSecretText(value);
  } catch {
    return false;
  }
  return true;
}

function parseProviderCapability(value: unknown): ComposeProviderCapability | null {
  if (!isPlainRecord(value) || !hasExactKeys(value, ['id', 'createSupport', 'imageInput'])) {
    return null;
  }
  if (
    typeof value.id !== 'string' ||
    !PROVIDERS.has(value.id as ComposeProviderId) ||
    typeof value.createSupport !== 'string' ||
    !CREATE_SUPPORTS.has(value.createSupport as ComposeCreateSupport) ||
    typeof value.imageInput !== 'boolean'
  ) {
    return null;
  }
  return Object.freeze({
    id: value.id as ComposeProviderId,
    createSupport: value.createSupport as ComposeCreateSupport,
    imageInput: value.imageInput,
  });
}

function parseHost(value: unknown): ComposeHostTarget | null {
  if (!isPlainRecord(value) || !hasExactKeys(value, ['id', 'label', 'status', 'providers'])) {
    return null;
  }
  if (
    !isSafeComposeId(value.id) ||
    !isSafeLabel(value.label, 80) ||
    typeof value.status !== 'string' ||
    !HOST_STATUSES.has(value.status as ComposeHostStatus) ||
    !Array.isArray(value.providers) ||
    value.providers.length > 8
  ) {
    return null;
  }
  const providers: ComposeProviderCapability[] = [];
  const seen = new Set<string>();
  for (const raw of value.providers) {
    const parsed = parseProviderCapability(raw);
    if (!parsed || seen.has(parsed.id)) return null;
    seen.add(parsed.id);
    providers.push(parsed);
  }
  return Object.freeze({
    id: value.id,
    label: value.label,
    status: value.status as ComposeHostStatus,
    providers: Object.freeze(providers),
  });
}

function parseWorkspace(value: unknown): ComposeWorkspaceTarget | null {
  if (
    !isPlainRecord(value) ||
    !hasExactKeys(
      value,
      ['id', 'hostId', 'label', 'verificationState', 'creatable'],
      ['branchLabel', 'reason'],
    )
  ) {
    return null;
  }
  if (
    !isSafeComposeId(value.id) ||
    !isSafeComposeId(value.hostId) ||
    !isSafeLabel(value.label, 80) ||
    typeof value.verificationState !== 'string' ||
    !VERIFICATION_STATES.has(value.verificationState as ComposeWorkspaceVerificationState) ||
    typeof value.creatable !== 'boolean'
  ) {
    return null;
  }
  if (value.branchLabel !== undefined && !isSafeLabel(value.branchLabel, 64)) {
    return null;
  }
  if (
    value.reason !== undefined &&
    (typeof value.reason !== 'string' || !WORKSPACE_REASONS.has(value.reason as ComposeWorkspaceReason))
  ) {
    return null;
  }
  if (value.creatable && value.verificationState !== 'verified') return null;
  if (!value.creatable && value.verificationState === 'verified') return null;
  return Object.freeze({
    id: value.id,
    hostId: value.hostId,
    label: value.label,
    ...(value.branchLabel === undefined ? {} : { branchLabel: value.branchLabel }),
    verificationState: value.verificationState as ComposeWorkspaceVerificationState,
    creatable: value.creatable,
    ...(value.reason === undefined ? {} : { reason: value.reason as ComposeWorkspaceReason }),
  });
}

function parseAssistant(value: unknown): ComposeAssistantTarget | null {
  if (
    !isPlainRecord(value) ||
    !hasExactKeys(value, [
      'id',
      'name',
      'capability',
      'modelLabel',
      'endpointId',
      'modelId',
      'available',
    ])
  ) {
    return null;
  }
  if (
    !isSafeComposeId(value.id) ||
    !isSafeLabel(value.name, 80) ||
    (value.capability !== 'chat-only' && value.capability !== 'tool-capable') ||
    !isSafeLabel(value.modelLabel, 120) ||
    !(value.endpointId === null || isSafeComposeId(value.endpointId)) ||
    !(value.modelId === null || isSafeModelId(value.modelId)) ||
    typeof value.available !== 'boolean'
  ) {
    return null;
  }
  return Object.freeze({
    id: value.id,
    name: value.name,
    capability: value.capability,
    modelLabel: value.modelLabel,
    endpointId: value.endpointId,
    modelId: value.modelId,
    available: value.available,
  });
}

export function validateComposeTargetsPayload(raw: unknown): ComposeTargetsPayload | null {
  if (
    !isPlainRecord(raw) ||
    !hasExactKeys(raw, ['hosts', 'workspaces', 'assistants', 'truncated'])
  ) {
    return null;
  }
  if (
    !Array.isArray(raw.hosts) ||
    !Array.isArray(raw.workspaces) ||
    !Array.isArray(raw.assistants) ||
    typeof raw.truncated !== 'boolean' ||
    raw.hosts.length > MAX_HOSTS ||
    raw.workspaces.length > MAX_WORKSPACES ||
    raw.assistants.length > MAX_ASSISTANTS
  ) {
    return null;
  }
  const hosts: ComposeHostTarget[] = [];
  const hostIds = new Set<string>();
  for (const entry of raw.hosts) {
    const host = parseHost(entry);
    if (!host || hostIds.has(host.id)) return null;
    hostIds.add(host.id);
    hosts.push(host);
  }
  const workspaces: ComposeWorkspaceTarget[] = [];
  const workspaceIds = new Set<string>();
  for (const entry of raw.workspaces) {
    const workspace = parseWorkspace(entry);
    if (!workspace || workspaceIds.has(workspace.id) || !hostIds.has(workspace.hostId)) {
      return null;
    }
    workspaceIds.add(workspace.id);
    workspaces.push(workspace);
  }
  const assistants: ComposeAssistantTarget[] = [];
  const assistantIds = new Set<string>();
  for (const entry of raw.assistants) {
    const assistant = parseAssistant(entry);
    if (!assistant || assistantIds.has(assistant.id)) return null;
    assistantIds.add(assistant.id);
    assistants.push(assistant);
  }
  return Object.freeze({
    hosts: Object.freeze(hosts),
    workspaces: Object.freeze(workspaces),
    assistants: Object.freeze(assistants),
    truncated: raw.truncated,
  });
}

export function parseComposeResultRef(value: unknown): ComposeResultRef | null {
  if (!isPlainRecord(value) || !hasExactKeys(value, ['kind', 'id'])) return null;
  if (value.kind !== 'conversation' && value.kind !== 'model_chat') return null;
  if (!isSafeComposeId(value.id)) return null;
  return Object.freeze({ kind: value.kind, id: value.id });
}
