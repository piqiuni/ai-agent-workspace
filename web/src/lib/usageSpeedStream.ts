import type { UsageSpeedSnapshot } from './api';
import { connectEventStream, type StreamHandle, type StreamPhase } from './sse';

export interface SpeedStreamListener {
  onSnapshot: (snapshot: UsageSpeedSnapshot) => void;
  onPhase?: (phase: StreamPhase) => void;
  /** Fired when an existing stream recovers back to `live` after reconnecting. */
  onReconnect?: () => void;
}

export type SpeedStreamConnector = typeof connectEventStream;

const listeners = new Set<SpeedStreamListener>();
let sharedHandle: StreamHandle | null = null;
let lastPhase: StreamPhase = 'stopped';
let lastSnapshot: UsageSpeedSnapshot | null = null;
let hasEverBeenLive = false;
let streamConnector: SpeedStreamConnector = connectEventStream;

function notifyPhase(phase: StreamPhase): void {
  const prev = lastPhase;
  lastPhase = phase;
  const isReconnect =
    phase === 'live' &&
    (prev === 'retrying' || prev === 'failed' || (prev === 'connecting' && hasEverBeenLive));
  if (phase === 'live') hasEverBeenLive = true;
  for (const listener of [...listeners]) {
    listener.onPhase?.(phase);
    if (isReconnect) listener.onReconnect?.();
  }
}

function broadcastSnapshot(snapshot: UsageSpeedSnapshot): void {
  lastSnapshot = snapshot;
  for (const listener of [...listeners]) {
    listener.onSnapshot(snapshot);
  }
}

function ensureConnected(): void {
  if (sharedHandle || listeners.size === 0 || typeof window === 'undefined') return;
  sharedHandle = streamConnector('/usage/speed/stream', {
    onEvent: (event, data) => {
      if (event !== 'speed' || !data || typeof data !== 'object') return;
      broadcastSnapshot(data as UsageSpeedSnapshot);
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
  lastPhase = 'stopped';
  // Clear cached snapshot when detached (e.g. window blur/hidden) so re-attaching
  // on focus never flashes stale pre-blur idle state before the fresh snapshot arrives.
  lastSnapshot = null;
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
  if (lastSnapshot && sharedHandle) listener.onSnapshot(lastSnapshot);
  listener.onPhase?.(lastPhase);
  ensureConnected();

  return () => {
    listeners.delete(listener);
    closeIfUnused();
  };
}

/**
 * Push an authoritative REST-fetched snapshot (e.g. on focus / visibilitychange /
 * SSE reconnect) to all mounted speed surfaces so UI state never lags behind.
 */
export function publishSharedSpeedSnapshot(snapshot: UsageSpeedSnapshot): void {
  broadcastSnapshot(snapshot);
}

export function getSharedSpeedStreamPhase(): StreamPhase {
  return lastPhase;
}

export function setSpeedStreamConnectorForTest(connector: SpeedStreamConnector | null): void {
  streamConnector = connector ?? connectEventStream;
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
  hasEverBeenLive = false;
  streamConnector = connectEventStream;
}
