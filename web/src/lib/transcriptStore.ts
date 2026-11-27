import type { Item, Turn } from './api';

export interface TurnView {
  id: string;
  status: string;
  startedAt: number | null;
  completedAt: number | null;
  itemIds: string[];
}

type ItemListener = (item: Item) => void;

/**
 * Keeps streaming item text outside the transcript list state. A token update
 * notifies only the mounted item component; the turn/item ordering changes
 * state only when an item is appended or a turn changes.
 */
export class TranscriptStore {
  private items = new Map<string, Item>();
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
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(id);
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
      itemIds,
    };

    if (existingIndex >= 0) {
      this.structure = this.structure.map((view, index) =>
        index === existingIndex ? next : view,
      );
    } else {
      this.structure = [...this.structure, next];
    }

    if (existingIndex < 0 || additions.length > 0) {
      this.emitStructure();
    } else {
      this.notifyExisting();
    }
    for (const itemId of additions) {
      this.notify(itemId, this.items.get(itemId));
    }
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
      if (!item) continue;
      for (const listener of set) listener(item);
    }
  }

  private notify(id: string, item: Item | undefined): void {
    if (!item) return;
    const set = this.listeners.get(id);
    if (!set) return;
    for (const listener of set) listener(item);
  }

  private emitStructure(): void {
    this.onStructure?.(this.structure);
  }
}
