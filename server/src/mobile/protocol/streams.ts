import { randomUUID } from "node:crypto";
import { DEFAULT_PROTOCOL_LIMITS, type JsonValue, type StreamCursor } from "@sovrel/mobile-contracts";
import { MobileProtocolError } from "./errors.js";
import type {
  PersistentReplayStream,
  ReplayLogEntry,
  StreamResumeResolution,
} from "./types.js";

export interface ReplayStreamOptions {
  readonly streamId: string;
  readonly topic: string;
  readonly target?: { readonly kind: string; readonly id: string };
  readonly snapshotPages?: readonly JsonValue[];
  readonly epoch?: string;
  readonly maxReplayEvents?: number;
  readonly maxReplayBytes?: number;
  readonly maxSnapshotPageBytes?: number;
  readonly randomUUID?: () => string;
}

export interface TestReplayStream extends PersistentReplayStream {
  replayBounds(): {
    readonly firstSeq: number | null;
    readonly lastSeq: number;
    readonly eventCount: number;
    readonly eventBytes: number;
  };
}

export class BoundedReplayStream implements TestReplayStream {
  readonly streamId: string;
  readonly topic: string;
  readonly target?: { readonly kind: string; readonly id: string };
  readonly limits = DEFAULT_PROTOCOL_LIMITS;

  private epoch: string;
  private seq = 0;
  private pages: readonly JsonValue[];
  private readonly entries = new Map<number, ReplayLogEntry>();
  private eventBytes = 0;
  private readonly listeners = new Set<() => void>();
  private readonly maxReplayEvents: number;
  private readonly maxReplayBytes: number;
  private readonly maxSnapshotPageBytes: number;
  private readonly uuid: () => string;

  constructor(options: ReplayStreamOptions) {
    if (!options.streamId.trim() || !options.topic.trim()) {
      throw new Error("Replay stream requires non-empty streamId and topic");
    }
    this.streamId = options.streamId;
    this.topic = options.topic;
    this.target = options.target ? { ...options.target } : undefined;
    this.uuid = options.randomUUID ?? randomUUID;
    this.epoch = options.epoch ?? this.uuid();
    this.maxReplayEvents = positiveLimit(
      options.maxReplayEvents ?? DEFAULT_PROTOCOL_LIMITS.maxReplayEvents,
      "maxReplayEvents",
    );
    this.maxReplayBytes = positiveLimit(
      options.maxReplayBytes ?? DEFAULT_PROTOCOL_LIMITS.maxReplayBytes,
      "maxReplayBytes",
    );
    this.maxSnapshotPageBytes = positiveLimit(
      options.maxSnapshotPageBytes ?? DEFAULT_PROTOCOL_LIMITS.maxSnapshotPageBytes,
      "maxSnapshotPageBytes",
    );
    this.pages = this.validateSnapshotPages(options.snapshotPages ?? [null]);
    this.seq = this.pages.length;
  }

  currentCursor(): StreamCursor {
    return { streamId: this.streamId, epoch: this.epoch, seq: this.seq };
  }

  snapshotPages(pageLimit?: number): readonly JsonValue[] {
    if (pageLimit !== undefined) {
      if (!Number.isSafeInteger(pageLimit) || pageLimit < 1 || pageLimit > 200) {
        throw new MobileProtocolError({
          code: "invalid_params",
          messageKey: "mobile.error.invalid_params",
          safeToRetrySameOperation: true,
        });
      }
    }
    return this.pages;
  }

  resolveResume(fromCursor?: StreamCursor): StreamResumeResolution {
    if (!fromCursor) return { kind: "snapshot_first" };
    if (fromCursor.streamId !== this.streamId) {
      return { kind: "resync", reason: "server_reset", nextCursor: this.currentCursor() };
    }
    if (fromCursor.epoch !== this.epoch) {
      return { kind: "resync", reason: "epoch_changed", nextCursor: this.currentCursor() };
    }
    if (fromCursor.seq > this.seq) {
      return { kind: "resync", reason: "cursor_ahead", nextCursor: this.currentCursor() };
    }
    const events: ReplayLogEntry[] = [];
    for (let seq = fromCursor.seq + 1; seq <= this.seq; seq += 1) {
      const entry = this.entries.get(seq);
      if (!entry) {
        return { kind: "resync", reason: "buffer_overrun", nextCursor: this.currentCursor() };
      }
      events.push(entry);
    }
    return { kind: "replay_then_live", events };
  }

  entryAt(seq: number): ReplayLogEntry | undefined {
    return this.entries.get(seq);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  appendDelta(delta: JsonValue): StreamCursor {
    const bytes = jsonBytes(delta);
    if (bytes > this.maxReplayBytes) {
      throw new MobileProtocolError({
        code: "message_too_large",
        messageKey: "mobile.error.event_too_large",
        safeToRetrySameOperation: false,
      });
    }
    this.seq += 1;
    const entry: ReplayLogEntry = {
      cursor: this.currentCursor(),
      delta,
      bytes,
    };
    this.entries.set(this.seq, entry);
    this.eventBytes += bytes;
    this.pruneReplayWindow();
    this.notify();
    return entry.cursor;
  }

  resetSnapshot(pages: readonly JsonValue[], epoch?: string): StreamCursor {
    const validated = this.validateSnapshotPages(pages);
    if (epoch !== undefined && (!epoch.trim() || epoch.length > 128)) {
      throw new Error("Replay stream epoch must be a non-empty bounded string");
    }
    this.epoch = epoch ?? this.uuid();
    this.seq = validated.length;
    this.pages = validated;
    this.entries.clear();
    this.eventBytes = 0;
    this.notify();
    return this.currentCursor();
  }

  replayBounds(): {
    readonly firstSeq: number | null;
    readonly lastSeq: number;
    readonly eventCount: number;
    readonly eventBytes: number;
  } {
    const keys = [...this.entries.keys()].sort((a, b) => a - b);
    return {
      firstSeq: keys[0] ?? null,
      lastSeq: this.seq,
      eventCount: this.entries.size,
      eventBytes: this.eventBytes,
    };
  }

  private validateSnapshotPages(pages: readonly JsonValue[]): readonly JsonValue[] {
    if (!Array.isArray(pages) || pages.length === 0) {
      throw new Error("Replay stream snapshot must contain at least one page");
    }
    for (const page of pages) {
      if (jsonBytes(page) > this.maxSnapshotPageBytes) {
        throw new MobileProtocolError({
          code: "message_too_large",
          messageKey: "mobile.error.snapshot_page_too_large",
          safeToRetrySameOperation: false,
        });
      }
    }
    return Object.freeze([...pages]);
  }

  private pruneReplayWindow(): void {
    while (
      this.entries.size > this.maxReplayEvents ||
      (this.eventBytes > this.maxReplayBytes && this.entries.size > 0)
    ) {
      const keys = [...this.entries.keys()].sort((a, b) => a - b);
      const oldest = keys[0];
      if (oldest === undefined) break;
      const entry = this.entries.get(oldest);
      this.entries.delete(oldest);
      if (entry) this.eventBytes -= entry.bytes;
    }
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // A broken subscriber must not corrupt the producer or other listeners.
      }
    }
  }
}

function jsonBytes(value: JsonValue): number {
  try {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new Error("undefined JSON");
    return Buffer.byteLength(encoded, "utf8");
  } catch {
    throw new MobileProtocolError({
      code: "invalid_params",
      messageKey: "mobile.error.invalid_json",
      safeToRetrySameOperation: false,
    });
  }
}

function positiveLimit(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
  return value;
}
