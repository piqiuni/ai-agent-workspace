import {
  MOBILE_MODEL_CHUNK_CHARS,
  MOBILE_MODEL_RECOVERY_MAX_CHARS,
  MOBILE_MODEL_RECOVERY_MAX_MESSAGES,
  MOBILE_MODEL_RECOVERY_MAX_PAGE_PARTS,
} from './modelChunks';
import {
  validateModelAttemptView,
  validateRecoverySnapshot,
} from './modelValidation';
import { exactKeys, isRecord, parsePageToken, safeText } from './modelWireCore';
import type {
  MobileModelMessage,
  ModelAttemptView,
  ModelRecoverySnapshot,
} from './types';

interface RecoveryPartState {
  nextIndex: number;
  complete: boolean;
  readonly chunks: Map<number, string>;
}

interface RecoveryMessageState {
  readonly id: string;
  readonly role: 'user' | 'assistant';
  readonly attemptId: string | null;
  readonly createdAt: number;
  readonly content: RecoveryPartState;
  readonly reasoning: RecoveryPartState;
}

export interface ParsedRecoveryPart {
  readonly messageId: string;
  readonly role: 'user' | 'assistant';
  readonly attemptId: string | null;
  readonly createdAt: number;
  readonly field: 'content' | 'reasoning';
  readonly index: number;
  readonly final: boolean;
  readonly text: string;
}

export interface ParsedRecoveryPage {
  readonly attempt: ModelAttemptView;
  readonly parts: readonly ParsedRecoveryPart[];
  readonly nextPageToken: string | null;
}

function sameAttempt(left: ModelAttemptView, right: ModelAttemptView): boolean {
  return (
    left.attemptId === right.attemptId &&
    left.state === right.state &&
    left.cursor.epoch === right.cursor.epoch &&
    left.cursor.sequence === right.cursor.sequence &&
    left.cancelRequested === right.cancelRequested &&
    left.errorCode === right.errorCode &&
    JSON.stringify(left.usage) === JSON.stringify(right.usage)
  );
}

function emptyPartState(): RecoveryPartState {
  return { nextIndex: 0, complete: false, chunks: new Map() };
}

export function parseRecoveryPage(
  value: unknown,
  expectedChatId: string,
  expectedAttemptId: string,
): ParsedRecoveryPage {
  if (
    !isRecord(value) ||
    !exactKeys(value, ['chatId', 'attempt', 'parts', 'nextPageToken']) ||
    value.chatId !== expectedChatId ||
    !Array.isArray(value.parts) ||
    value.parts.length > MOBILE_MODEL_RECOVERY_MAX_PAGE_PARTS
  ) {
    throw new Error('model_recovery_page_invalid');
  }
  const attempt = validateModelAttemptView(value.attempt);
  if (!attempt || attempt.attemptId !== expectedAttemptId) {
    throw new Error('model_recovery_page_invalid');
  }
  const nextPageToken = parsePageToken(value.nextPageToken);
  const parts: ParsedRecoveryPart[] = [];
  for (const part of value.parts) {
    if (
      !isRecord(part) ||
      !exactKeys(part, [
        'messageId',
        'role',
        'attemptId',
        'createdAt',
        'field',
        'index',
        'final',
        'text',
      ]) ||
      !safeText(part.messageId, 256) ||
      (part.role !== 'user' && part.role !== 'assistant') ||
      !(part.attemptId === null || safeText(part.attemptId, 256)) ||
      typeof part.createdAt !== 'number' ||
      !Number.isSafeInteger(part.createdAt) ||
      part.createdAt < 0 ||
      (part.field !== 'content' && part.field !== 'reasoning') ||
      typeof part.index !== 'number' ||
      !Number.isSafeInteger(part.index) ||
      part.index < 0 ||
      part.index > 1_000 ||
      typeof part.final !== 'boolean' ||
      typeof part.text !== 'string' ||
      part.text.length > MOBILE_MODEL_CHUNK_CHARS
    ) {
      throw new Error('model_recovery_page_invalid');
    }
    parts.push({
      messageId: part.messageId,
      role: part.role,
      attemptId: part.attemptId,
      createdAt: part.createdAt,
      field: part.field,
      index: part.index,
      final: part.final,
      text: part.text,
    });
  }
  return { attempt, parts, nextPageToken };
}

export function reassembleRecovery(
  chatId: string,
  attemptId: string,
  pages: readonly ParsedRecoveryPage[],
): ModelRecoverySnapshot {
  const attempt = pages[0]?.attempt;
  if (!attempt || pages.some((page) => !sameAttempt(page.attempt, attempt))) {
    throw new Error('model_recovery_attempt_changed');
  }
  const messages = new Map<string, RecoveryMessageState>();
  const order: string[] = [];
  let totalChars = 0;
  for (const page of pages) {
    for (const part of page.parts) {
      let message = messages.get(part.messageId);
      if (!message) {
        if (messages.size >= MOBILE_MODEL_RECOVERY_MAX_MESSAGES) {
          throw new Error('model_recovery_too_large');
        }
        message = {
          id: part.messageId,
          role: part.role,
          attemptId: part.attemptId,
          createdAt: part.createdAt,
          content: emptyPartState(),
          reasoning: emptyPartState(),
        };
        messages.set(part.messageId, message);
        order.push(part.messageId);
      } else if (
        message.role !== part.role ||
        message.attemptId !== part.attemptId ||
        message.createdAt !== part.createdAt
      ) {
        throw new Error('model_recovery_message_conflict');
      }
      const target = part.field === 'content' ? message.content : message.reasoning;
      if (target.complete || part.index !== target.nextIndex) {
        throw new Error('model_recovery_part_sequence');
      }
      target.chunks.set(part.index, part.text);
      target.nextIndex += 1;
      target.complete = part.final;
      totalChars += part.text.length;
      if (totalChars > MOBILE_MODEL_RECOVERY_MAX_CHARS) {
        throw new Error('model_recovery_too_large');
      }
    }
  }
  const projected: MobileModelMessage[] = [];
  for (const id of order) {
    const message = messages.get(id)!;
    if (
      !message.content.complete ||
      (message.reasoning.chunks.size > 0 && !message.reasoning.complete)
    ) {
      throw new Error('model_recovery_incomplete');
    }
    const content = joinParts(message.content);
    const reasoning = joinParts(message.reasoning);
    if (content.length > 2_000_000 || reasoning.length > 2_000_000) {
      throw new Error('model_recovery_too_large');
    }
    projected.push({
      id: message.id,
      role: message.role,
      content,
      reasoning,
      attemptId: message.attemptId,
      createdAt: message.createdAt,
    });
  }
  const snapshot = validateRecoverySnapshot({
    chatId,
    messages: projected,
    attempt,
  });
  if (!snapshot) throw new Error('model_recovery_snapshot_invalid');
  return snapshot;
}

function joinParts(parts: RecoveryPartState): string {
  let text = '';
  for (let index = 0; index < parts.chunks.size; index += 1) {
    const chunk = parts.chunks.get(index);
    if (chunk === undefined) throw new Error('model_recovery_incomplete');
    text += chunk;
  }
  return text;
}
