import { useCallback, useEffect, useState } from 'react';
import type { ChatSource } from './chatIntake';
import type { SessionSummary } from '../../lib/api';

export const CHAT_SOURCE_LOCATE_EVENT = 'sovrel:chat-source-locate';

export function useChatSourceNavigation(options: {
  sessions: Map<string, SessionSummary[]>;
  hostId: string | null; sessionId: string | null; provider: string;
  onOpen: (hostId: string, summary: SessionSummary) => void;
  onUnavailable: () => void;
}) {
  const [target, setTarget] = useState<ChatSource | null>(null);
  const matches = !target || (options.hostId === target.hostId &&
    options.sessionId === target.sessionId && options.provider === target.provider);
  useChatSourceLocation(matches ? target : null, options.onUnavailable);
  useEffect(() => { if (!matches) setTarget(null); }, [matches]);
  return useCallback((source: ChatSource) => {
    const indexed = options.sessions.get(source.hostId)?.find(entry =>
      entry.id === source.sessionId && entry.provider === source.provider && entry.hostId === source.hostId);
    if (!indexed) { setTarget(null); options.onUnavailable(); return; }
    options.onOpen(source.hostId, indexed);
    setTarget(source);
  }, [options.sessions, options.onOpen, options.onUnavailable]);
}

export function useChatSourceLocation(source: ChatSource | null, onUnavailable: () => void) {
  useEffect(() => {
    if (!source) return;
    const locate = () => {
      window.dispatchEvent(new CustomEvent(CHAT_SOURCE_LOCATE_EVENT, { detail: source }));
      const section = Array.from(document.querySelectorAll<HTMLElement>('section.turn[data-turn-id]')).find(node =>
        node.dataset.turnId === source.turnId && node.dataset.sourceSession === source.sessionId &&
        (node.closest('[data-source-host]')?.getAttribute('data-source-host') ??
          node.closest('[data-host-id]')?.getAttribute('data-host-id')) === source.hostId &&
        (node.closest('[data-segment-provider]')?.getAttribute('data-segment-provider') ??
          node.closest('[data-source-provider]')?.getAttribute('data-source-provider')) === source.provider);
      const item = Array.from(section?.querySelectorAll<HTMLElement>('[data-transcript-item]') ?? [])
        .find(node => node.dataset.transcriptItem === source.itemId);
      if (!item) return false;
      item.scrollIntoView({ block: 'center' });
      item.setAttribute('tabindex', '-1');
      item.focus({ preventScroll: true });
      return true;
    };
    const observer = new MutationObserver(() => { if (locate()) cleanup(); });
    const timeout = window.setTimeout(() => { cleanup(); if (!locate()) onUnavailable(); }, 8_000);
    const retry = window.setInterval(() => { if (locate()) cleanup(); }, 250);
    const cleanup = () => { observer.disconnect(); clearTimeout(timeout); clearInterval(retry); };
    observer.observe(document.body, { childList: true, subtree: true });
    if (locate()) cleanup();
    return cleanup;
  }, [source, onUnavailable]);
}
