import type { JsonValue, StreamCursor } from "@sovrel/mobile-contracts";
import { MobileModelDomainError } from "./errors.js";
import { BoundedReplayStream, type ReplayStreamOptions } from "../protocol/streams.js";
import type {
  PersistentReplayStream,
  ReplayLogEntry,
  StreamResumeResolution,
} from "../protocol/types.js";

const DEFAULT_MAX_SUBSCRIBERS = 4;
const UNBOUND_LEASE_TTL_MS = 2_000;

export interface ModelAttemptRelayOptions
  extends Pick<ReplayStreamOptions, "streamId" | "topic" | "target" | "epoch" | "snapshotPages">,
    Pick<ReplayStreamOptions, "maxReplayEvents" | "maxReplayBytes" | "maxSnapshotPageBytes"> {
  readonly maxSubscribers?: number;
}

export class ModelAttemptRelay {
  readonly stream: BoundedReplayStream;
  readonly maxSubscribers: number;
  terminal = false;
  private subscribers = 0;
  private disposed = false;

  constructor(options: ModelAttemptRelayOptions) {
    this.maxSubscribers = positiveLimit(
      options.maxSubscribers ?? DEFAULT_MAX_SUBSCRIBERS,
      "maxSubscribers",
    );
    this.stream = new BoundedReplayStream({
      streamId: options.streamId,
      topic: options.topic,
      ...(options.target ? { target: options.target } : {}),
      ...(options.epoch ? { epoch: options.epoch } : {}),
      ...(options.snapshotPages ? { snapshotPages: options.snapshotPages } : {}),
      ...(options.maxReplayEvents !== undefined
        ? { maxReplayEvents: options.maxReplayEvents }
        : {}),
      ...(options.maxReplayBytes !== undefined
        ? { maxReplayBytes: options.maxReplayBytes }
        : {}),
      ...(options.maxSnapshotPageBytes !== undefined
        ? { maxSnapshotPageBytes: options.maxSnapshotPageBytes }
        : {}),
    });
  }

  get listenerCount(): number {
    return this.subscribers;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  append(delta: JsonValue): StreamCursor {
    if (this.disposed) {
      throw new MobileModelDomainError("stream_capacity", "mobile.error.model_stream_evicted");
    }
    return this.stream.appendDelta(delta);
  }

  reserveSubscriber(): PersistentReplayStream {
    if (this.disposed || this.subscribers >= this.maxSubscribers) {
      throw new MobileModelDomainError(
        "stream_listeners",
        "mobile.error.model_stream_listener_limit",
      );
    }
    this.subscribers += 1;
    return new LeasedAttemptStream(this);
  }

  releaseSubscriber(): void {
    if (this.subscribers > 0) this.subscribers -= 1;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
  }
}

class LeasedAttemptStream implements PersistentReplayStream {
  readonly #relay: ModelAttemptRelay;
  #released = false;
  #bound = false;
  #expiry: ReturnType<typeof setTimeout>;

  constructor(relay: ModelAttemptRelay) {
    this.#relay = relay;
    this.#expiry = setTimeout(() => {
      if (!this.#bound) this.#release();
    }, UNBOUND_LEASE_TTL_MS);
    this.#expiry.unref?.();
  }

  get streamId(): string {
    return this.#relay.stream.streamId;
  }

  get topic(): string {
    return this.#relay.stream.topic;
  }

  get target() {
    return this.#relay.stream.target;
  }

  get limits() {
    return this.#relay.stream.limits;
  }

  currentCursor(): StreamCursor {
    this.#assertActive();
    return this.#relay.stream.currentCursor();
  }

  snapshotPages(pageLimit?: number): readonly JsonValue[] {
    this.#assertActive();
    return this.#relay.stream.snapshotPages(pageLimit);
  }

  resolveResume(fromCursor?: StreamCursor): StreamResumeResolution {
    this.#assertActive();
    return this.#relay.stream.resolveResume(fromCursor);
  }

  entryAt(seq: number): ReplayLogEntry | undefined {
    this.#assertActive();
    return this.#relay.stream.entryAt(seq);
  }

  subscribe(listener: () => void): () => void {
    this.#assertActive();
    if (this.#bound) {
      throw new MobileModelDomainError("stream_listeners", "mobile.error.model_stream_listener_limit");
    }
    clearTimeout(this.#expiry);
    this.#bound = true;
    const unsubscribe = this.#relay.stream.subscribe(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      unsubscribe();
      this.#release();
    };
  }

  appendDelta(delta: JsonValue): StreamCursor {
    this.#assertActive();
    return this.#relay.stream.appendDelta(delta);
  }

  resetSnapshot(pages: readonly JsonValue[]): StreamCursor {
    this.#assertActive();
    return this.#relay.stream.resetSnapshot(pages);
  }

  #assertActive(): void {
    if (this.#released || this.#relay.isDisposed) {
      throw new MobileModelDomainError(
        "stream_capacity",
        "mobile.error.model_stream_evicted",
      );
    }
  }

  #release(): void {
    if (this.#released) return;
    this.#released = true;
    clearTimeout(this.#expiry);
    this.#relay.releaseSubscriber();
  }
}

function positiveLimit(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
  return value;
}
