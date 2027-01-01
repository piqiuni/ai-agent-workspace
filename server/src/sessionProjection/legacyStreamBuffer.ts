import { BoundedCache } from "../boundedCache.js";

export interface LegacyStreamBuffer {
  nextId: number;
  events: Array<{ id: number; raw: string }>;
  bytes: number;
  epoch: string | null;
  selectEpoch(epoch: string | null | undefined): void;
  push(rawBody: string): { id: number; raw: string };
}

const MAX_EVENTS = 200;
const buffers = new BoundedCache<string, LegacyStreamBuffer>({
  maxEntries: 64,
  maxBytes: 4 * 1024 * 1024,
  sizeOf: (buffer) => buffer.bytes + 256,
});

export function legacyStreamBuffer(key: string): LegacyStreamBuffer {
  const existing = buffers.get(key);
  if (existing) return existing;
  const created: LegacyStreamBuffer = {
    nextId: 0,
    events: [],
    bytes: 0,
    epoch: null,
    selectEpoch(epoch: string | null | undefined) {
      const next = epoch?.trim();
      if (!next || next === this.epoch) return;
      if (this.epoch !== null) {
        this.events = [];
        this.bytes = 0;
      }
      this.epoch = next;
    },
    push(rawBody: string) {
      this.nextId += 1;
      const raw = `id: ${this.nextId}\n${rawBody}`;
      this.events.push({ id: this.nextId, raw });
      this.bytes += raw.length;
      while (this.events.length > MAX_EVENTS) {
        const removed = this.events.shift();
        if (removed) this.bytes = Math.max(0, this.bytes - removed.raw.length);
      }
      buffers.touch(key);
      return { id: this.nextId, raw };
    },
  };
  buffers.set(key, created);
  return created;
}
