import type { AgentMessageEvent } from "./contracts.js";

type Listener = (event: AgentMessageEvent) => void;

const listeners = new Map<string, Set<Listener>>();

function key(userId: string, messageId: string): string {
  return `${userId}\u0000${messageId}`;
}

export function publishAgentMessageEvent(
  userId: string,
  event: AgentMessageEvent,
): void {
  const keyValue = key(userId, event.messageId);
  for (const listener of listeners.get(keyValue) ?? []) {
    try {
      listener(event);
    } catch {
      /* one observer must not break durable event publication */
    }
  }
}

export function subscribeAgentMessageEvents(
  userId: string,
  messageId: string,
  listener: Listener,
): () => void {
  const keyValue = key(userId, messageId);
  const entries = listeners.get(keyValue) ?? new Set<Listener>();
  entries.add(listener);
  listeners.set(keyValue, entries);
  return () => {
    entries.delete(listener);
    if (entries.size === 0) listeners.delete(keyValue);
  };
}
