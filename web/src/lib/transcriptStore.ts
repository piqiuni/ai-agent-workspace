import type { Item, Turn } from './api';

export interface TurnView {
  id: string;
  status: string;
  startedAt: number | null;
  completedAt: number | null;
  durationMs?: number | null;
  outputDurationMs?: number | null;
  inputTokens?: number | null;
  cachedInputTokens?: number | null;
  cacheHitRate?: number | null;
  outputTokens?: number | null;
  tokensPerSecond?: number | null;
  itemIds: string[];
}

type ItemListener = (item: Item) => void;

function sameMediaRefs(
  left: Item['media'],
  right: Item['media'],
): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  return left.every((entry, index) => {
    const other = right[index];
    return (
      other !== undefined &&
      entry.url === other.url &&
      entry.name === other.name &&
      entry.mime === other.mime
    );
  });
}

function sameToolInfo(left: Item['tool'], right: Item['tool']): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.type === right.type &&
    left.name === right.name &&
    left.callId === right.callId &&
    left.status === right.status &&
    left.command === right.command &&
    left.cwd === right.cwd &&
    left.exitCode === right.exitCode &&
    left.durationMs === right.durationMs &&
    left.output === right.output &&
    left.stdout === right.stdout &&
    left.stderr === right.stderr &&
    left.error === right.error &&
    left.argumentsText === right.argumentsText &&
    left.truncated === right.truncated
  );
}

function sameRaw(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (
    !left ||
    !right ||
    typeof left !== 'object' ||
    typeof right !== 'object' ||
    Array.isArray(left) !== Array.isArray(right)
  ) {
    return false;
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false;
    return left.every((entry, index) => entry === right[index]);
  }
  const leftObj = left as Record<string, unknown>;
  const rightObj = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftObj);
  const rightKeys = Object.keys(rightObj);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every(
    (key) => Object.prototype.hasOwnProperty.call(rightObj, key) && leftObj[key] === rightObj[key],
  );
}

function sameItem(left: Item | undefined, right: Item): boolean {
  if (!left) return false;
  if (left === right) return true;
  return (
    left.id === right.id &&
    left.type === right.type &&
    left.text === right.text &&
    sameMediaRefs(left.media, right.media) &&
    sameMediaRefs(left.images, right.images) &&
    sameMediaRefs(left.videos, right.videos) &&
    sameToolInfo(left.tool, right.tool) &&
    sameRaw(left.raw, right.raw)
  );
}

/**
 * Keeps streaming item text outside the transcript list state. A token update
 * notifies only the mounted item component; the turn/item ordering changes
 * state only when an item is appended or a turn changes.
 */
export class TranscriptStore {
  private items = new Map<string, Item>();
  private lastNotified = new Map<string, Item>();
  private listeners = new Map<string, Set<ItemListener>>();
  private structure: TurnView[] = [];
  private onStructure: ((structure: TurnView[]) => void) | null = null;

  setStructureListener(listener: ((structure: TurnView[]) => void) | null): void {
    this.onStructure = listener;
  }

  getStructure(): TurnView[] {
    return this.structure;
  }

  getItem(id: string): Item | undefined {
    return this.items.get(id);
  }

  subscribeItem(id: string, listener: ItemListener): () => void {
    const set = this.listeners.get(id) ?? new Set<ItemListener>();
    set.add(listener);
    this.listeners.set(id, set);
    const current = this.items.get(id);
    if (current && !this.lastNotified.has(id)) {
      this.lastNotified.set(id, current);
    }
    return () => {
      set.delete(listener);
      if (set.size === 0) {
        this.listeners.delete(id);
        this.lastNotified.delete(id);
      }
    };
  }

  reset(turns: Turn[]): void {
    const previous = this.structure;
    this.items.clear();
    this.structure = turns.map((turn) => {
      const itemIds: string[] = [];
      for (const item of turn.items) {
        if (!this.items.has(item.id)) itemIds.push(item.id);
        this.items.set(item.id, item);
      }
      return {
        id: turn.id,
        status: turn.status,
        startedAt: turn.startedAt,
        completedAt: turn.completedAt,
        durationMs: turn.durationMs ?? null,
        outputDurationMs: turn.outputDurationMs ?? null,
        inputTokens: turn.inputTokens ?? null,
        cachedInputTokens: turn.cachedInputTokens ?? null,
        cacheHitRate: turn.cacheHitRate ?? null,
        outputTokens: turn.outputTokens ?? null,
        tokensPerSecond: turn.tokensPerSecond ?? null,
        itemIds,
      };
    });
    const changed =
      previous.length !== this.structure.length ||
      this.structure.some((view, index) => {
        const before = previous[index];
        if (!before) return true;
        return (
          before.id !== view.id ||
          before.status !== view.status ||
          before.startedAt !== view.startedAt ||
          before.completedAt !== view.completedAt ||
          before.durationMs !== view.durationMs ||
          before.outputDurationMs !== view.outputDurationMs ||
          before.inputTokens !== view.inputTokens ||
          before.cachedInputTokens !== view.cachedInputTokens ||
          before.cacheHitRate !== view.cacheHitRate ||
          before.outputTokens !== view.outputTokens ||
          before.tokensPerSecond !== view.tokensPerSecond ||
          before.itemIds.length !== view.itemIds.length ||
          before.itemIds.some((id, itemIndex) => id !== view.itemIds[itemIndex])
        );
      });
    if (changed) this.emitStructure();
    this.notifyExisting();
  }

  applyTurn(turn: Turn): void {
    const existingIndex = this.structure.findIndex((view) => view.id === turn.id);
    const itemIds: string[] = [];
    const additions: string[] = [];

    for (const item of turn.items) {
      if (!this.items.has(item.id)) additions.push(item.id);
      itemIds.push(item.id);
      this.items.set(item.id, item);
    }

    const next: TurnView = {
      id: turn.id,
      status: turn.status,
      startedAt: turn.startedAt,
      completedAt: turn.completedAt,
      durationMs: turn.durationMs ?? null,
      outputDurationMs: turn.outputDurationMs ?? null,
      inputTokens: turn.inputTokens ?? null,
      cachedInputTokens: turn.cachedInputTokens ?? null,
      cacheHitRate: turn.cacheHitRate ?? null,
      outputTokens: turn.outputTokens ?? null,
      tokensPerSecond: turn.tokensPerSecond ?? null,
      itemIds,
    };

    const prev = existingIndex >= 0 ? this.structure[existingIndex] : null;
    const metadataChanged =
      !prev ||
      prev.status !== next.status ||
      prev.startedAt !== next.startedAt ||
      prev.completedAt !== next.completedAt ||
      prev.durationMs !== next.durationMs ||
      prev.outputDurationMs !== next.outputDurationMs ||
      prev.inputTokens !== next.inputTokens ||
      prev.cachedInputTokens !== next.cachedInputTokens ||
      prev.cacheHitRate !== next.cacheHitRate ||
      prev.outputTokens !== next.outputTokens ||
      prev.tokensPerSecond !== next.tokensPerSecond ||
      prev.itemIds.length !== next.itemIds.length ||
      prev.itemIds.some((id, itemIndex) => id !== next.itemIds[itemIndex]);

    if (existingIndex >= 0) {
      this.structure = this.structure.map((view, index) =>
        index === existingIndex ? next : view,
      );
    } else {
      this.structure = [...this.structure, next];
    }

    if (existingIndex < 0 || additions.length > 0 || metadataChanged) {
      this.emitStructure();
    } else {
      this.notifyExisting();
    }
    for (const itemId of additions) {
      this.notify(itemId, this.items.get(itemId));
    }
  }

  /**
   * Merge an older/fuller history batch with the current transcript without
   * dropping any newer live turns already present in memory.
   */
  mergeTurns(incoming: Turn[]): void {
    if (incoming.length === 0) return;
    const byId = new Map<string, TurnView>();
    const order: string[] = [];

    for (const turn of incoming) {
      const itemIds: string[] = [];
      const seen = new Set<string>();
      for (const item of turn.items) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          itemIds.push(item.id);
        }
        // A historical read can finish after a live token update.
        if (!this.items.has(item.id)) this.items.set(item.id, item);
      }
      if (!byId.has(turn.id)) order.push(turn.id);
      byId.set(turn.id, {
        id: turn.id,
        status: turn.status,
        startedAt: turn.startedAt,
        completedAt: turn.completedAt,
        durationMs: turn.durationMs ?? null,
        outputDurationMs: turn.outputDurationMs ?? null,
        inputTokens: turn.inputTokens ?? null,
        cachedInputTokens: turn.cachedInputTokens ?? null,
        cacheHitRate: turn.cacheHitRate ?? null,
        outputTokens: turn.outputTokens ?? null,
        tokensPerSecond: turn.tokensPerSecond ?? null,
        itemIds,
      });
    }

    for (const existing of this.structure) {
      if (!byId.has(existing.id)) {
        order.push(existing.id);
        byId.set(existing.id, existing);
      } else {
        const merged = byId.get(existing.id)!;
        const combinedIds = [...merged.itemIds];
        for (const itemId of existing.itemIds) {
          if (!combinedIds.includes(itemId)) combinedIds.push(itemId);
        }
        byId.set(existing.id, {
          ...merged,
          status: existing.status || merged.status,
          startedAt: existing.startedAt ?? merged.startedAt,
          completedAt: existing.completedAt ?? merged.completedAt,
          durationMs: existing.durationMs ?? merged.durationMs,
          outputDurationMs: existing.outputDurationMs ?? merged.outputDurationMs,
          inputTokens: existing.inputTokens ?? merged.inputTokens,
          cachedInputTokens: existing.cachedInputTokens ?? merged.cachedInputTokens,
          cacheHitRate: existing.cacheHitRate ?? merged.cacheHitRate,
          outputTokens: existing.outputTokens ?? merged.outputTokens,
          tokensPerSecond: existing.tokensPerSecond ?? merged.tokensPerSecond,
          itemIds: combinedIds,
        });
      }
    }

    this.structure = order.map((id) => byId.get(id)!);
    this.emitStructure();
    this.notifyExisting();
  }

  /** A reconnect sends a recent suffix, not an older page. Keep the loaded prefix first. */
  refreshSnapshot(turns: Turn[]): void {
    if (!turns.length) return;
    const incoming = new Set(turns.map(turn => turn.id));
    const retained = this.structure.filter(turn => !incoming.has(turn.id));
    const prefix = retained.map(({ itemIds, ...turn }) => ({
      ...turn,
      items: itemIds.flatMap(id => this.items.get(id) ?? []),
    }));
    this.reset([...prefix, ...turns]);
  }

  setTurnStatus(turnId: string, status: string): void {
    const index = this.structure.findIndex((view) => view.id === turnId);
    if (index < 0) return;
    const view = this.structure[index];
    if (!view || view.status === status) return;
    this.structure = this.structure.map((candidate, candidateIndex) =>
      candidateIndex === index ? { ...candidate, status } : candidate,
    );
    this.emitStructure();
  }

  upsertItem(turnId: string, item: Item): void {
    const index = this.structure.findIndex((view) => view.id === turnId);
    if (index < 0) {
      this.applyTurn({
        id: turnId,
        status: 'running',
        startedAt: null,
        completedAt: null,
        items: [item],
      });
      return;
    }

    const view = this.structure[index];
    if (!view) return;
    this.items.set(item.id, item);

    if (!view.itemIds.includes(item.id)) {
      this.structure = this.structure.map((candidate, candidateIndex) =>
        candidateIndex === index
          ? { ...candidate, itemIds: [...candidate.itemIds, item.id] }
          : candidate,
      );
      this.emitStructure();
    }
    this.notify(item.id, item);
  }

  private notifyExisting(): void {
    for (const [id, set] of this.listeners) {
      const item = this.items.get(id);
      if (!item) {
        this.lastNotified.delete(id);
        continue;
      }
      if (sameItem(this.lastNotified.get(id), item)) continue;
      this.lastNotified.set(id, item);
      for (const listener of set) listener(item);
    }
  }

  private notify(id: string, item: Item | undefined): void {
    if (!item) return;
    this.lastNotified.set(id, item);
    const set = this.listeners.get(id);
    if (!set) return;
    for (const listener of set) listener(item);
  }

  private emitStructure(): void {
    this.onStructure?.(this.structure);
  }
}
