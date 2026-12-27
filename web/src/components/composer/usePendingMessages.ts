import { useEffect, useRef, useState } from 'react';
import type { MediaRef } from '../../lib/api';
import type { AutomationContextChip } from './AutomationMentionChips';
import { desktopBridge } from '../../lib/desktop';

export interface PendingMessage {
  id: string;
  text: string;
  attachments: MediaRef[];
  citationSnapshotIds?: string[];
  workspaceMentions?: Array<{ path: string; kind: 'file' | 'dir' }>;
  automationChips?: AutomationContextChip[];
  projectSelection?: { projectId: string; selectionId: string };
  queued?: boolean;
}

export function pendingMessagesKey(userId: string | null | undefined, hostId: string | null, sessionId: string | null) {
  return hostId && sessionId ? `codex.pending.v2:${JSON.stringify([userId, hostId, sessionId])}` : '';
}

const changes = new EventTarget();

// The parent remounts on scope changes. A late response may still update its
// original queue after the user has reopened the same session.
export function usePendingMessages(userId: string | null | undefined, hostId: string | null, sessionId: string | null) {
  const key = pendingMessagesKey(userId, hostId, sessionId);
  const current = useRef<PendingMessage[]>([]);
  const read = (): PendingMessage[] => {
    if (!key) return [];
    try {
      const raw = desktopBridge.storage.getItem(key);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((item) =>
        typeof item?.id === 'string' && typeof item.text === 'string' && Array.isArray(item.attachments)) : [];
    } catch {
      return current.current;
    }
  };
  const [pending, setPending] = useState(read);
  current.current = pending;
  useEffect(() => {
    const refresh = () => setPending(read());
    changes.addEventListener(key, refresh);
    return () => changes.removeEventListener(key, refresh);
  }, [key]);
  const store = (change: PendingMessage[] | ((items: PendingMessage[]) => PendingMessage[])) => {
    if (!key) return;
    const next = typeof change === 'function' ? change(read()) : change;
    current.current = next;
    setPending(next);
    try {
      if (next.length) desktopBridge.storage.setItem(key, JSON.stringify(next));
      else desktopBridge.storage.removeItem(key);
      changes.dispatchEvent(new Event(key));
    } catch {
      /* Keep the current session usable with storage disabled. */
    }
  };
  return [pending, store] as const;
}
