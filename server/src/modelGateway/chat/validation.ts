import { ModelChatError } from "./errors.js";
import {
  ASSISTANT_ID_RE,
  ATTEMPT_ID_RE,
  CHAT_ID_RE,
  MESSAGE_ID_RE,
  OPERATION_ID_RE,
  type CreateAssistantInput,
  type CreateChatInput,
  type SendMessageInput,
  type UpdateAssistantInput,
} from "./types.js";

const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function invalid(message: string): never {
  throw new ModelChatError(400, "invalid_request", message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertAllowedKeys(value: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) invalid(`Unknown field "${key}"`);
  }
}

export function normalizeUserId(raw: unknown): string {
  if (typeof raw !== "string") invalid("User ID is invalid");
  const value = raw.trim();
  if (!value || value.length > 128 || CONTROL_RE.test(value)) invalid("User ID is invalid");
  return value;
}

export function normalizeAssistantId(raw: unknown): string {
  if (typeof raw !== "string" || !ASSISTANT_ID_RE.test(raw.trim())) {
    throw new ModelChatError(404, "assistant_not_found", "Assistant was not found");
  }
  return raw.trim();
}

export function normalizeChatId(raw: unknown): string {
  if (typeof raw !== "string" || !CHAT_ID_RE.test(raw.trim())) {
    throw new ModelChatError(404, "chat_not_found", "Chat was not found");
  }
  return raw.trim();
}

export function normalizeAttemptId(raw: unknown): string {
  if (typeof raw !== "string" || !ATTEMPT_ID_RE.test(raw.trim())) {
    throw new ModelChatError(404, "attempt_not_found", "Model attempt was not found");
  }
  return raw.trim();
}

export function normalizeMessageId(raw: unknown): string {
  if (typeof raw !== "string" || !MESSAGE_ID_RE.test(raw.trim())) invalid("Message ID is invalid");
  return raw.trim();
}

export function normalizeOperationId(raw: unknown): string {
  if (typeof raw !== "string" || !OPERATION_ID_RE.test(raw.trim())) {
    invalid("operationId must be a UUID");
  }
  return raw.trim().toLowerCase();
}

export function normalizeExpectedRevision(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1) {
    invalid("expectedRevision must be a positive integer");
  }
  return raw;
}

export function normalizeLimit(raw: unknown, fallback = 50, max = 200): number {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const value = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    invalid(`limit must be between 1 and ${max}`);
  }
  return value;
}

function cleanText(raw: unknown, field: string, max: number, optional = false): string | null {
  if (raw === undefined || raw === null) {
    if (optional) return null;
    invalid(`${field} is required`);
  }
  if (typeof raw !== "string" || raw.length > max || CONTROL_RE.test(raw)) {
    invalid(`${field} is invalid or too long`);
  }
  const value = raw.trim();
  if (!value && !optional) invalid(`${field} cannot be empty`);
  return value || null;
}

function normalizeTemperature(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > 2) {
    invalid("temperature must be between 0 and 2");
  }
  return raw;
}

function normalizeMaxOutputTokens(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1 || raw > 200_000) {
    invalid("maxOutputTokens must be between 1 and 200000");
  }
  return raw;
}

function normalizeDefaultModel(
  endpointRaw: unknown,
  modelRaw: unknown,
): { defaultEndpointId: string | null; defaultModelId: string | null } {
  const endpointId = cleanText(endpointRaw, "defaultEndpointId", 80, true);
  const modelId = cleanText(modelRaw, "defaultModelId", 160, true);
  if ((endpointId === null) !== (modelId === null)) {
    invalid("defaultEndpointId and defaultModelId must be supplied together");
  }
  if (endpointId && !/^me:v1:[0-9a-f-]{36}$/i.test(endpointId)) {
    invalid("defaultEndpointId is invalid");
  }
  return { defaultEndpointId: endpointId, defaultModelId: modelId };
}

export function validateCreateAssistantInput(raw: unknown): CreateAssistantInput {
  if (!isPlainObject(raw)) invalid("Request body must be an object");
  assertAllowedKeys(raw, [
    "displayName",
    "defaultEndpointId",
    "defaultModelId",
    "systemPrompt",
    "temperature",
    "maxOutputTokens",
  ]);
  const displayName = cleanText(raw.displayName, "displayName", 80);
  const defaults = normalizeDefaultModel(raw.defaultEndpointId, raw.defaultModelId);
  return {
    displayName: displayName!,
    ...defaults,
    systemPrompt: cleanText(raw.systemPrompt, "systemPrompt", 16_000, true) ?? "",
    temperature: normalizeTemperature(raw.temperature),
    maxOutputTokens: normalizeMaxOutputTokens(raw.maxOutputTokens),
  };
}

export function validateUpdateAssistantInput(raw: unknown): UpdateAssistantInput {
  if (!isPlainObject(raw)) invalid("Request body must be an object");
  assertAllowedKeys(raw, [
    "expectedRevision",
    "displayName",
    "defaultEndpointId",
    "defaultModelId",
    "systemPrompt",
    "temperature",
    "maxOutputTokens",
  ]);
  const result: UpdateAssistantInput = {
    expectedRevision: normalizeExpectedRevision(raw.expectedRevision),
  };
  if (raw.displayName !== undefined) result.displayName = cleanText(raw.displayName, "displayName", 80)!;
  if (raw.defaultEndpointId !== undefined || raw.defaultModelId !== undefined) {
    const defaults = normalizeDefaultModel(raw.defaultEndpointId, raw.defaultModelId);
    result.defaultEndpointId = defaults.defaultEndpointId;
    result.defaultModelId = defaults.defaultModelId;
  }
  if (raw.systemPrompt !== undefined) {
    result.systemPrompt = cleanText(raw.systemPrompt, "systemPrompt", 16_000, true) ?? "";
  }
  if (raw.temperature !== undefined) result.temperature = normalizeTemperature(raw.temperature);
  if (raw.maxOutputTokens !== undefined) {
    result.maxOutputTokens = normalizeMaxOutputTokens(raw.maxOutputTokens);
  }
  return result;
}

export function validateCreateChatInput(raw: unknown): CreateChatInput {
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw)) invalid("Request body must be an object");
  assertAllowedKeys(raw, ["title", "assistantId"]);
  const title = cleanText(raw.title, "title", 120, true);
  let assistantId: string | null = null;
  if (raw.assistantId !== undefined && raw.assistantId !== null) {
    assistantId = normalizeAssistantId(raw.assistantId);
  }
  return { title, assistantId };
}

function normalizeCitationSnapshotIds(
  topLevel: unknown,
  contextRaw: unknown,
): string[] | null {
  let contextIds: unknown;
  if (contextRaw !== undefined && contextRaw !== null) {
    if (!isPlainObject(contextRaw)) invalid("context must be an object");
    assertAllowedKeys(contextRaw, ["citationSnapshotIds"]);
    contextIds = contextRaw.citationSnapshotIds;
  }
  if (topLevel !== undefined && topLevel !== null && contextIds !== undefined && contextIds !== null) {
    invalid("Pass citationSnapshotIds or context.citationSnapshotIds, not both");
  }
  const rawIds = topLevel ?? contextIds;
  if (rawIds === undefined || rawIds === null) return null;
  if (!Array.isArray(rawIds)) invalid("citationSnapshotIds must be an array");
  const ids = rawIds.map((entry) => {
    if (typeof entry !== "string") invalid("citationSnapshotIds must contain strings");
    const trimmed = entry.trim();
    if (!trimmed || trimmed.length > 200 || CONTROL_RE.test(trimmed)) {
      invalid("citationSnapshotIds contains an invalid id");
    }
    return trimmed;
  });
  return ids.length > 0 ? [...new Set(ids)] : null;
}

export function validateSendMessageInput(raw: unknown): SendMessageInput {
  if (!isPlainObject(raw)) invalid("Request body must be an object");
  assertAllowedKeys(raw, [
    "operationId",
    "content",
    "endpointId",
    "modelId",
    "assistantId",
    "citationSnapshotIds",
    "context",
  ]);
  const content = cleanText(raw.content, "content", 64_000)!;
  if (!content) invalid("content cannot be empty");
  const endpointId = cleanText(raw.endpointId, "endpointId", 80)!;
  if (!/^me:v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(endpointId)) {
    invalid("endpointId is invalid");
  }
  const modelId = cleanText(raw.modelId, "modelId", 160)!;
  let assistantId: string | null = null;
  if (raw.assistantId !== undefined && raw.assistantId !== null) {
    assistantId = normalizeAssistantId(raw.assistantId);
  }
  const citationSnapshotIds = normalizeCitationSnapshotIds(
    raw.citationSnapshotIds,
    raw.context,
  );
  return {
    operationId: normalizeOperationId(raw.operationId),
    content,
    endpointId,
    modelId,
    assistantId,
    ...(citationSnapshotIds ? { citationSnapshotIds } : {}),
  };
}

export function normalizeCursor(raw: unknown): number {
  if (raw === undefined || raw === null || raw === "") return 0;
  const value = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) invalid("after must be a non-negative integer");
  return value;
}

export function normalizeDataId(raw: unknown, label: string): string {
  if (typeof raw !== "string" || !UUID_RE.test(raw.trim())) {
    invalid(`${label} is invalid`);
  }
  return raw.trim();
}
