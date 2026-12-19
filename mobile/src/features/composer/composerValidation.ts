import type {
  ComposerAttachmentKind,
  ComposerAttachmentReceipt,
  ComposerCancelReceipt,
  ComposerCapabilities,
  ComposerCapabilityState,
  ComposerLimits,
  ComposerModelOption,
  ComposerOperationReceipt,
  ComposerPermissionOption,
  ComposerRecordedAudio,
  ComposerResourceRef,
  ComposerSnapshot,
  ComposerTranscriptionResult,
  PickedComposerAttachment,
} from './types';

const MAX_ATTACHMENT_BYTES = 256 * 1024 * 1024;
const PROVIDERS = ['codex', 'claude', 'agy', 'direct'] as const;
const SESSION_STATES = [
  'running',
  'waiting',
  'completed',
  'failed',
  'idle',
  'outcome-unknown',
] as const;
const CAPABILITY_STATES: readonly ComposerCapabilityState[] = [
  'supported',
  'unsupported',
  'unknown',
];
const ATTACHMENT_KINDS: readonly ComposerAttachmentKind[] = ['image', 'file'];
const RECEIPT_STATES = ['accepted', 'completed', 'rejected', 'outcome_unknown'] as const;
const CANCEL_STATES = ['canceled', 'not_cancelable', 'outcome_unknown'] as const;
const TRANSCRIPTION_STATES = ['completed', 'rejected', 'outcome_unknown'] as const;
const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,159}$/;
const OPAQUE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,511}$/;
const ERROR_CODE = /^[a-z][a-z0-9_]{0,79}$/;
const MIME_TYPE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,63}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,63}$/;
const PATH_LIKE =
  /(?:[A-Za-z]:[\\/]|\\\\[^\\\s]+\\|(?:^|[\s(:])\/(?:Users|home|root|var|tmp|etc|opt|private)\/)/;
const URL_LIKE = /^[a-z][a-z0-9+.-]*:\/\//i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && keys.every((key) => expected.includes(key));
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
): boolean {
  const allowed = new Set([...required, ...optional]);
  return required.every((key) => key in value) && Object.keys(value).every((key) => allowed.has(key));
}

export function isSafeOpaqueId(value: unknown, maxLength = 160): value is string {
  return typeof value === 'string' && value.length <= maxLength && OPAQUE_ID.test(value);
}

export function isSafeOpaqueToken(value: unknown, maxLength = 512): value is string {
  return typeof value === 'string' && value.length <= maxLength && OPAQUE_TOKEN.test(value);
}

export function isSafeErrorCode(value: unknown): value is string {
  return typeof value === 'string' && ERROR_CODE.test(value);
}

function safeDisplay(value: unknown, maxLength = 160): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= maxLength &&
    !/[\u0000-\u001f\u007f]/.test(value) &&
    !PATH_LIKE.test(value) &&
    !URL_LIKE.test(value)
  );
}

function safeFileName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 200 &&
    value === value.trim() &&
    value !== '.' &&
    value !== '..' &&
    !/[\\/]/.test(value) &&
    !/[\u0000-\u001f\u007f]/.test(value) &&
    !PATH_LIKE.test(value)
  );
}

function safeMimeType(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && MIME_TYPE.test(value);
}

function safeTranscript(value: unknown, maxLength = 65536): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= maxLength &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value) &&
    !PATH_LIKE.test(value)
  );
}

function isSafeIntegerInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function parseModel(value: unknown): ComposerModelOption | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, ['id', 'label', 'available']) ||
    !isSafeOpaqueId(value.id) ||
    !safeDisplay(value.label) ||
    typeof value.available !== 'boolean'
  ) {
    return null;
  }
  return Object.freeze({ id: value.id, label: value.label, available: value.available });
}

function parsePermission(value: unknown): ComposerPermissionOption | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, ['id', 'label', 'detail']) ||
    !isSafeOpaqueId(value.id) ||
    !safeDisplay(value.label) ||
    !(value.detail === null || safeDisplay(value.detail, 240))
  ) {
    return null;
  }
  return Object.freeze({
    id: value.id,
    label: value.label,
    detail: value.detail as string | null,
  });
}

function parseCapabilities(value: unknown): ComposerCapabilities | null {
  const keys: Array<keyof ComposerCapabilities> = [
    'send',
    'interrupt',
    'cancelPending',
    'attachments',
    'voice',
    'modelSelection',
    'permissionSelection',
  ];
  if (!isRecord(value) || !exactKeys(value, keys) || keys.some((key) => !CAPABILITY_STATES.includes(value[key] as ComposerCapabilityState))) {
    return null;
  }
  return Object.freeze({
    send: value.send as ComposerCapabilityState,
    interrupt: value.interrupt as ComposerCapabilityState,
    cancelPending: value.cancelPending as ComposerCapabilityState,
    attachments: value.attachments as ComposerCapabilityState,
    voice: value.voice as ComposerCapabilityState,
    modelSelection: value.modelSelection as ComposerCapabilityState,
    permissionSelection: value.permissionSelection as ComposerCapabilityState,
  });
}

function parseLimits(value: unknown): ComposerLimits | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, [
      'maxTextLength',
      'maxAttachments',
      'maxAttachmentBytes',
      'maxRecordingMs',
      'allowedAttachmentKinds',
    ]) ||
    !isSafeIntegerInRange(value.maxTextLength, 1, 65536) ||
    !isSafeIntegerInRange(value.maxAttachments, 0, 32) ||
    !isSafeIntegerInRange(value.maxAttachmentBytes, 1, MAX_ATTACHMENT_BYTES) ||
    !isSafeIntegerInRange(value.maxRecordingMs, 1000, 300000) ||
    !Array.isArray(value.allowedAttachmentKinds) ||
    value.allowedAttachmentKinds.length > ATTACHMENT_KINDS.length
  ) {
    return null;
  }
  const kinds = value.allowedAttachmentKinds;
  if (
    kinds.some((kind) => !ATTACHMENT_KINDS.includes(kind as ComposerAttachmentKind)) ||
    new Set(kinds).size !== kinds.length
  ) {
    return null;
  }
  return Object.freeze({
    maxTextLength: value.maxTextLength,
    maxAttachments: value.maxAttachments,
    maxAttachmentBytes: value.maxAttachmentBytes,
    maxRecordingMs: value.maxRecordingMs,
    allowedAttachmentKinds: Object.freeze(kinds as ComposerAttachmentKind[]),
  });
}

export function validateComposerSnapshot(value: unknown): ComposerSnapshot | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, [
      'sessionId',
      'sessionState',
      'provider',
      'providerLabel',
      'modelId',
      'modelLabel',
      'permissionId',
      'permissionLabel',
      'models',
      'permissions',
      'capabilities',
      'limits',
    ]) ||
    !isSafeOpaqueId(value.sessionId) ||
    !SESSION_STATES.includes(value.sessionState as (typeof SESSION_STATES)[number]) ||
    !PROVIDERS.includes(value.provider as (typeof PROVIDERS)[number]) ||
    !safeDisplay(value.providerLabel) ||
    !isSafeOpaqueId(value.modelId) ||
    !safeDisplay(value.modelLabel) ||
    !isSafeOpaqueId(value.permissionId) ||
    !safeDisplay(value.permissionLabel) ||
    !Array.isArray(value.models) ||
    value.models.length > 100 ||
    !Array.isArray(value.permissions) ||
    value.permissions.length > 20
  ) {
    return null;
  }
  const models = value.models.map(parseModel);
  const permissions = value.permissions.map(parsePermission);
  const capabilities = parseCapabilities(value.capabilities);
  const limits = parseLimits(value.limits);
  if (
    models.some((entry) => !entry) ||
    permissions.some((entry) => !entry) ||
    !capabilities ||
    !limits
  ) {
    return null;
  }
  const parsedModels = models as ComposerModelOption[];
  const parsedPermissions = permissions as ComposerPermissionOption[];
  if (
    new Set(parsedModels.map((entry) => entry.id)).size !== parsedModels.length ||
    new Set(parsedPermissions.map((entry) => entry.id)).size !== parsedPermissions.length
  ) {
    return null;
  }
  return Object.freeze({
    sessionId: value.sessionId,
    sessionState: value.sessionState as ComposerSnapshot['sessionState'],
    provider: value.provider as ComposerSnapshot['provider'],
    providerLabel: value.providerLabel,
    modelId: value.modelId,
    modelLabel: value.modelLabel,
    permissionId: value.permissionId,
    permissionLabel: value.permissionLabel,
    models: Object.freeze(parsedModels),
    permissions: Object.freeze(parsedPermissions),
    capabilities,
    limits,
  });
}

function parseResourceRef(value: unknown): ComposerResourceRef | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, ['kind', 'id']) ||
    !isSafeOpaqueId(value.kind, 64) ||
    !isSafeOpaqueId(value.id)
  ) {
    return null;
  }
  return Object.freeze({ kind: value.kind, id: value.id });
}

export function validateOperationReceipt(
  value: unknown,
  expected: { readonly operationId: string },
): ComposerOperationReceipt | null {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(
      value,
      ['operationId', 'state', 'errorCode', 'safeToResendSameOperationId'],
      ['resultRef'],
    ) ||
    value.operationId !== expected.operationId ||
    !RECEIPT_STATES.includes(value.state as ComposerOperationReceipt['state']) ||
    value.safeToResendSameOperationId !== false
  ) {
    return null;
  }
  const state = value.state as ComposerOperationReceipt['state'];
  const errorValid =
    state === 'accepted' || state === 'completed'
      ? value.errorCode === null
      : isSafeErrorCode(value.errorCode);
  if (!errorValid) return null;
  let resultRef: ComposerResourceRef | undefined;
  if (value.resultRef !== undefined) {
    const parsed = parseResourceRef(value.resultRef);
    if (!parsed) return null;
    resultRef = parsed;
  }
  return Object.freeze({
    operationId: expected.operationId,
    state,
    errorCode: value.errorCode as string | null,
    safeToResendSameOperationId: false,
    ...(resultRef ? { resultRef } : {}),
  });
}

export function validateCancelReceipt(
  value: unknown,
  expected: { readonly operationId: string },
): ComposerCancelReceipt | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, ['operationId', 'state', 'errorCode']) ||
    value.operationId !== expected.operationId ||
    !CANCEL_STATES.includes(value.state as ComposerCancelReceipt['state'])
  ) {
    return null;
  }
  const state = value.state as ComposerCancelReceipt['state'];
  const errorValid =
    state === 'canceled'
      ? value.errorCode === null
      : state === 'not_cancelable'
        ? value.errorCode === null || isSafeErrorCode(value.errorCode)
        : isSafeErrorCode(value.errorCode);
  if (!errorValid) return null;
  return Object.freeze({
    operationId: expected.operationId,
    state,
    errorCode: value.errorCode as string | null,
  });
}

export function validatePickedAttachment(value: unknown): PickedComposerAttachment | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, ['sourceToken', 'name', 'kind', 'mimeType', 'sizeBytes']) ||
    !isSafeOpaqueToken(value.sourceToken) ||
    !safeFileName(value.name) ||
    !ATTACHMENT_KINDS.includes(value.kind as ComposerAttachmentKind) ||
    !safeMimeType(value.mimeType) ||
    !isSafeIntegerInRange(value.sizeBytes, 1, MAX_ATTACHMENT_BYTES)
  ) {
    return null;
  }
  return Object.freeze({
    sourceToken: value.sourceToken,
    name: value.name,
    kind: value.kind as ComposerAttachmentKind,
    mimeType: value.mimeType,
    sizeBytes: value.sizeBytes,
  });
}

export function validateAttachmentReceipt(
  value: unknown,
  expected: PickedComposerAttachment,
): ComposerAttachmentReceipt | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, ['attachmentId', 'name', 'kind', 'mimeType', 'sizeBytes']) ||
    !isSafeOpaqueId(value.attachmentId) ||
    !safeFileName(value.name) ||
    value.kind !== expected.kind ||
    !safeMimeType(value.mimeType) ||
    value.mimeType.toLocaleLowerCase() !== expected.mimeType.toLocaleLowerCase() ||
    value.sizeBytes !== expected.sizeBytes
  ) {
    return null;
  }
  return Object.freeze({
    attachmentId: value.attachmentId,
    name: value.name,
    kind: value.kind as ComposerAttachmentKind,
    mimeType: value.mimeType,
    sizeBytes: value.sizeBytes,
  });
}

export function validateRecordedAudio(value: unknown): ComposerRecordedAudio | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, ['audioToken', 'durationMs', 'sizeBytes']) ||
    !isSafeOpaqueToken(value.audioToken) ||
    !isSafeIntegerInRange(value.durationMs, 1, 300000) ||
    !isSafeIntegerInRange(value.sizeBytes, 1, MAX_ATTACHMENT_BYTES)
  ) {
    return null;
  }
  return Object.freeze({
    audioToken: value.audioToken,
    durationMs: value.durationMs,
    sizeBytes: value.sizeBytes,
  });
}

export function validateTranscriptionResult(
  value: unknown,
  expected: { readonly operationId: string },
): ComposerTranscriptionResult | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, [
      'operationId',
      'state',
      'text',
      'errorCode',
      'safeToResendSameOperationId',
    ]) ||
    value.operationId !== expected.operationId ||
    !TRANSCRIPTION_STATES.includes(value.state as ComposerTranscriptionResult['state']) ||
    value.safeToResendSameOperationId !== false
  ) {
    return null;
  }
  if (value.state === 'completed') {
    if (!safeTranscript(value.text) || value.errorCode !== null) return null;
    return Object.freeze({
      operationId: expected.operationId,
      state: 'completed',
      text: value.text,
      errorCode: null,
      safeToResendSameOperationId: false,
    });
  }
  if (value.text !== null || !isSafeErrorCode(value.errorCode)) return null;
  return Object.freeze({
    operationId: expected.operationId,
    state: value.state as 'rejected' | 'outcome_unknown',
    text: null,
    errorCode: value.errorCode,
    safeToResendSameOperationId: false,
  });
}
