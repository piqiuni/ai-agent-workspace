import crypto from "node:crypto";
import type { ObservedCodexEvent } from "../codexProtocolObserver.js";
import { logManagedDiagnostic, managedDiagnosticCode } from "./host-remote-exec.js";

export const MAX_OBSERVED_REPLAY_EVENTS = 200;

export type ObservedReplayStatus = "initial" | "replayed" | "reset";
export type ObservedReplayResetReason =
  | "invalid_cursor"
  | "connection_replaced"
  | "future_cursor"
  | "buffer_overrun";

export interface ObservedReplayEntry {
  event: ObservedCodexEvent;
  cursor: string;
}

export interface ObservedReplayResult {
  status: ObservedReplayStatus;
  reason: ObservedReplayResetReason | null;
  cursor: string;
  events: ObservedReplayEntry[];
}

export type ObservedCodexListener = (event: ObservedCodexEvent, cursor: string) => void;

export class ObservedReplayBuffer {
  private readonly observedEpoch = crypto.randomUUID();
  private observedSequence = 0;
  private observedBuffer: Array<ObservedReplayEntry & { sequence: number }> = [];
  private observedListeners = new Set<ObservedCodexListener>();

  subscribe(listener: ObservedCodexListener): () => void {
    this.observedListeners.add(listener);
    return () => this.observedListeners.delete(listener);
  }

  subscribeWithReplay(
    lastEventId: string | null | undefined,
    listener: ObservedCodexListener,
  ): { unsubscribe: () => void; replay: ObservedReplayResult } {
    const unsubscribe = this.subscribe(listener);
    return { unsubscribe, replay: this.readReplay(lastEventId) };
  }

  private observedCursor(sequence: number): string {
    return `${this.observedEpoch}:${sequence}`;
  }

  readReplay(lastEventId: string | null | undefined): ObservedReplayResult {
    const currentCursor = this.observedCursor(this.observedSequence);
    const reset = (reason: ObservedReplayResetReason): ObservedReplayResult => ({
      status: "reset",
      reason,
      cursor: currentCursor,
      events: [],
    });
    if (!lastEventId) {
      return { status: "initial", reason: null, cursor: currentCursor, events: [] };
    }
    if (lastEventId.length > 128) return reset("invalid_cursor");
    const match = /^([0-9a-f-]{36}):(0|[1-9]\d*)$/i.exec(lastEventId);
    if (!match) return reset("invalid_cursor");
    if (match[1] !== this.observedEpoch) return reset("connection_replaced");

    const sequence = Number(match[2]);
    if (!Number.isSafeInteger(sequence)) return reset("invalid_cursor");
    if (sequence > this.observedSequence) return reset("future_cursor");

    const oldestSequence = this.observedBuffer[0]?.sequence ?? this.observedSequence + 1;
    if (sequence < oldestSequence - 1) return reset("buffer_overrun");

    return {
      status: "replayed",
      reason: null,
      cursor: currentCursor,
      events: this.observedBuffer
        .filter((entry) => entry.sequence > sequence)
        .map(({ event, cursor }) => ({ event, cursor })),
    };
  }

  emit(event: ObservedCodexEvent): void {
    const sequence = ++this.observedSequence;
    const cursor = this.observedCursor(sequence);
    this.observedBuffer.push({ event, cursor, sequence });
    if (this.observedBuffer.length > MAX_OBSERVED_REPLAY_EVENTS) {
      this.observedBuffer.shift();
    }
    for (const listener of this.observedListeners) {
      try {
        listener(event, cursor);
      } catch (error) {
        // Observation consumers are read-only and must not alter transport state.
        logManagedDiagnostic(`observer_listener_failed code=${managedDiagnosticCode(error)}`);
      }
    }
  }
}
