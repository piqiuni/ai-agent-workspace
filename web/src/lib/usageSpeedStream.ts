import type { UsageSpeedSnapshot } from './api';
import { connectEventStream, type StreamHandle, type StreamPhase } from './sse';

export interface SpeedStreamListener {
  onSnapshot: (snapshot: UsageSpeedSnapshot) => void;
  onPhase?: (phase: StreamPhase) => void;
}

const listeners = new Set<SpeedStreamListener>();
let sharedHandle: StreamHandle | null = null;
let lastPhase: StreamPhase = 'stopped';
let lastSnapshot: UsageSpeedSnapshot | null = null;

function notifyPhase(phase: StreamPhase): void {
  lastPhase = phase;
  for (const listener of [...listeners]) {
    listener.onPhase?.(phase);
  }
}

function ensureConnected(): void {
  if (sharedHandle || listeners.size === 0 || typeof window === 'undefined') return;
  sharedHandle = connectEventStream('/usage/speed/stream', {
    onEvent: (event, data) => {
      if (event !== 'speed' || !data || typeof data !== 'object') return;
      const snapshot = data as UsageSpeedSnapshot;
      lastSnapshot = snapshot;
      for (const listener of [...listeners]) {
        listener.onSnapshot(snapshot);
      }
    },
    onPhase: (phase) => {
      notifyPhase(phase);
    },
  });
}

function closeIfUnused(): void {
  if (listeners.size > 0 || !sharedHandle) return;
  const handle = sharedHandle;
  sharedHandle = null;
  handle.close();
}

/**
 * Shared ref-counted SSE subscription for `/usage/speed/stream` so multiple
 * surfaces never open duplicate persistent HTTP/1.1 connections in one window.
 * When the last subscriber detaches (e.g. tab hidden or window blurred while
 * Quick Window is summoned), the stream closes immediately to free a slot.
 */
export function subscribeSharedSpeedStream(listener: SpeedStreamListener): () => void {
  listeners.add(listener);
  if (lastSnapshot) listener.onSnapshot(lastSnapshot);
  listener.onPhase?.(lastPhase);
  ensureConnected();

  return () => {
    listeners.delete(listener);
    closeIfUnused();
  };
}

export function getSharedSpeedStreamPhase(): StreamPhase {
  return lastPhase;
}

export function resetSharedSpeedStreamForTest(): void {
  listeners.clear();
  if (sharedHandle) {
    const handle = sharedHandle;
    sharedHandle = null;
    handle.close();
  }
  lastPhase = 'stopped';
  lastSnapshot = null;
}
