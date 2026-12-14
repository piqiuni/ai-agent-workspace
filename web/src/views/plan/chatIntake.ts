import { request, jsonBody } from '../../lib/api/core';
import type { WorkItem } from '../../lib/api';

export interface ChatSource { sessionId: string; turnId: string; itemId: string }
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
  try { return JSON.parse(localStorage.getItem(key(userId, projectId)) || 'null') as ChatIntakeDraft | null; }
  catch { return null; }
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
