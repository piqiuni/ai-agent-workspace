import {
  type JsonValue,
  type ProtocolLimits,
  type ProtocolMessage,
  type StreamAck,
  type StreamCursor,
  type StreamEvent,
  type SubscribeParams,
  type SubscribeResult,
} from "@sovrel/mobile-contracts";
import { MobileProtocolError } from "./errors.js";
import type { PersistentReplayStream } from "./types.js";

interface Subscription {
  readonly id: string;
  readonly topic: string;
  readonly stream: PersistentReplayStream;
  readonly expectedEpoch: string;
  readonly mode: SubscribeResult["mode"];
  readonly snapshotPages: readonly JsonValue[];
  snapshotComplete: boolean;
  lastSentSeq: number;
  ackedSeq: number;
  pendingResync?: {
    readonly reason: "epoch_changed" | "cursor_expired" | "cursor_ahead" | "buffer_overrun" | "schema_changed" | "server_reset";
    readonly nextCursor: StreamCursor;
  };
  unsubscribe?: () => void;
  closed: boolean;
  running: boolean;
  dirty: boolean;
}

export interface PreparedSubscription {
  readonly subscriptionId: string;
  readonly result: SubscribeResult;
  activate(): void;
}

export interface SubscriptionManagerOptions {
  readonly limits: ProtocolLimits;
  readonly send: (message: ProtocolMessage) => Promise<void> | void;
  readonly randomUUID: () => string;
}

export class ProtocolSubscriptionManager {
  private readonly subscriptions = new Map<string, Subscription>();
  private readonly pendingPumps = new Set<Promise<void>>();
  private readonly limits: ProtocolLimits;
  private readonly send: SubscriptionManagerOptions["send"];
  private readonly uuid: () => string;

  constructor(options: SubscriptionManagerOptions) {
    this.limits = options.limits;
    this.send = options.send;
    this.uuid = options.randomUUID;
  }

  open(params: SubscribeParams, stream: PersistentReplayStream): PreparedSubscription {
    if (this.subscriptions.size >= this.limits.maxSubscriptions) {
      throw new MobileProtocolError({
        code: "subscription_limit_reached",
        messageKey: "mobile.error.subscription_limit_reached",
        safeToRetrySameOperation: false,
      });
    }
    if (stream.topic !== params.topic) {
      throw new MobileProtocolError({
        code: "conflict",
        messageKey: "mobile.error.stream_topic_mismatch",
        safeToRetrySameOperation: false,
      });
    }
    const id = this.uuid();
    const resolution = stream.resolveResume(params.fromCursor);
    const current = stream.currentCursor();
    let subscription: Subscription;
    let result: SubscribeResult;

    if (resolution.kind === "snapshot_first") {
      const pages = stream.snapshotPages(params.pageLimit);
      subscription = {
        id,
        topic: params.topic,
        stream,
        expectedEpoch: current.epoch,
        mode: "snapshot_first",
        snapshotPages: pages,
        snapshotComplete: false,
        lastSentSeq: 0,
        ackedSeq: 0,
        closed: false,
        running: false,
        dirty: false,
      };
      result = { subscriptionId: id, topic: params.topic, mode: "snapshot_first" };
    } else if (resolution.kind === "replay_then_live" && params.fromCursor) {
      subscription = {
        id,
        topic: params.topic,
        stream,
        expectedEpoch: current.epoch,
        mode: "replay_then_live",
        snapshotPages: [],
        snapshotComplete: true,
        lastSentSeq: params.fromCursor.seq,
        ackedSeq: params.fromCursor.seq,
        closed: false,
        running: false,
        dirty: false,
      };
      result = {
        subscriptionId: id,
        topic: params.topic,
        mode: "replay_then_live",
        cursor: params.fromCursor,
      };
    } else {
      const resync = resolution as Extract<typeof resolution, { kind: "resync" }>;
      subscription = {
        id,
        topic: params.topic,
        stream,
        expectedEpoch: current.epoch,
        mode: "replay_then_live",
        snapshotPages: [],
        snapshotComplete: true,
        lastSentSeq: 0,
        ackedSeq: 0,
        pendingResync: { reason: resync.reason, nextCursor: resync.nextCursor },
        closed: false,
        running: false,
        dirty: false,
      };
      result = { subscriptionId: id, topic: params.topic, mode: "replay_then_live" };
    }
    this.subscriptions.set(id, subscription);
    return {
      subscriptionId: id,
      result,
      activate: () => {
        const active = this.subscriptions.get(id);
        if (!active || active.closed) return;
        active.unsubscribe = stream.subscribe(() => this.schedulePump(id));
        this.schedulePump(id);
      },
    };
  }

  async acknowledge(ack: StreamAck): Promise<void> {
    const subscription = this.subscriptions.get(ack.subscriptionId);
    if (!subscription) {
      throw new MobileProtocolError({
        code: "protocol_violation",
        messageKey: "mobile.error.unknown_subscription_ack",
        safeToRetrySameOperation: false,
      });
    }
    if (
      ack.cursor.streamId !== subscription.stream.streamId ||
      ack.cursor.epoch !== subscription.expectedEpoch ||
      ack.cursor.seq > subscription.lastSentSeq ||
      ack.cursor.seq < 1
    ) {
      throw new MobileProtocolError({
        code: "protocol_violation",
        messageKey: "mobile.error.invalid_stream_ack",
        safeToRetrySameOperation: false,
      });
    }
    if (ack.cursor.seq > subscription.ackedSeq) {
      subscription.ackedSeq = ack.cursor.seq;
    }
    this.schedulePump(subscription.id);
  }

  async cancel(subscriptionId: string): Promise<boolean> {
    const subscription = this.subscriptions.get(subscriptionId);
    if (!subscription) return false;
    this.detach(subscription);
    await this.safeSend(this.streamMessage(subscription, {
      kind: "closed",
      reason: "cancelled",
    }, false));
    return true;
  }

  async closeAll(reason = "connection_closed"): Promise<void> {
    const active = [...this.subscriptions.values()];
    for (const subscription of active) {
      this.detach(subscription);
      await this.safeSend(this.streamMessage(subscription, { kind: "closed", reason }, false));
    }
    await this.flush();
  }

  async flush(): Promise<void> {
    while (this.pendingPumps.size > 0) {
      await Promise.all([...this.pendingPumps]);
    }
  }

  has(subscriptionId: string): boolean {
    return this.subscriptions.has(subscriptionId);
  }

  count(): number {
    return this.subscriptions.size;
  }

  private schedulePump(id: string): void {
    const subscription = this.subscriptions.get(id);
    if (!subscription || subscription.closed) return;
    subscription.dirty = true;
    if (subscription.running) return;
    const task = this.runPump(subscription);
    this.pendingPumps.add(task);
    void task.finally(() => {
      this.pendingPumps.delete(task);
    });
  }

  private async runPump(subscription: Subscription): Promise<void> {
    subscription.running = true;
    try {
      while (subscription.dirty && !subscription.closed) {
        subscription.dirty = false;
        await this.pumpOnce(subscription);
      }
    } catch {
      await this.terminateResync(subscription, "server_reset");
    } finally {
      subscription.running = false;
    }
  }

  private async pumpOnce(subscription: Subscription): Promise<void> {
    if (subscription.pendingResync) {
      await this.sendResync(subscription, subscription.pendingResync);
      return;
    }
    const current = subscription.stream.currentCursor();
    if (current.epoch !== subscription.expectedEpoch) {
      await this.sendResync(subscription, { reason: "epoch_changed", nextCursor: current });
      return;
    }

    if (!subscription.snapshotComplete) {
      if (
        subscription.lastSentSeq >= subscription.snapshotPages.length &&
        subscription.ackedSeq >= subscription.snapshotPages.length
      ) {
        subscription.snapshotComplete = true;
      } else {
        while (
          subscription.lastSentSeq < subscription.snapshotPages.length &&
          subscription.lastSentSeq - subscription.ackedSeq < this.limits.maxUnackedEvents
        ) {
          const pageSeq = subscription.lastSentSeq + 1;
          const cursor: StreamCursor = {
            streamId: subscription.stream.streamId,
            epoch: subscription.expectedEpoch,
            seq: pageSeq,
          };
          await this.send(this.streamMessage(subscription, {
            kind: "snapshot",
            page: subscription.snapshotPages[pageSeq - 1]!,
            final: pageSeq === subscription.snapshotPages.length,
            cursor,
          }, true));
          subscription.lastSentSeq = pageSeq;
        }
        if (subscription.ackedSeq < subscription.snapshotPages.length) return;
        subscription.snapshotComplete = true;
      }
    }

    while (subscription.lastSentSeq - subscription.ackedSeq < this.limits.maxUnackedEvents) {
      const nextSeq = subscription.lastSentSeq + 1;
      const latest = subscription.stream.currentCursor();
      if (latest.epoch !== subscription.expectedEpoch) {
        await this.sendResync(subscription, { reason: "epoch_changed", nextCursor: latest });
        return;
      }
      if (nextSeq > latest.seq) return;
      const entry = subscription.stream.entryAt(nextSeq);
      if (!entry) {
        await this.sendResync(subscription, { reason: "buffer_overrun", nextCursor: latest });
        return;
      }
      await this.send(this.streamMessage(subscription, {
        kind: "delta",
        delta: entry.delta,
        cursor: entry.cursor,
      }, true));
      subscription.lastSentSeq = nextSeq;
    }
  }

  private async terminateResync(
    subscription: Subscription,
    reason: "server_reset",
  ): Promise<void> {
    if (!subscription.closed) {
      await this.sendResync(subscription, {
        reason,
        nextCursor: subscription.stream.currentCursor(),
      });
    }
  }

  private async sendResync(
    subscription: Subscription,
    resync: NonNullable<Subscription["pendingResync"]>,
  ): Promise<void> {
    this.detach(subscription);
    await this.safeSend(this.streamMessage(subscription, {
      kind: "resync_required",
      reason: resync.reason,
      nextCursor: resync.nextCursor,
    }, false));
  }

  private detach(subscription: Subscription): void {
    if (subscription.closed) return;
    subscription.closed = true;
    subscription.unsubscribe?.();
    subscription.unsubscribe = undefined;
    this.subscriptions.delete(subscription.id);
  }

  private streamMessage(
    subscription: Subscription,
    event: StreamEvent["event"],
    ackRequired: boolean,
  ): StreamEvent {
    return {
      v: 1,
      type: "stream",
      subscriptionId: subscription.id,
      topic: subscription.topic,
      event,
      ackRequired,
    };
  }

  private async safeSend(message: ProtocolMessage): Promise<void> {
    try {
      await this.send(message);
    } catch {
      // The connection owns transport failure reporting; stream teardown must
      // still release its listener and memory.
    }
  }
}
