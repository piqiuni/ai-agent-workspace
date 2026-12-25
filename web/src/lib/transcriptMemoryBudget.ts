import { MEMORY_TRIM_EVENT } from './transcriptWindow';

/**
 * Renderer memory budgets for subagent transcripts and cached file diffs.
 * Unopened subagents retain only compact metadata stubs so background subagent
 * fan-out does not accumulate full transcripts in the WebView heap.
 */
export const DEFAULT_MAX_OPEN_SUBAGENT_TRANSCRIPTS = 3;
export const DEFAULT_MAX_SUBAGENT_TRANSCRIPT_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_DIFF_CACHE_ENTRIES = 32;
export const DEFAULT_MAX_DIFF_CACHE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_SINGLE_DIFF_BYTES = 512 * 1024;
export const DEFAULT_SUBAGENT_STUB_PREVIEW_CHARS = 240;

const utf8Encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

export function estimateUtf8Bytes(text: string): number {
  if (!text) return 0;
  return utf8Encoder ? utf8Encoder.encode(text).byteLength : text.length * 2;
}

export function estimateValueBytes(value: unknown): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'string') return estimateUtf8Bytes(value);
  if (typeof value === 'number' || typeof value === 'boolean') return 8;
  try {
    return estimateUtf8Bytes(JSON.stringify(value));
  } catch {
    return 1024;
  }
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean; originalBytes: number; storedBytes: number } {
  const originalBytes = estimateUtf8Bytes(text);
  if (originalBytes <= maxBytes) {
    return { text, truncated: false, originalBytes, storedBytes: originalBytes };
  }
  let low = 0;
  let high = Math.min(text.length, maxBytes);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateUtf8Bytes(text.slice(0, mid)) <= maxBytes) low = mid;
    else high = mid - 1;
  }
  let end = low;
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  const sliced = text.slice(0, end);
  return {
    text: sliced,
    truncated: true,
    originalBytes,
    storedBytes: estimateUtf8Bytes(sliced),
  };
}

export interface SubagentTurnLike {
  id: string;
  items?: readonly { text?: string | null }[];
}

export interface SubagentMetadataStub {
  id: string;
  title: string | null;
  status: string;
  turnCount: number;
  itemCount: number;
  preview: string;
  updatedAt: number;
  opened: boolean;
  fullRetained: boolean;
}

export interface SubagentTranscriptBudgetOptions {
  maxOpenTranscripts?: number;
  maxTotalBytes?: number;
  maxPreviewChars?: number;
}

interface SubagentEntry<TTurn extends SubagentTurnLike> {
  stub: SubagentMetadataStub;
  turns: TTurn[] | null;
  bytes: number;
}

function extractPreview<TTurn extends SubagentTurnLike>(
  turns: readonly TTurn[],
  maxPreviewChars: number,
): { turnCount: number; itemCount: number; preview: string } {
  let itemCount = 0;
  let preview = '';
  for (const turn of turns) {
    const items = Array.isArray(turn.items) ? turn.items : [];
    itemCount += items.length;
    for (const item of items) {
      const text = typeof item?.text === 'string' ? item.text.trim() : '';
      if (text) preview = text;
    }
  }
  if (preview.length > maxPreviewChars) {
    preview = preview.slice(0, maxPreviewChars);
  }
  return { turnCount: turns.length, itemCount, preview };
}

export class SubagentTranscriptBudget<TTurn extends SubagentTurnLike = SubagentTurnLike> {
  private readonly entries = new Map<string, SubagentEntry<TTurn>>();
  private readonly lruOrder: string[] = [];
  private readonly maxOpenTranscripts: number;
  private readonly maxTotalBytes: number;
  private readonly maxPreviewChars: number;
  private activeId: string | null = null;
  private totalBytes = 0;

  constructor(options: SubagentTranscriptBudgetOptions = {}) {
    this.maxOpenTranscripts = Math.max(
      1,
      Math.trunc(options.maxOpenTranscripts ?? DEFAULT_MAX_OPEN_SUBAGENT_TRANSCRIPTS),
    );
    this.maxTotalBytes = Math.max(
      1024,
      Math.trunc(options.maxTotalBytes ?? DEFAULT_MAX_SUBAGENT_TRANSCRIPT_BYTES),
    );
    this.maxPreviewChars = Math.max(
      32,
      Math.trunc(options.maxPreviewChars ?? DEFAULT_SUBAGENT_STUB_PREVIEW_CHARS),
    );
  }

  recordMetadata(
    id: string,
    meta: { title?: string | null; status?: string; turnCount?: number; itemCount?: number; preview?: string; updatedAt?: number },
  ): SubagentMetadataStub {
    const existing = this.entries.get(id);
    const preview =
      meta.preview !== undefined
        ? meta.preview.slice(0, this.maxPreviewChars)
        : (existing?.stub.preview ?? '');
    const stub: SubagentMetadataStub = {
      id,
      title: meta.title !== undefined ? meta.title : (existing?.stub.title ?? null),
      status: meta.status ?? existing?.stub.status ?? 'unknown',
      turnCount: meta.turnCount ?? existing?.stub.turnCount ?? 0,
      itemCount: meta.itemCount ?? existing?.stub.itemCount ?? 0,
      preview,
      updatedAt: meta.updatedAt ?? Date.now(),
      opened: existing?.stub.opened ?? false,
      fullRetained: existing?.turns !== null && existing?.turns !== undefined,
    };
    if (existing) {
      existing.stub = stub;
    } else {
      this.entries.set(id, { stub, turns: null, bytes: 0 });
    }
    return { ...stub };
  }

  openSubagent(id: string, makeActive = true): void {
    const entry = this.entries.get(id);
    if (entry) {
      entry.stub.opened = true;
    } else {
      this.entries.set(id, {
        stub: {
          id,
          title: null,
          status: 'unknown',
          turnCount: 0,
          itemCount: 0,
          preview: '',
          updatedAt: Date.now(),
          opened: true,
          fullRetained: false,
        },
        turns: null,
        bytes: 0,
      });
    }
    if (makeActive) this.activeId = id;
    this.touchLru(id);
  }

  setActiveSubagent(id: string | null): void {
    this.activeId = id;
    if (id && this.entries.has(id)) {
      this.entries.get(id)!.stub.opened = true;
      this.touchLru(id);
    }
  }

  closeSubagent(id: string): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    entry.stub.opened = false;
    if (this.activeId === id) this.activeId = null;
    return this.dropFull(entry);
  }

  /**
   * Unopened subagents are summarized into a bounded stub and their full turns
   * array is discarded immediately without contributing to heap retention.
   */
  ingestTranscript(
    id: string,
    turns: readonly TTurn[],
    meta: { title?: string | null; status?: string; updatedAt?: number } = {},
  ): { retainedFull: boolean; evictedIds: string[] } {
    const summary = extractPreview(turns, this.maxPreviewChars);
    const existing = this.entries.get(id);
    const isOpened = Boolean(existing?.stub.opened || this.activeId === id);

    const stub: SubagentMetadataStub = {
      id,
      title: meta.title !== undefined ? meta.title : (existing?.stub.title ?? null),
      status: meta.status ?? existing?.stub.status ?? 'unknown',
      turnCount: summary.turnCount,
      itemCount: summary.itemCount,
      preview: summary.preview,
      updatedAt: meta.updatedAt ?? Date.now(),
      opened: isOpened,
      fullRetained: false,
    };

    if (!isOpened) {
      if (existing) {
        this.dropFull(existing);
        existing.stub = stub;
      } else {
        this.entries.set(id, { stub, turns: null, bytes: 0 });
      }
      return { retainedFull: false, evictedIds: [] };
    }

    const bytes = estimateValueBytes(turns);
    const entry: SubagentEntry<TTurn> = existing ?? { stub, turns: null, bytes: 0 };
    this.totalBytes = Math.max(0, this.totalBytes - entry.bytes) + bytes;
    entry.turns = [...turns];
    entry.bytes = bytes;
    stub.fullRetained = true;
    entry.stub = stub;
    this.entries.set(id, entry);
    this.touchLru(id);
    const evictedIds = this.enforce();
    return { retainedFull: entry.turns !== null, evictedIds };
  }

  getStub(id: string): SubagentMetadataStub | null {
    const entry = this.entries.get(id);
    return entry ? { ...entry.stub } : null;
  }

  getFullTranscript(id: string): readonly TTurn[] | null {
    const entry = this.entries.get(id);
    if (!entry || entry.turns === null) return null;
    this.touchLru(id);
    return entry.turns;
  }

  listStubs(): SubagentMetadataStub[] {
    return [...this.entries.values()].map((entry) => ({ ...entry.stub }));
  }

  trim(options: { keepActive?: boolean } = {}): { evictedCount: number; freedBytes: number } {
    const keepActive = options.keepActive ?? true;
    let evictedCount = 0;
    let freedBytes = 0;
    for (const [id, entry] of this.entries) {
      if (keepActive && id === this.activeId) continue;
      if (entry.turns === null) continue;
      freedBytes += entry.bytes;
      this.dropFull(entry);
      evictedCount += 1;
    }
    return { evictedCount, freedBytes };
  }

  stats(): {
    stubCount: number;
    fullCount: number;
    totalBytes: number;
    activeId: string | null;
    maxOpenTranscripts: number;
    maxTotalBytes: number;
  } {
    let fullCount = 0;
    for (const entry of this.entries.values()) {
      if (entry.turns !== null) fullCount += 1;
    }
    return {
      stubCount: this.entries.size,
      fullCount,
      totalBytes: this.totalBytes,
      activeId: this.activeId,
      maxOpenTranscripts: this.maxOpenTranscripts,
      maxTotalBytes: this.maxTotalBytes,
    };
  }

  private touchLru(id: string): void {
    const index = this.lruOrder.indexOf(id);
    if (index >= 0) this.lruOrder.splice(index, 1);
    this.lruOrder.push(id);
  }

  private dropFull(entry: SubagentEntry<TTurn>): boolean {
    if (entry.turns === null) return false;
    this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
    entry.turns = null;
    entry.bytes = 0;
    entry.stub.fullRetained = false;
    const index = this.lruOrder.indexOf(entry.stub.id);
    if (index >= 0) this.lruOrder.splice(index, 1);
    return true;
  }

  private enforce(): string[] {
    const evictedIds: string[] = [];
    const fullCount = (): number => {
      let count = 0;
      for (const entry of this.entries.values()) {
        if (entry.turns !== null) count += 1;
      }
      return count;
    };

    for (const id of [...this.lruOrder]) {
      if (fullCount() <= this.maxOpenTranscripts && this.totalBytes <= this.maxTotalBytes) {
        break;
      }
      if (id === this.activeId) continue;
      const entry = this.entries.get(id);
      if (entry && this.dropFull(entry)) {
        evictedIds.push(id);
      }
    }
    return evictedIds;
  }
}

export interface DiffCacheEntry {
  key: string;
  text: string;
  truncated: boolean;
  originalBytes: number;
  storedBytes: number;
  updatedAt: number;
}

export interface DiffCacheBudgetOptions {
  maxEntries?: number;
  maxTotalBytes?: number;
  maxSingleDiffBytes?: number;
}

export class DiffCacheBudget {
  private readonly entries = new Map<string, DiffCacheEntry>();
  private readonly maxEntries: number;
  private readonly maxTotalBytes: number;
  private readonly maxSingleDiffBytes: number;
  private totalBytes = 0;
  private pinnedKey: string | null = null;

  constructor(options: DiffCacheBudgetOptions = {}) {
    this.maxEntries = Math.max(
      1,
      Math.trunc(options.maxEntries ?? DEFAULT_MAX_DIFF_CACHE_ENTRIES),
    );
    this.maxTotalBytes = Math.max(
      1024,
      Math.trunc(options.maxTotalBytes ?? DEFAULT_MAX_DIFF_CACHE_BYTES),
    );
    this.maxSingleDiffBytes = Math.max(
      256,
      Math.trunc(options.maxSingleDiffBytes ?? DEFAULT_MAX_SINGLE_DIFF_BYTES),
    );
  }

  setPinnedKey(key: string | null): void {
    this.pinnedKey = key;
  }

  set(key: string, rawDiff: string, now = Date.now()): DiffCacheEntry {
    this.delete(key);
    const bounded = truncateUtf8(rawDiff, this.maxSingleDiffBytes);
    const entry: DiffCacheEntry = {
      key,
      text: bounded.text,
      truncated: bounded.truncated,
      originalBytes: bounded.originalBytes,
      storedBytes: bounded.storedBytes,
      updatedAt: now,
    };
    this.entries.set(key, entry);
    this.totalBytes += entry.storedBytes;
    this.enforce();
    return entry;
  }

  get(key: string): DiffCacheEntry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  delete(key: string): boolean {
    const entry = this.entries.get(key);
    if (!entry) return false;
    this.entries.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - entry.storedBytes);
    return true;
  }

  evictByPrefix(prefix: string): number {
    let evicted = 0;
    for (const key of [...this.entries.keys()]) {
      if (!key.startsWith(prefix) || key === this.pinnedKey) continue;
      if (this.delete(key)) evicted += 1;
    }
    return evicted;
  }

  trim(options: { keepPinned?: boolean } = {}): { evictedCount: number; freedBytes: number } {
    const keepPinned = options.keepPinned ?? true;
    let evictedCount = 0;
    let freedBytes = 0;
    for (const [key, entry] of [...this.entries]) {
      if (keepPinned && key === this.pinnedKey) continue;
      freedBytes += entry.storedBytes;
      this.delete(key);
      evictedCount += 1;
    }
    return { evictedCount, freedBytes };
  }

  stats(): {
    entries: number;
    totalBytes: number;
    maxEntries: number;
    maxTotalBytes: number;
    maxSingleDiffBytes: number;
  } {
    return {
      entries: this.entries.size,
      totalBytes: this.totalBytes,
      maxEntries: this.maxEntries,
      maxTotalBytes: this.maxTotalBytes,
      maxSingleDiffBytes: this.maxSingleDiffBytes,
    };
  }

  private enforce(): void {
    for (const key of [...this.entries.keys()]) {
      if (this.entries.size <= this.maxEntries && this.totalBytes <= this.maxTotalBytes) {
        break;
      }
      if (key === this.pinnedKey && this.entries.size > 1) continue;
      if (this.entries.size === 1) break;
      this.delete(key);
    }
  }
}

export function bindMemoryTrimEvent(handler: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => {};
  }
  const listener = (): void => {
    handler();
  };
  window.addEventListener(MEMORY_TRIM_EVENT, listener);
  return () => {
    window.removeEventListener(MEMORY_TRIM_EVENT, listener);
  };
}
