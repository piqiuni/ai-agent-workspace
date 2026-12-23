import { MobileModelDomainError } from "./errors.js";
import {
  MOBILE_MODEL_CATALOG_PAGE_ITEMS,
  MOBILE_MODEL_RECOVERY_MAX_CHARS,
  MOBILE_MODEL_RECOVERY_MAX_PAGE_PARTS,
  MOBILE_MODEL_RECOVERY_PAGE_JSON_BYTES,
  MOBILE_MODEL_MESSAGE_MAX_CHARS,
  sanitizeModelText,
  splitModelText,
} from "./limits.js";
import type {
  MobileModelAttemptView,
  MobileModelCatalogPage,
  MobileModelMessage,
  MobileModelRecoveryPage,
  MobileModelRecoveryPart,
  MobilePublicAssistantOption,
  MobilePublicModelOption,
} from "./types.js";

interface CatalogPageToken {
  readonly v: 1;
  readonly modelsOffset: number;
  readonly assistantsOffset: number;
}

interface RecoveryPageToken {
  readonly v: 1;
  readonly chatId: string;
  readonly attemptId: string;
  readonly snapshotId: string;
  readonly offset: number;
}

export function pageCatalog(
  models: readonly MobilePublicModelOption[],
  assistants: readonly MobilePublicAssistantOption[],
  pageToken?: string,
): MobileModelCatalogPage {
  const token = decodeCatalogToken(pageToken);
  let modelIndex = token.modelsOffset;
  let assistantIndex = token.assistantsOffset;
  if (modelIndex > models.length || assistantIndex > assistants.length) {
    throw pageTokenInvalid();
  }

  const pageModels: MobilePublicModelOption[] = [];
  while (modelIndex < models.length && pageModels.length < MOBILE_MODEL_CATALOG_PAGE_ITEMS) {
    const candidate = models[modelIndex]!;
    if (
      pageModels.length > 0 &&
      !catalogPageFits([...pageModels, candidate], [])
    ) {
      break;
    }
    pageModels.push(candidate);
    modelIndex += 1;
  }

  const pageAssistants: MobilePublicAssistantOption[] = [];
  while (
    assistantIndex < assistants.length &&
    pageAssistants.length < MOBILE_MODEL_CATALOG_PAGE_ITEMS
  ) {
    const candidate = assistants[assistantIndex]!;
    if (
      pageAssistants.length > 0 &&
      !catalogPageFits([...pageModels], [...pageAssistants, candidate])
    ) {
      break;
    }
    pageAssistants.push(candidate);
    assistantIndex += 1;
  }

  const hasMore = modelIndex < models.length || assistantIndex < assistants.length;
  const nextPageToken = hasMore
    ? encodeCatalogToken({
        v: 1,
        modelsOffset: modelIndex,
        assistantsOffset: assistantIndex,
      })
    : null;
  return Object.freeze({
    models: Object.freeze(pageModels),
    assistants: Object.freeze(pageAssistants),
    nextPageToken,
  });
}

export function pageRecovery(
  chatId: string,
  attempt: MobileModelAttemptView,
  messages: readonly MobileModelMessage[],
  snapshotId: string,
  pageToken?: string,
): MobileModelRecoveryPage {
  const parts = buildRecoveryParts(messages);
  const { offset } = decodeRecoveryToken(
    pageToken,
    chatId,
    attempt.attemptId,
    snapshotId,
  );
  if (
    (parts.length > 0 && offset >= parts.length) ||
    (parts.length === 0 && offset !== 0)
  ) {
    throw pageTokenInvalid();
  }
  const pageParts: MobileModelRecoveryPart[] = [];
  let nextOffset = offset;
  while (nextOffset < parts.length && pageParts.length < MOBILE_MODEL_RECOVERY_MAX_PAGE_PARTS) {
    const candidate = parts[nextOffset]!;
    const nextParts = [...pageParts, candidate];
    if (
      pageParts.length > 0 &&
      recoveryPageBytes(chatId, attempt, nextParts, "x".repeat(512)) >
        MOBILE_MODEL_RECOVERY_PAGE_JSON_BYTES
    ) {
      break;
    }
    if (
      pageParts.length === 0 &&
      recoveryPageBytes(chatId, attempt, nextParts, "x".repeat(512)) >
        MOBILE_MODEL_RECOVERY_PAGE_JSON_BYTES
    ) {
      throw new MobileModelDomainError(
        "recovery_too_large",
        "mobile.error.model_recovery_page_too_large",
      );
    }
    pageParts.push(candidate);
    nextOffset += 1;
  }
  const nextPageToken =
    nextOffset < parts.length
      ? encodeRecoveryToken({
          v: 1,
          chatId,
          attemptId: attempt.attemptId,
          snapshotId,
          offset: nextOffset,
        })
      : null;
  return Object.freeze({
    chatId,
    attempt: Object.freeze({ ...attempt, cursor: Object.freeze({ ...attempt.cursor }) }),
    parts: Object.freeze(pageParts),
    nextPageToken,
  });
}

export function recoverySnapshotIdFromToken(
  raw: string,
  chatId: string,
  attemptId: string,
): string {
  return decodeRecoveryToken(raw, chatId, attemptId).snapshotId;
}

function buildRecoveryParts(
  messages: readonly MobileModelMessage[],
): MobileModelRecoveryPart[] {
  const parts: MobileModelRecoveryPart[] = [];
  let totalChars = 0;
  for (const message of messages) {
    const content = sanitizeModelText(message.content).slice(0, MOBILE_MODEL_MESSAGE_MAX_CHARS);
    const reasoning = sanitizeModelText(message.reasoning).slice(
      0,
      MOBILE_MODEL_MESSAGE_MAX_CHARS,
    );
    const contentChunks = splitModelText(content);
    totalChars += content.length + reasoning.length;
    if (totalChars > MOBILE_MODEL_RECOVERY_MAX_CHARS) {
      throw new MobileModelDomainError(
        "recovery_too_large",
        "mobile.error.model_recovery_too_large",
      );
    }
    appendFieldParts(parts, message, "content", contentChunks);
    if (reasoning.length > 0) {
      appendFieldParts(parts, message, "reasoning", splitModelText(reasoning));
    }
  }
  return parts;
}

function appendFieldParts(
  output: MobileModelRecoveryPart[],
  message: MobileModelMessage,
  field: "content" | "reasoning",
  chunks: readonly string[],
): void {
  chunks.forEach((text, index) => {
    output.push(
      Object.freeze({
        messageId: message.id,
        role: message.role,
        attemptId: message.attemptId,
        createdAt: message.createdAt,
        field,
        index,
        final: index === chunks.length - 1,
        text,
      }),
    );
  });
}

function catalogPageFits(
  candidateModels: readonly MobilePublicModelOption[],
  assistants: readonly MobilePublicAssistantOption[],
): boolean {
  return (
    Buffer.byteLength(
      JSON.stringify({
        models: candidateModels,
        assistants,
        nextPageToken: "x".repeat(512),
      }),
      "utf8",
    ) <= MOBILE_MODEL_RECOVERY_PAGE_JSON_BYTES
  );
}

function recoveryPageBytes(
  chatId: string,
  attempt: MobileModelAttemptView,
  parts: readonly MobileModelRecoveryPart[],
  nextPageToken: string,
): number {
  return Buffer.byteLength(
    JSON.stringify({ chatId, attempt, parts, nextPageToken }),
    "utf8",
  );
}

function encodeCatalogToken(token: CatalogPageToken): string {
  return Buffer.from(JSON.stringify(token), "utf8").toString("base64url");
}

function decodeCatalogToken(raw: string | undefined): CatalogPageToken {
  if (raw === undefined) return { v: 1, modelsOffset: 0, assistantsOffset: 0 };
  const parsed = decodeToken(raw);
  if (
    !isRecord(parsed) ||
    Object.keys(parsed).length !== 3 ||
    parsed.v !== 1 ||
    !isNonNegativeInteger(parsed.modelsOffset) ||
    !isNonNegativeInteger(parsed.assistantsOffset)
  ) {
    throw pageTokenInvalid();
  }
  const token: CatalogPageToken = {
    v: 1,
    modelsOffset: parsed.modelsOffset,
    assistantsOffset: parsed.assistantsOffset,
  };
  if (encodeCatalogToken(token) !== raw) throw pageTokenInvalid();
  return token;
}

function encodeRecoveryToken(token: RecoveryPageToken): string {
  return Buffer.from(JSON.stringify(token), "utf8").toString("base64url");
}

function decodeRecoveryToken(
  raw: string | undefined,
  chatId: string,
  attemptId: string,
  expectedSnapshotId?: string,
): RecoveryPageToken {
  if (raw === undefined) {
    return {
      v: 1,
      chatId,
      attemptId,
      snapshotId: expectedSnapshotId ?? "",
      offset: 0,
    };
  }
  const parsed = decodeToken(raw);
  if (
    !isRecord(parsed) ||
    Object.keys(parsed).length !== 5 ||
    parsed.v !== 1 ||
    parsed.chatId !== chatId ||
    parsed.attemptId !== attemptId ||
    !isSafeTokenPart(parsed.snapshotId) ||
    (expectedSnapshotId !== undefined && parsed.snapshotId !== expectedSnapshotId) ||
    !isNonNegativeInteger(parsed.offset)
  ) {
    throw pageTokenInvalid();
  }
  const token: RecoveryPageToken = {
    v: 1,
    chatId,
    attemptId,
    snapshotId: parsed.snapshotId,
    offset: parsed.offset,
  };
  if (encodeRecoveryToken(token) !== raw) throw pageTokenInvalid();
  return token;
}

function decodeToken(raw: string): unknown {
  if (raw.length === 0 || raw.length > 512 || !/^[A-Za-z0-9_-]+$/.test(raw)) {
    throw pageTokenInvalid();
  }
  try {
    return JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
  } catch {
    throw pageTokenInvalid();
  }
}

function pageTokenInvalid(): MobileModelDomainError {
  return new MobileModelDomainError("page_token_invalid", "mobile.error.model_page_token_invalid");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isSafeTokenPart(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 128 &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}
