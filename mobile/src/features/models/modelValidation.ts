import {
  EMPTY_MODEL_CATALOG,
  type MobileModelAttemptState,
  type ModelAttemptView,
  type ModelCursor,
  type ModelRecoverySnapshot,
  type PublicAssistantOption,
  type PublicCapabilityState,
  type PublicModelCatalog,
  type PublicModelOption,
  type PublicModelProtocol,
} from './types';

const PROTOCOLS: readonly PublicModelProtocol[] = [
  'openai-compatible-chat',
  'openai-responses',
  'anthropic-messages',
  'gemini-generate-content',
];
const CAPABILITY_STATES: readonly PublicCapabilityState[] = [
  'supported',
  'unsupported',
  'unknown',
];
const ATTEMPT_STATES: readonly MobileModelAttemptState[] = [
  'queued',
  'in_flight',
  'completed',
  'canceled',
  'failed_before_dispatch',
  'failed_upstream',
  'outcome_unknown',
];
const SENSITIVE_KEY = /(?:credential|api[-_]?key|secret|authorization|base[-_]?url|header|private[-_]?key|token)$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && keys.every((key) => expected.includes(key));
}

function safeText(value: unknown, max = 256): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= max &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function assertNoSensitiveFields(value: unknown, depth = 0): void {
  if (depth > 12) throw new TypeError('model_catalog_nested');
  if (Array.isArray(value)) {
    for (const entry of value) assertNoSensitiveFields(entry, depth + 1);
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, entry] of Object.entries(value)) {
    if (SENSITIVE_KEY.test(key)) throw new TypeError('model_catalog_secret_field');
    assertNoSensitiveFields(entry, depth + 1);
  }
}

export function isModelCursor(value: unknown): value is ModelCursor {
  if (!isRecord(value)) return false;
  return (
    exactKeys(value, ['epoch', 'sequence']) &&
    safeText(value.epoch, 128) &&
    typeof value.sequence === 'number' &&
    Number.isSafeInteger(value.sequence) &&
    value.sequence >= 0
  );
}

function parseModel(value: unknown): PublicModelOption | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, [
      'key',
      'endpointId',
      'modelId',
      'displayName',
      'protocol',
      'available',
      'streaming',
      'toolCalling',
      'imageInput',
    ]) ||
    !safeText(value.key) ||
    !safeText(value.endpointId) ||
    !safeText(value.modelId) ||
    !safeText(value.displayName, 160) ||
    !PROTOCOLS.includes(value.protocol as PublicModelProtocol) ||
    typeof value.available !== 'boolean' ||
    !CAPABILITY_STATES.includes(value.streaming as PublicCapabilityState) ||
    !CAPABILITY_STATES.includes(value.toolCalling as PublicCapabilityState) ||
    !CAPABILITY_STATES.includes(value.imageInput as PublicCapabilityState)
  ) {
    return null;
  }
  return Object.freeze({
    key: value.key,
    endpointId: value.endpointId,
    modelId: value.modelId,
    displayName: value.displayName,
    protocol: value.protocol as PublicModelProtocol,
    available: value.available,
    streaming: value.streaming as PublicCapabilityState,
    toolCalling: value.toolCalling as PublicCapabilityState,
    imageInput: value.imageInput as PublicCapabilityState,
  });
}

function parseAssistant(value: unknown): PublicAssistantOption | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, [
      'id',
      'displayName',
      'defaultModelKey',
      'defaultModelLabel',
    ]) ||
    !safeText(value.id) ||
    !safeText(value.displayName, 160) ||
    !(
      value.defaultModelKey === null ||
      safeText(value.defaultModelKey, 400)
    ) ||
    !(
      value.defaultModelLabel === null ||
      safeText(value.defaultModelLabel, 400)
    )
  ) {
    return null;
  }
  return Object.freeze({
    id: value.id,
    displayName: value.displayName,
    defaultModelKey: value.defaultModelKey as string | null,
    defaultModelLabel: value.defaultModelLabel as string | null,
  });
}

export function validatePublicModelCatalog(value: unknown): PublicModelCatalog | null {
  try {
    assertNoSensitiveFields(value);
  } catch {
    return null;
  }
  if (
    !isRecord(value) ||
    !exactKeys(value, ['models', 'assistants']) ||
    !Array.isArray(value.models) ||
    !Array.isArray(value.assistants) ||
    value.models.length > 200 ||
    value.assistants.length > 200
  ) {
    return null;
  }
  const models = value.models.map(parseModel);
  const assistants = value.assistants.map(parseAssistant);
  if (models.some((model) => !model) || assistants.some((assistant) => !assistant)) return null;
  const parsedModels = models as PublicModelOption[];
  const parsedAssistants = assistants as PublicAssistantOption[];
  const modelKeys = new Set(parsedModels.map((model) => model.key));
  const assistantIds = new Set(parsedAssistants.map((assistant) => assistant.id));
  if (modelKeys.size !== parsedModels.length || assistantIds.size !== parsedAssistants.length) {
    return null;
  }
  for (const assistant of parsedAssistants) {
    if (assistant.defaultModelKey !== null && !modelKeys.has(assistant.defaultModelKey)) {
      return null;
    }
  }
  return parsedModels.length || parsedAssistants.length
    ? Object.freeze({
        models: Object.freeze(parsedModels),
        assistants: Object.freeze(parsedAssistants),
      })
    : EMPTY_MODEL_CATALOG;
}

function parseAttempt(value: unknown): ModelAttemptView | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, [
      'attemptId',
      'state',
      'cursor',
      'cancelRequested',
      'usage',
      'errorCode',
    ]) ||
    !safeText(value.attemptId) ||
    !ATTEMPT_STATES.includes(value.state as MobileModelAttemptState) ||
    !isModelCursor(value.cursor) ||
    typeof value.cancelRequested !== 'boolean' ||
    !(value.errorCode === null || safeText(value.errorCode))
  ) {
    return null;
  }
  let usage: ModelAttemptView['usage'] = null;
  if (value.usage !== null) {
    const rawUsage = value.usage;
    if (
      !isRecord(rawUsage) ||
      !exactKeys(rawUsage, ['inputTokens', 'outputTokens', 'totalTokens'])
    ) {
      return null;
    }
    const parts = ['inputTokens', 'outputTokens', 'totalTokens'].map((key) => rawUsage[key]);
    if (
      parts.some(
        (part) =>
          part !== null &&
          (typeof part !== 'number' || !Number.isSafeInteger(part) || part < 0),
      )
    ) {
      return null;
    }
    usage = Object.freeze({
      inputTokens: rawUsage.inputTokens as number | null,
      outputTokens: rawUsage.outputTokens as number | null,
      totalTokens: rawUsage.totalTokens as number | null,
    });
  }
  return Object.freeze({
    attemptId: value.attemptId,
    state: value.state as MobileModelAttemptState,
    cursor: Object.freeze({ ...value.cursor }),
    cancelRequested: value.cancelRequested,
    usage,
    errorCode: value.errorCode as string | null,
  });
}

export function validateModelAttemptView(value: unknown): ModelAttemptView | null {
  return parseAttempt(value);
}

function parseMessage(value: unknown) {
  if (
    !isRecord(value) ||
    !exactKeys(value, ['id', 'role', 'content', 'reasoning', 'attemptId', 'createdAt']) ||
    !safeText(value.id) ||
    (value.role !== 'user' && value.role !== 'assistant') ||
    typeof value.content !== 'string' ||
    value.content.length > 2_000_000 ||
    typeof value.reasoning !== 'string' ||
    value.reasoning.length > 2_000_000 ||
    !(value.attemptId === null || safeText(value.attemptId)) ||
    typeof value.createdAt !== 'number' ||
    !Number.isSafeInteger(value.createdAt) ||
    value.createdAt < 0
  ) {
    return null;
  }
  return Object.freeze({
    id: value.id,
    role: value.role,
    content: value.content,
    reasoning: value.reasoning,
    attemptId: value.attemptId,
    createdAt: value.createdAt,
  });
}

export function validateRecoverySnapshot(value: unknown): ModelRecoverySnapshot | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, ['chatId', 'messages', 'attempt']) ||
    !safeText(value.chatId) ||
    !Array.isArray(value.messages) ||
    value.messages.length > 2_000
  ) {
    return null;
  }
  const messages = value.messages.map(parseMessage);
  const attempt = parseAttempt(value.attempt);
  if (messages.some((message) => !message) || !attempt) return null;
  const ids = new Set((messages as Array<{ id: string }>).map((message) => message.id));
  if (ids.size !== messages.length) return null;
  return Object.freeze({
    chatId: value.chatId,
    messages: Object.freeze(messages as NonNullable<ReturnType<typeof parseMessage>>[]),
    attempt,
  });
}
