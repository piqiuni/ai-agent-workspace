export interface BoundedCacheOptions<V> {
  maxEntries: number;
  /** Optional approximate byte budget. The newest entry is always retained. */
  maxBytes?: number;
  sizeOf?: (value: V) => number;
}

/**
 * Insertion-ordered LRU for process-local caches. Reads refresh recency, so the
 * eviction order is deterministic: oldest touched entry first.
 */
export class BoundedCache<K, V> {
  private readonly entries = new Map<K, V>();
  private readonly sizes = new Map<K, number>();
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly sizeOf: (value: V) => number;
  private bytes = 0;

  constructor(options: BoundedCacheOptions<V>) {
    this.maxEntries = Math.max(1, Math.trunc(options.maxEntries));
    this.maxBytes = options.maxBytes === undefined ? 0 : Math.max(0, options.maxBytes);
    this.sizeOf = options.sizeOf ?? (() => 0);
  }

  get size(): number {
    return this.entries.size;
  }

  get byteSize(): number {
    return this.bytes;
  }

  get(key: K): V | undefined {
    const value = this.entries.get(key);
    if (value === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }

  has(key: K): boolean {
    return this.entries.has(key);
  }

  set(key: K, value: V): void {
    this.remove(key);
    const size = this.sizeOf(value);
    this.entries.set(key, value);
    this.sizes.set(key, size);
    this.bytes += size;
    this.enforce();
  }

  /** Refresh recency after a mutation whose size could have changed. */
  touch(key: K): void {
    const value = this.entries.get(key);
    if (value === undefined) return;
    this.entries.delete(key);
    this.entries.set(key, value);
    const size = this.sizeOf(value);
    this.bytes += size - (this.sizes.get(key) ?? 0);
    this.sizes.set(key, size);
    this.enforce();
  }

  delete(key: K): boolean {
    return this.remove(key);
  }

  clear(): void {
    this.entries.clear();
    this.sizes.clear();
    this.bytes = 0;
  }

  keys(): K[] {
    return [...this.entries.keys()];
  }

  values(): V[] {
    return [...this.entries.values()];
  }

  private remove(key: K): boolean {
    const value = this.entries.get(key);
    if (value === undefined) return false;
    this.entries.delete(key);
    this.bytes = Math.max(0, this.bytes - (this.sizes.get(key) ?? 0));
    this.sizes.delete(key);
    return true;
  }

  private enforce(): void {
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as K | undefined;
      if (oldest === undefined) return;
      this.remove(oldest);
    }
    while (this.maxBytes > 0 && this.bytes > this.maxBytes && this.entries.size > 1) {
      const oldest = this.entries.keys().next().value as K | undefined;
      if (oldest === undefined) return;
      this.remove(oldest);
    }
  }
}
