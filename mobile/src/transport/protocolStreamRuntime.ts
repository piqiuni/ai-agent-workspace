import {
  ProtocolAdapterError,
  type MobileProtocolStreamCursor,
  type MobileProtocolStreamEvent,
  type MobileProtocolStreamOpenInput,
  type MobileProtocolSubscription,
} from './e2eeContracts';

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RESYNC_REASONS = new Set([
  'epoch_changed',
  'cursor_expired',
  'cursor_ahead',
  'buffer_overrun',
  'schema_changed',
  'server_reset',
]);
const MAX_BUFFERED_STREAM_EVENTS = 128;

interface ActiveStream {
  readonly subscriptionId: string;
  readonly topic: string;
  readonly mode: 'snapshot_first' | 'replay_then_live';
  readonly initialCursor?: MobileProtocolStreamCursor;
  readonly input: MobileProtocolStreamOpenInput;
  readonly queue: MobileProtocolStreamEvent[];
  closed: boolean;
  deliverable: boolean;
  pumping: boolean;
  terminalQueued: boolean;
  expectedStreamId?: string;
  expectedEpoch?: string;
  lastReceivedSeq: number;
  acceptedCursor?: MobileProtocolStreamCursor;
  inFlightCursor?: MobileProtocolStreamCursor;
  pendingAcks: Array<{
    readonly cursor: MobileProtocolStreamCursor;
    readonly resolve: () => void;
    readonly reject: (error: ProtocolAdapterError) => void;
  }>;
}

export interface ProtocolStreamRegistryHooks {
  sendAck(subscriptionId: string, cursor: MobileProtocolStreamCursor): Promise<void>;
  cancel(subscriptionId: string): Promise<void>;
  failConnection(error: ProtocolAdapterError): void;
}

export class ProtocolStreamRegistry {
  readonly #streams = new Map<string, ActiveStream>();
  readonly #orphanBuffers = new Map<string, MobileProtocolStreamEvent[]>();
  readonly #closedIds = new Set<string>();
  readonly #hooks: ProtocolStreamRegistryHooks;

  constructor(hooks: ProtocolStreamRegistryHooks) {
    this.#hooks = hooks;
  }

  get count(): number {
    return this.#streams.size;
  }

  register(
    result: unknown,
    requestedTopic: string,
    input: MobileProtocolStreamOpenInput,
  ): MobileProtocolSubscription {
    const parsed = validateSubscribeResult(result, requestedTopic);
    if (this.#streams.has(parsed.subscriptionId)) {
      throw new ProtocolAdapterError('protocol_incompatible', {
        protocolCode: 'duplicate_subscription_id',
      });
    }
    const active: ActiveStream = {
      subscriptionId: parsed.subscriptionId,
      topic: parsed.topic,
      mode: parsed.mode,
      initialCursor: parsed.cursor,
      input,
      queue: [],
      closed: false,
      deliverable: false,
      pumping: false,
      terminalQueued: false,
      expectedStreamId: parsed.cursor?.streamId,
      expectedEpoch: parsed.cursor?.epoch,
      lastReceivedSeq: parsed.cursor?.seq ?? 0,
      pendingAcks: [],
    };
    this.#streams.set(active.subscriptionId, active);
    const orphaned = this.#orphanBuffers.get(active.subscriptionId);
    if (orphaned) {
      this.#orphanBuffers.delete(active.subscriptionId);
      for (const event of orphaned) this.#acceptEvent(active, event);
    }
    return this.#subscriptionFor(active);
  }

  activate(subscriptionId: string): void {
    const active = this.#streams.get(subscriptionId);
    if (!active || active.closed || active.deliverable) return;
    active.deliverable = true;
    this.#schedulePump(active);
  }

  accept(message: Record<string, unknown>): boolean {
    if (message.type !== 'stream') return false;
    const parsed = validateStreamMessage(message);
    const active = this.#streams.get(parsed.subscriptionId);
    if (!active) {
      if (
        this.#closedIds.has(parsed.subscriptionId) &&
        parsed.event.kind === 'closed'
      ) {
        this.#closedIds.delete(parsed.subscriptionId);
        return true;
      }
      const buffered = this.#orphanBuffers.get(parsed.subscriptionId) ?? [];
      buffered.push(parsed.event);
      if (buffered.length > MAX_BUFFERED_STREAM_EVENTS) {
        throw new ProtocolAdapterError('protocol_incompatible', {
          protocolCode: 'unsolicited_stream_overflow',
        });
      }
      this.#orphanBuffers.set(parsed.subscriptionId, buffered);
      return true;
    }
    if (active.topic !== parsed.topic || active.closed || active.terminalQueued) {
      throw new ProtocolAdapterError('protocol_incompatible', {
        protocolCode: 'unexpected_stream_message',
      });
    }
    this.#acceptEvent(active, parsed.event);
    return true;
  }

  fail(error: ProtocolAdapterError): void {
    for (const active of this.#streams.values()) {
      if (active.closed) continue;
      active.closed = true;
      active.queue.splice(0);
      rejectPendingAcks(
        active,
        new ProtocolAdapterError("protocol_failed", {
          protocolCode: "stream_failed",
          safeToRetrySameOperation: false,
        }),
      );
      try {
        active.input.onInvalidated?.(error);
      } catch {
        // Invalidation is best-effort and cannot block cleanup.
      }
    }
    this.#streams.clear();
    this.#orphanBuffers.clear();
    this.#closedIds.clear();
  }

  #subscriptionFor(active: ActiveStream): MobileProtocolSubscription {
    return Object.freeze({
      subscriptionId: active.subscriptionId,
      topic: active.topic,
      mode: active.mode,
      initialCursor: active.initialCursor,
      get closed() {
        return active.closed;
      },
      ack: async (cursor: MobileProtocolStreamCursor) => {
        const checked = validateCursor(cursor);
        if (active.closed) {
          throw new ProtocolAdapterError('protocol_failed', {
            protocolCode: 'subscription_closed',
            safeToRetrySameOperation: false,
          });
        }
        if (active.acceptedCursor && sameCursor(checked, active.acceptedCursor)) {
          await this.#hooks.sendAck(active.subscriptionId, checked);
          return;
        }
        if (active.inFlightCursor && sameCursor(checked, active.inFlightCursor)) {
          await new Promise<void>((resolve, reject) => {
            active.pendingAcks.push({ cursor: checked, resolve, reject });
          });
          return;
        }
        throw new ProtocolAdapterError('protocol_failed', {
          protocolCode: 'invalid_stream_ack',
          safeToRetrySameOperation: false,
        });
      },
      close: async () => {
        if (active.closed) return;
        active.closed = true;
        active.queue.splice(0);
        rejectPendingAcks(
          active,
          new ProtocolAdapterError("protocol_failed", {
            protocolCode: "subscription_closed",
            safeToRetrySameOperation: false,
          }),
        );
        this.#streams.delete(active.subscriptionId);
        this.#closedIds.add(active.subscriptionId);
        if (this.#closedIds.size > MAX_BUFFERED_STREAM_EVENTS) {
          const first = this.#closedIds.values().next().value;
          if (first) this.#closedIds.delete(first);
        }
        await this.#hooks.cancel(active.subscriptionId).catch(() => {});
      },
    });
  }

  #acceptEvent(active: ActiveStream, event: MobileProtocolStreamEvent): void {
    if (event.kind === 'snapshot' || event.kind === 'delta') {
      if (
        (active.expectedStreamId !== undefined &&
          event.cursor.streamId !== active.expectedStreamId) ||
        (active.expectedEpoch !== undefined &&
          event.cursor.epoch !== active.expectedEpoch)
      ) {
        this.#hooks.failConnection(new ProtocolAdapterError('protocol_incompatible', {
          protocolCode: 'stream_cursor_mismatch',
        }));
        return;
      }
      active.expectedStreamId = event.cursor.streamId;
      active.expectedEpoch = event.cursor.epoch;
      if (event.cursor.seq === active.lastReceivedSeq) return;
      if (event.cursor.seq < active.lastReceivedSeq) {
        throw new ProtocolAdapterError('protocol_incompatible', {
          protocolCode: 'stream_cursor_out_of_order',
        });
      }
      if (event.cursor.seq !== active.lastReceivedSeq + 1) {
        throw new ProtocolAdapterError('protocol_incompatible', {
          protocolCode: 'stream_cursor_gap',
        });
      }
      active.lastReceivedSeq = event.cursor.seq;
      active.queue.push(event);
    } else {
      active.terminalQueued = true;
      active.queue.push(event);
    }
    if (active.queue.length > MAX_BUFFERED_STREAM_EVENTS) {
      throw new ProtocolAdapterError('protocol_incompatible', {
        protocolCode: 'stream_buffer_overflow',
      });
    }
    if (active.deliverable) this.#schedulePump(active);
  }

  #schedulePump(active: ActiveStream): void {
    if (active.pumping || active.closed || !active.deliverable) return;
    active.pumping = true;
    void this.#runPump(active);
  }

  async #runPump(active: ActiveStream): Promise<void> {
    try {
      while (!active.closed && active.queue.length > 0) {
        const event = active.queue.shift()!;
        if (event.kind === 'snapshot' || event.kind === 'delta') {
          active.inFlightCursor = Object.freeze({ ...event.cursor });
        }
        try {
          await active.input.onEvent(event);
        } catch (error) {
          active.inFlightCursor = undefined;
          rejectPendingAcks(
            active,
            error instanceof ProtocolAdapterError
              ? error
              : new ProtocolAdapterError('protocol_failed', {
                  protocolCode: 'stream_callback_failed',
                  safeToRetrySameOperation: false,
                }),
          );
          this.#hooks.failConnection(new ProtocolAdapterError('protocol_failed', {
            protocolCode: 'stream_callback_failed',
            safeToRetrySameOperation: false,
          }));
          return;
        }
        if (active.closed) return;
        if (event.kind === 'snapshot' || event.kind === 'delta') {
          active.acceptedCursor = Object.freeze({ ...event.cursor });
          active.inFlightCursor = undefined;
          const pending = active.pendingAcks.splice(0);
          for (const entry of pending) {
            if (!sameCursor(entry.cursor, active.acceptedCursor)) {
              entry.reject(new ProtocolAdapterError('protocol_failed', {
                protocolCode: 'invalid_stream_ack',
                safeToRetrySameOperation: false,
              }));
              continue;
            }
            void this.#hooks.sendAck(active.subscriptionId, entry.cursor).then(
              entry.resolve,
              entry.reject,
            );
          }
        } else {
          rejectPendingAcks(
            active,
            new ProtocolAdapterError("protocol_failed", {
              protocolCode: "subscription_closed",
              safeToRetrySameOperation: false,
            }),
          );
          active.closed = true;
          this.#streams.delete(active.subscriptionId);
          return;
        }
      }
    } finally {
      active.pumping = false;
      if (!active.closed && active.deliverable && active.queue.length > 0) {
        this.#schedulePump(active);
      }
    }
  }
}

function validateSubscribeResult(
  value: unknown,
  requestedTopic: string,
): {
  readonly subscriptionId: string;
  readonly topic: string;
  readonly mode: 'snapshot_first' | 'replay_then_live';
  readonly cursor?: MobileProtocolStreamCursor;
} {
  if (!isRecord(value)) incompatible('invalid_subscribe_result');
  if (
    !boundedString(value.subscriptionId, 64, UUID) ||
    !boundedString(value.topic, 160) ||
    value.topic !== requestedTopic ||
    (value.mode !== 'snapshot_first' && value.mode !== 'replay_then_live')
  ) {
    incompatible('invalid_subscribe_result');
  }
  const cursor =
    value.cursor === undefined ? undefined : validateCursor(value.cursor);
  return Object.freeze({
    subscriptionId: value.subscriptionId,
    topic: value.topic,
    mode: value.mode,
    ...(cursor ? { cursor } : {}),
  });
}

function validateStreamMessage(value: Record<string, unknown>): {
  readonly subscriptionId: string;
  readonly topic: string;
  readonly event: MobileProtocolStreamEvent;
} {
  if (
    value.v !== 1 ||
    value.type !== 'stream' ||
    !boundedString(value.subscriptionId, 64, UUID) ||
    !boundedString(value.topic, 160) ||
    typeof value.ackRequired !== 'boolean' ||
    !isRecord(value.event)
  ) {
    incompatible('invalid_stream_message');
  }
  return Object.freeze({
    subscriptionId: value.subscriptionId,
    topic: value.topic,
    event: validateStreamEvent(value.event),
  });
}

function validateStreamEvent(value: Record<string, unknown>): MobileProtocolStreamEvent {
  if (value.kind === 'snapshot') {
    if (!('page' in value) || typeof value.final !== 'boolean') {
      incompatible('invalid_stream_snapshot');
    }
    return Object.freeze({
      kind: 'snapshot',
      page: value.page,
      final: value.final,
      cursor: validateCursor(value.cursor),
    });
  }
  if (value.kind === 'delta') {
    if (!('delta' in value)) incompatible('invalid_stream_delta');
    return Object.freeze({
      kind: 'delta',
      delta: value.delta,
      cursor: validateCursor(value.cursor),
    });
  }
  if (value.kind === 'resync_required') {
    if (
      typeof value.reason !== 'string' ||
      !RESYNC_REASONS.has(value.reason)
    ) {
      incompatible('invalid_stream_resync');
    }
    const nextCursor =
      value.nextCursor === undefined ? undefined : validateCursor(value.nextCursor);
    return Object.freeze({
      kind: 'resync-required',
      reason: value.reason as Extract<
        MobileProtocolStreamEvent,
        { readonly kind: 'resync-required' }
      >['reason'],
      ...(nextCursor ? { nextCursor } : {}),
    });
  }
  if (value.kind === 'closed') {
    if (!boundedString(value.reason, 160)) incompatible('invalid_stream_close');
    return Object.freeze({ kind: 'closed', reason: value.reason });
  }
  return incompatible('invalid_stream_event');
}

function validateCursor(value: unknown): MobileProtocolStreamCursor {
  if (
    !isRecord(value) ||
    !boundedString(value.streamId, 256) ||
    !boundedString(value.epoch, 160) ||
    typeof value.seq !== 'number' ||
    !Number.isSafeInteger(value.seq) ||
    value.seq < 1
  ) {
    incompatible('invalid_stream_cursor');
  }
  return Object.freeze({
    streamId: value.streamId,
    epoch: value.epoch,
    seq: value.seq,
  });
}

function sameCursor(
  left: MobileProtocolStreamCursor,
  right: MobileProtocolStreamCursor,
): boolean {
  return (
    left.streamId === right.streamId &&
    left.epoch === right.epoch &&
    left.seq === right.seq
  );
}

function rejectPendingAcks(
  active: ActiveStream,
  error: ProtocolAdapterError,
): void {
  for (const pending of active.pendingAcks.splice(0)) pending.reject(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedString(value: unknown, maximum: number, pattern?: RegExp): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maximum &&
    !/[\u0000-\u001f\u007f]/.test(value) &&
    (!pattern || pattern.test(value))
  );
}

function incompatible(protocolCode: string): never {
  throw new ProtocolAdapterError('protocol_incompatible', { protocolCode });
}
