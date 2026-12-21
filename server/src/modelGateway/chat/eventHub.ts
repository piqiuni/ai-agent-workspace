import type { ModelAttemptEvent } from "./events.js";
import type { ModelChatEventListener } from "./types.js";

function keyOf(userId: string, attemptId: string): string {
  return `${userId}\u0000${attemptId}`;
}

export class ModelChatEventHub {
  private readonly listeners = new Map<string, Set<ModelChatEventListener>>();

  subscribe(
    userId: string,
    attemptId: string,
    listener: ModelChatEventListener,
  ): () => void {
    const key = keyOf(userId, attemptId);
    let bucket = this.listeners.get(key);
    if (!bucket) {
      bucket = new Set();
      this.listeners.set(key, bucket);
    }
    bucket.add(listener);
    return () => {
      const current = this.listeners.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(key);
    };
  }

  publish(userId: string, attemptId: string, event: ModelAttemptEvent): void {
    const bucket = this.listeners.get(keyOf(userId, attemptId));
    if (!bucket) return;
    for (const listener of [...bucket]) {
      try {
        listener(event);
      } catch {
        // A disconnected stream must not fail the persisted model attempt.
      }
    }
  }
}
