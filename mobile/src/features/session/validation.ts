import {
  validateStreamCursor,
  validateStreamEvent,
  type StreamCursor,
  type StreamEvent,
} from '@sovrel/mobile-contracts';
import type {
  NoticeTone,
  SessionDelta,
  SessionHistoryPage,
  SessionRichBlock,
  SessionRole,
  SessionSnapshot,
  SessionTranscriptItem,
  ToolStatus,
} from './types';
import {
  MAX_SESSION_BLOCKS,
  MAX_SESSION_DIFF_LINES,
  MAX_SESSION_ITEM_TEXT_LENGTH,
  MAX_SESSION_PAGE_ITEMS,
  MAX_SESSION_TEXT_LENGTH,
  SESSION_TRANSCRIPT_TOPIC,
} from './types';

const MAX_ID_LENGTH = 256;
const MAX_PAGE_TOKEN_LENGTH = 512;
const ROLES = new Set<SessionRole>(['user', 'assistant', 'system']);
const TOOL_STATUSES = new Set<ToolStatus>(['running', 'completed', 'failed']);
const NOTICE_TONES = new Set<NoticeTone>(['info', 'warning', 'danger', 'success']);
const DIFF_KINDS = new Set(['context', 'added', 'removed']);
const MEDIA_KINDS = new Set(['image', 'file', 'audio', 'video']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

function isSafeId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= MAX_ID_LENGTH &&
    !hasLoneSurrogate(value) &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function isText(value: unknown, allowEmpty = false): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_SESSION_TEXT_LENGTH &&
    (allowEmpty || value.trim().length > 0) &&
    !hasLoneSurrogate(value) &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)
  );
}

function parsePageToken(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > MAX_PAGE_TOKEN_LENGTH ||
    hasLoneSurrogate(value) ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    return undefined;
  }
  return value;
}

export function parseSessionCursor(value: unknown): StreamCursor | null {
  const result = validateStreamCursor(value);
  return result.ok ? Object.freeze({ ...result.value }) : null;
}

function parseBlocks(
  value: unknown,
  allowEmpty: boolean,
): readonly SessionRichBlock[] | null {
  if (!Array.isArray(value) || value.length > MAX_SESSION_BLOCKS) return null;
  if (!allowEmpty && value.length === 0) return null;
  const blocks: SessionRichBlock[] = [];
  let totalText = 0;
  for (const raw of value) {
    if (!isRecord(raw)) return null;
    let block: SessionRichBlock;
    if (raw.kind === 'text') {
      if (!hasOnlyKeys(raw, ['kind', 'text']) || !isText(raw.text)) return null;
      block = { kind: 'text', text: raw.text };
      totalText += raw.text.length;
    } else if (raw.kind === 'code') {
      if (
        !hasOnlyKeys(raw, ['kind', 'language', 'code']) ||
        !isText(raw.language) ||
        !isText(raw.code, true) ||
        raw.code.length === 0
      ) {
        return null;
      }
      block = { kind: 'code', language: raw.language, code: raw.code };
      totalText += raw.language.length + raw.code.length;
    } else if (raw.kind === 'diff') {
      if (
        !hasOnlyKeys(raw, ['kind', 'label', 'lines']) ||
        !isText(raw.label) ||
        !Array.isArray(raw.lines) ||
        raw.lines.length === 0 ||
        raw.lines.length > MAX_SESSION_DIFF_LINES
      ) {
        return null;
      }
      const lines: Array<{ readonly kind: 'context' | 'added' | 'removed'; readonly text: string }> = [];
      for (const rawLine of raw.lines) {
        if (
          !isRecord(rawLine) ||
          !hasOnlyKeys(rawLine, ['kind', 'text']) ||
          typeof rawLine.kind !== 'string' ||
          !DIFF_KINDS.has(rawLine.kind) ||
          !isText(rawLine.text, true)
        ) {
          return null;
        }
        lines.push({
          kind: rawLine.kind as 'context' | 'added' | 'removed',
          text: rawLine.text,
        });
        totalText += rawLine.text.length;
      }
      block = { kind: 'diff', label: raw.label, lines };
      totalText += raw.label.length;
    } else if (raw.kind === 'media') {
      if (
        !hasOnlyKeys(raw, ['kind', 'mediaId', 'mediaKind', 'label', 'detail']) ||
        !isSafeId(raw.mediaId) ||
        typeof raw.mediaKind !== 'string' ||
        !MEDIA_KINDS.has(raw.mediaKind) ||
        !isText(raw.label) ||
        !isText(raw.detail, true)
      ) {
        return null;
      }
      block = {
        kind: 'media',
        mediaId: raw.mediaId,
        mediaKind: raw.mediaKind as 'image' | 'file' | 'audio' | 'video',
        label: raw.label,
        detail: raw.detail,
      };
      totalText += raw.label.length + raw.detail.length;
    } else {
      return null;
    }
    if (totalText > MAX_SESSION_ITEM_TEXT_LENGTH) return null;
    blocks.push(Object.freeze(block));
  }
  return Object.freeze(blocks);
}

export function parseSessionTranscriptItem(value: unknown): SessionTranscriptItem | null {
  if (!isRecord(value) || !isSafeId(value.id)) return null;
  if (value.kind === 'message') {
    if (
      !hasOnlyKeys(value, ['id', 'kind', 'role', 'authorLabel', 'timeLabel', 'blocks']) ||
      typeof value.role !== 'string' ||
      !ROLES.has(value.role as SessionRole) ||
      !isText(value.authorLabel) ||
      !isText(value.timeLabel)
    ) {
      return null;
    }
    const blocks = parseBlocks(value.blocks, false);
    return blocks
      ? Object.freeze({
          id: value.id,
          kind: 'message',
          role: value.role as SessionRole,
          authorLabel: value.authorLabel,
          timeLabel: value.timeLabel,
          blocks,
        })
      : null;
  }
  if (value.kind === 'reasoning') {
    if (
      !hasOnlyKeys(value, ['id', 'kind', 'authorLabel', 'timeLabel', 'title', 'blocks']) ||
      !isText(value.authorLabel) ||
      !isText(value.timeLabel) ||
      !isText(value.title)
    ) {
      return null;
    }
    const blocks = parseBlocks(value.blocks, false);
    return blocks
      ? Object.freeze({
          id: value.id,
          kind: 'reasoning',
          authorLabel: value.authorLabel,
          timeLabel: value.timeLabel,
          title: value.title,
          blocks,
        })
      : null;
  }
  if (value.kind === 'tool') {
    if (
      !hasOnlyKeys(value, [
        'id',
        'kind',
        'authorLabel',
        'timeLabel',
        'toolName',
        'summary',
        'status',
        'output',
      ]) ||
      !isText(value.authorLabel) ||
      !isText(value.timeLabel) ||
      !isText(value.toolName) ||
      !isText(value.summary) ||
      typeof value.status !== 'string' ||
      !TOOL_STATUSES.has(value.status as ToolStatus)
    ) {
      return null;
    }
    const output = parseBlocks(value.output, true);
    return output
      ? Object.freeze({
          id: value.id,
          kind: 'tool',
          authorLabel: value.authorLabel,
          timeLabel: value.timeLabel,
          toolName: value.toolName,
          summary: value.summary,
          status: value.status as ToolStatus,
          output,
        })
      : null;
  }
  if (value.kind === 'notice') {
    if (
      !hasOnlyKeys(value, ['id', 'kind', 'text', 'tone']) ||
      !isText(value.text) ||
      typeof value.tone !== 'string' ||
      !NOTICE_TONES.has(value.tone as NoticeTone)
    ) {
      return null;
    }
    return Object.freeze({
      id: value.id,
      kind: 'notice',
      text: value.text,
      tone: value.tone as NoticeTone,
    });
  }
  return null;
}

function parseItems(
  value: unknown,
  maximum: number,
): readonly SessionTranscriptItem[] | null {
  if (!Array.isArray(value) || value.length > maximum) return null;
  const items: SessionTranscriptItem[] = [];
  const ids = new Set<string>();
  for (const raw of value) {
    const item = parseSessionTranscriptItem(raw);
    if (!item || ids.has(item.id)) return null;
    ids.add(item.id);
    items.push(item);
  }
  return Object.freeze(items);
}

function parseSnapshotBody(
  value: unknown,
  expectedSessionId: string,
): Pick<SessionSnapshot, 'sessionId' | 'items' | 'olderPageToken'> | null {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ['sessionId', 'items', 'olderPageToken']) ||
    !isSafeId(value.sessionId) ||
    value.sessionId !== expectedSessionId
  ) {
    return null;
  }
  const items = parseItems(value.items, MAX_SESSION_PAGE_ITEMS);
  const olderPageToken = parsePageToken(value.olderPageToken);
  if (!items || olderPageToken === undefined) return null;
  return {
    sessionId: value.sessionId,
    items,
    olderPageToken,
  };
}

export function parseSessionSnapshot(
  value: unknown,
  expectedSessionId: string,
): SessionSnapshot | null {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ['sessionId', 'cursor', 'items', 'olderPageToken'])
  ) {
    return null;
  }
  const cursor = parseSessionCursor(value.cursor);
  const body = parseSnapshotBody(
    {
      sessionId: value.sessionId,
      items: value.items,
      olderPageToken: value.olderPageToken,
    },
    expectedSessionId,
  );
  if (!cursor || !body) return null;
  return Object.freeze({ ...body, cursor });
}

export function parseSessionSnapshotEventPage(
  value: unknown,
  expectedSessionId: string,
  cursor: StreamCursor,
): SessionSnapshot | null {
  const body = parseSnapshotBody(value, expectedSessionId);
  return body ? Object.freeze({ ...body, cursor }) : null;
}

export function parseSessionHistoryPage(
  value: unknown,
  expectedSessionId: string,
): SessionHistoryPage | null {
  return parseSnapshotBody(value, expectedSessionId);
}

export function parseSessionDelta(value: unknown): SessionDelta | null {
  if (!isRecord(value)) return null;
  if (value.kind === 'item.upsert') {
    if (!hasOnlyKeys(value, ['kind', 'item', 'beforeItemId'])) return null;
    if (
      value.beforeItemId !== null &&
      (typeof value.beforeItemId !== 'string' ||
        !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value.beforeItemId))
    ) {
      return null;
    }
    const item = parseSessionTranscriptItem(value.item);
    return item
      ? Object.freeze({
          kind: 'item.upsert',
          item,
          beforeItemId: value.beforeItemId,
        })
      : null;
  }
  if (value.kind === 'item.remove') {
    if (!hasOnlyKeys(value, ['kind', 'itemId']) || !isSafeId(value.itemId)) return null;
    return Object.freeze({ kind: 'item.remove', itemId: value.itemId });
  }
  return null;
}

export function parseSessionStreamEvent(value: unknown): StreamEvent | null {
  const result = validateStreamEvent(value);
  if (!result.ok || result.value.topic !== SESSION_TRANSCRIPT_TOPIC) return null;
  return result.value;
}
