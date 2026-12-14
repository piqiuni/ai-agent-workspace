import { request, jsonBody } from '../../lib/api/core';
import type { WorkItem } from '../../lib/api';
import { PROVIDER_IDS } from '../../../../server/src/contracts';

export interface ChatSource { hostId: string; provider: string; sessionId: string; turnId: string; itemId: string }
export interface ChatIntakeDraft {
  operationId: string;
  mode: 'inbox' | 'new' | 'append';
  title: string;
  snapshot: string;
  source: ChatSource;
  targetRef: string;
  submitted: boolean;
}
export const CHAT_COLLECT_EVENT = 'sovrel:pm-chat-collect';

export function captureMessageText(container: Element, fallback: string, selection = window.getSelection()): string {
  if (selection && selection.rangeCount > 0 && !selection.isCollapsed) {
    const range = selection.getRangeAt(0);
    if (container.contains(range.startContainer) && container.contains(range.endContainer)) {
      return selection.toString().slice(0, 32_000);
    }
  }
  return fallback.slice(0, 32_000);
}

export function collectChatMessage(button: HTMLElement, fallback: string, itemId: string, sessionId = '') {
  const turn = button.closest('section.turn');
  let message = button.closest('[data-transcript-item]') ??
    Array.from(turn?.querySelectorAll('[data-transcript-item]') ?? []).find(node =>
      node.getAttribute('data-transcript-item') === itemId);
  const selection = window.getSelection();
  if (!button.closest('[data-transcript-item]') && selection?.rangeCount && !selection.isCollapsed) {
    const range = selection.getRangeAt(0);
    const start = range.startContainer.parentElement?.closest('[data-transcript-item]');
    const end = range.endContainer.parentElement?.closest('[data-transcript-item]');
    if (start && start === end && turn?.contains(start)) {
      message = start;
      itemId = start.getAttribute('data-transcript-item') ?? itemId;
    }
  }
  if (!message) return;
  const source: ChatSource = {
    hostId: button.closest('[data-source-host]')?.getAttribute('data-source-host') ??
      button.closest('[data-host-id]')?.getAttribute('data-host-id') ?? '',
    provider: button.closest('[data-segment-provider]')?.getAttribute('data-segment-provider') ??
      button.closest('[data-source-provider]')?.getAttribute('data-source-provider') ?? '',
    sessionId: sessionId || turn?.getAttribute('data-source-session') || '',
    turnId: turn?.getAttribute('data-turn-id') || '',
    itemId,
  };
  window.dispatchEvent(new CustomEvent(CHAT_COLLECT_EVENT, {
    detail: { source, snapshot: captureMessageText(message, fallback) },
  }));
}

export function freshChatDraft(source: ChatSource, snapshot: string): ChatIntakeDraft {
  return { operationId: crypto.randomUUID(), mode: 'inbox', title: snapshot.split(/\r?\n/)[0]!.slice(0, 100),
    snapshot, source, targetRef: '', submitted: false };
}
const key = (userId: string, projectId: string) => `sovrel:chat-intake:v1:${JSON.stringify([userId, projectId])}`;
export function loadChatDraft(userId: string, projectId: string): ChatIntakeDraft | null {
  if (!userId || !projectId) return null;
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key(userId, projectId)) || 'null');
    if (!value || typeof value !== 'object') return null;
    const draft = value as ChatIntakeDraft;
    const bounded = (v: unknown, max: number) => typeof v === 'string' && v.length <= max;
    if (!bounded(draft.operationId, 128) || !['inbox', 'new', 'append'].includes(draft.mode)
      || !bounded(draft.title, 300) || !bounded(draft.snapshot, 32000) || !bounded(draft.targetRef, 256)
      || typeof draft.submitted !== 'boolean' || !draft.source
      || !['hostId', 'provider', 'sessionId', 'turnId', 'itemId'].every(field =>
        bounded(draft.source[field as keyof ChatSource], 1024))) return null;
    return draft;
  }
  catch { return null; }
}

function decodeMetadata(encoded: string | undefined, max: number): string | null {
  if (!encoded || encoded.length > Math.ceil(max * 4 / 3) + 4 || encoded.length % 4 === 1) return null;
  try {
    const bytes = Uint8Array.from(atob(encoded.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch { return null; }
}
export function chatSourceFromBody(body: string): ChatSource | null {
  const encoded = /<!-- sovrel-chat-reference:([A-Za-z0-9_-]+) -->/.exec(body)?.[1];
  const decoded = decodeMetadata(encoded, 20_000);
  if (!decoded) return null;
  try {
    const source = JSON.parse(decoded) as ChatSource;
    return source && ['hostId', 'provider', 'sessionId', 'turnId', 'itemId'].every(field =>
      typeof source[field as keyof ChatSource] === 'string' &&
      source[field as keyof ChatSource].length > 0 && source[field as keyof ChatSource].length <= 1024)
      && PROVIDER_IDS.some(provider => provider === source.provider) ? source : null;
  } catch { return null; }
}
export function chatSnapshotFromBody(body: string): string {
  return body.replace(/<!-- sovrel-chat-(?:source|reference|snapshot):[^>]* -->\r?\n?/g, '')
    .replace(/<!-- sovrel-chat-snapshot-end -->/g, '');
}
export function saveChatDraft(userId: string, projectId: string, draft: ChatIntakeDraft | null) {
  if (!userId || !projectId) return;
  try {
    if (draft) localStorage.setItem(key(userId, projectId), JSON.stringify(draft));
    else localStorage.removeItem(key(userId, projectId));
  } catch { /* Keep the in-memory draft if browser storage is unavailable. */ }
}
export function submitChatDraft(projectId: string, draft: ChatIntakeDraft): Promise<{ item: WorkItem; duplicate: boolean }> {
  return request(`/projects/${encodeURIComponent(projectId)}/pm/chat-intake`, jsonBody(draft));
}
