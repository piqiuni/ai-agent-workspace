export interface ItemBatcher<T extends { id: string }> {
  enqueue(turnId: string, item: T): void;
  flush(): void;
  dispose(): void;
}

/**
 * Coalesces rapid SSE item updates per animation frame so high-frequency token
 * streams trigger at most one store upsert per item per frame. Falls back to
 * synchronous delivery when requestAnimationFrame is unavailable (SSR / Node).
 */
export function createItemBatcher<T extends { id: string }>(
  apply: (turnId: string, item: T) => void,
): ItemBatcher<T> {
  const pending = new Map<string, { turnId: string; item: T }>();
  let rafId: number | null = null;

  const flush = (): void => {
    if (rafId !== null) {
      globalThis.cancelAnimationFrame?.(rafId);
      rafId = null;
    }
    if (pending.size === 0) return;
    const entries = [...pending.values()];
    pending.clear();
    for (const entry of entries) {
      apply(entry.turnId, entry.item);
    }
  };

  const enqueue = (turnId: string, item: T): void => {
    if (typeof globalThis.requestAnimationFrame !== 'function') {
      apply(turnId, item);
      return;
    }
    pending.set(item.id, { turnId, item });
    if (rafId === null) {
      rafId = globalThis.requestAnimationFrame(flush);
    }
  };

  const dispose = (): void => {
    if (rafId !== null) {
      globalThis.cancelAnimationFrame?.(rafId);
      rafId = null;
    }
    pending.clear();
  };

  return { enqueue, flush, dispose };
}
