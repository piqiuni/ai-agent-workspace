import {
  loadReservedHostProbeCapacity,
  markPersistedCapacityHoldReleased,
  persistHostProbeCapacityReservation,
  validatePersistedAgentSecurityState,
} from "./agents/capacityPersistence.js";
import { runWithHostProbeLane } from "./hostProbeContext.js";

export type HostProbeLane = "telemetry" | "provider-cli" | "usage-quota";

export const HOST_PROBE_LIMITS: Record<HostProbeLane, number> = {
  telemetry: 2,
  "provider-cli": 2,
  "usage-quota": 2,
};

export class HostProbeTimeoutError extends Error {
  readonly code = "host_probe_timeout";
  readonly lane: HostProbeLane;
  readonly timeoutMs: number;

  constructor(lane: HostProbeLane, timeoutMs: number) {
    super(`${lane} exceeded its ${timeoutMs}ms time budget`);
    this.name = "HostProbeTimeoutError";
    this.lane = lane;
    this.timeoutMs = timeoutMs;
  }
}

function cancellationError(lane: HostProbeLane): Error {
  const error = new Error(`${lane} cancelled`);
  error.name = "AbortError";
  return error;
}

interface Waiter {
  resolve: () => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

interface LaneState {
  active: number;
  reserved: number;
  peak: number;
  queue: Waiter[];
}

const capacityReservations = new Map<string, HostProbeLane>();
const releasedBeforeReservation = new Set<string>();

const lanes: Record<HostProbeLane, LaneState> = {
  telemetry: { active: 0, reserved: 0, peak: 0, queue: [] },
  "provider-cli": { active: 0, reserved: 0, peak: 0, queue: [] },
  "usage-quota": { active: 0, reserved: 0, peak: 0, queue: [] },
};

let persistedCapacityHydrated = false;
let persistedCapacityHydrationError: Error | null = null;

function occupied(state: LaneState): number {
  return state.active + state.reserved;
}

function updatePeak(state: LaneState): void {
  state.peak = Math.max(state.peak, occupied(state));
}

function drainLane(lane: HostProbeLane): void {
  const state = lanes[lane];
  while (occupied(state) < HOST_PROBE_LIMITS[lane] && state.queue.length > 0) {
    const waiter = state.queue.shift()!;
    waiter.cleanup();
    state.active += 1;
    updatePeak(state);
    waiter.resolve();
  }
}

function acquireLane(lane: HostProbeLane, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason ?? cancellationError(lane));
  const state = lanes[lane];
  if (occupied(state) < HOST_PROBE_LIMITS[lane] && state.queue.length === 0) {
    state.active += 1;
    updatePeak(state);
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      const index = state.queue.findIndex((item) => item.resolve === waiter.resolve);
      if (index >= 0) state.queue.splice(index, 1);
      waiter.cleanup();
      reject(signal.reason ?? cancellationError(lane));
    };
    const waiter: Waiter = {
      resolve,
      reject,
      cleanup: () => signal.removeEventListener("abort", onAbort),
    };
    signal.addEventListener("abort", onAbort, { once: true });
    state.queue.push(waiter);
  });
}

function releaseLane(lane: HostProbeLane): void {
  const state = lanes[lane];
  state.active = Math.max(0, state.active - 1);
  drainLane(lane);
}

function reserveLaneFromActive(lane: HostProbeLane, holdId: string): void {
  const state = lanes[lane];
  state.active = Math.max(0, state.active - 1);
  if (capacityReservations.has(holdId)) {
    drainLane(lane);
    return;
  }
  capacityReservations.set(holdId, lane);
  state.reserved += 1;
  updatePeak(state);
  try {
    persistHostProbeCapacityReservation(holdId, lane);
  } catch {
    /* preserve the in-memory fence even if the DB is unavailable */
  }
}

export function releaseHostProbeCapacity(holdId: string): boolean {
  const lane = capacityReservations.get(holdId);
  if (!lane) {
    releasedBeforeReservation.add(holdId);
    if (releasedBeforeReservation.size > 1_000) {
      const oldest = releasedBeforeReservation.values().next().value;
      if (oldest) releasedBeforeReservation.delete(oldest);
    }
    return false;
  }
  capacityReservations.delete(holdId);
  const state = lanes[lane];
  state.reserved = Math.max(0, state.reserved - 1);
  try {
    markPersistedCapacityHoldReleased(holdId);
  } catch {
    /* the slot is still released in memory; durable recovery can retry */
  }
  drainLane(lane);
  return true;
}

export function reconstructHostProbeCapacityReservations(
  entries: ReadonlyArray<{ holdId: string; lane: HostProbeLane }>,
): void {
  for (const entry of entries) {
    if (capacityReservations.has(entry.holdId)) continue;
    capacityReservations.set(entry.holdId, entry.lane);
    const state = lanes[entry.lane];
    state.reserved += 1;
    updatePeak(state);
  }
}

function capacityHoldId(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  const value = (error as { capacityHoldId?: unknown }).capacityHoldId;
  return typeof value === "string" && value ? value : null;
}

function ensurePersistedCapacityHydrated(): void {
  if (persistedCapacityHydrated) return;
  if (persistedCapacityHydrationError) throw persistedCapacityHydrationError;
  try {
    validatePersistedAgentSecurityState();
    reconstructHostProbeCapacityReservations(loadReservedHostProbeCapacity());
    persistedCapacityHydrated = true;
  } catch (error) {
    persistedCapacityHydrationError =
      error instanceof Error
        ? error
        : new Error("persisted Agent capacity state is malformed");
    throw persistedCapacityHydrationError;
  }
}

export interface HostProbeTaskOptions {
  timeoutMs: number;
  signal?: AbortSignal;
}

export function waitForSharedTask<T>(task: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return task;
  if (signal.aborted) {
    const error = new Error("shared probe request cancelled");
    error.name = "AbortError";
    return Promise.reject(error);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      const error = new Error("shared probe request cancelled");
      error.name = "AbortError";
      reject(error);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    task.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Runs one read-only Host probe in a bounded lane. Caller cancellation and the
 * overall deadline are forwarded to the work; a timed-out task retains its slot
 * until it actually settles so an uncooperative subprocess cannot escape the
 * global concurrency bound.
 */
export async function runHostProbeTask<T>(
  lane: HostProbeLane,
  task: (signal: AbortSignal) => Promise<T> | T,
  options: HostProbeTaskOptions,
): Promise<T> {
  ensurePersistedCapacityHydrated();
  const timeoutMs = Math.max(1, Math.round(options.timeoutMs));
  const controller = new AbortController();
  let timeoutError: HostProbeTimeoutError | null = null;
  const timer = setTimeout(() => {
    timeoutError = new HostProbeTimeoutError(lane, timeoutMs);
    controller.abort(timeoutError);
  }, timeoutMs);
  timer.unref?.();

  const onCallerAbort = () => controller.abort(options.signal?.reason ?? cancellationError(lane));
  if (options.signal?.aborted) onCallerAbort();
  else options.signal?.addEventListener("abort", onCallerAbort, { once: true });

  try {
    await acquireLane(lane, controller.signal);
  } catch (error) {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onCallerAbort);
    throw timeoutError ?? error;
  }
  if (controller.signal.aborted) {
    releaseLane(lane);
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onCallerAbort);
    throw timeoutError ?? controller.signal.reason;
  }

  let taskPromise: Promise<T>;
  try {
    taskPromise = Promise.resolve(
      runWithHostProbeLane(lane, () => task(controller.signal)),
    );
  } catch (error) {
    taskPromise = Promise.reject(error);
  }
  void taskPromise.then(
    () => undefined,
    () => undefined,
  );
  let settled = false;
  const release = (error?: unknown) => {
    if (settled) return;
    settled = true;
    const holdId = capacityHoldId(error);
    if (holdId) {
      if (releasedBeforeReservation.delete(holdId)) {
        releaseLane(lane);
      } else {
        reserveLaneFromActive(lane, holdId);
      }
      return;
    }
    releaseLane(lane);
  };

  try {
    const value = await new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(timeoutError ?? controller.signal.reason ?? cancellationError(lane));
      if (controller.signal.aborted) {
        onAbort();
        return;
      }
      controller.signal.addEventListener("abort", onAbort, { once: true });
      taskPromise.then(
        (result) => {
          controller.signal.removeEventListener("abort", onAbort);
          resolve(result);
        },
        (error) => {
          controller.signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
    release();
    return value;
  } catch (error) {
    if (controller.signal.aborted) {
      void taskPromise.then(
        () => release(),
        (taskError) => release(taskError),
      );
    } else {
      release(error);
    }
    throw timeoutError ?? error;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onCallerAbort);
  }
}

export function hostProbeSchedulerSnapshotForTests(): Record<
  HostProbeLane,
  { active: number; reserved: number; queued: number; peak: number }
> {
  return {
    telemetry: {
      active: lanes.telemetry.active,
      reserved: lanes.telemetry.reserved,
      queued: lanes.telemetry.queue.length,
      peak: lanes.telemetry.peak,
    },
    "provider-cli": {
      active: lanes["provider-cli"].active,
      reserved: lanes["provider-cli"].reserved,
      queued: lanes["provider-cli"].queue.length,
      peak: lanes["provider-cli"].peak,
    },
    "usage-quota": {
      active: lanes["usage-quota"].active,
      reserved: lanes["usage-quota"].reserved,
      queued: lanes["usage-quota"].queue.length,
      peak: lanes["usage-quota"].peak,
    },
  };
}

export function resetHostProbeSchedulerPeaksForTests(): void {
  for (const state of Object.values(lanes)) state.peak = occupied(state);
}

export function resetHostProbeSchedulerRuntimeForTests(): void {
  capacityReservations.clear();
  releasedBeforeReservation.clear();
  persistedCapacityHydrated = false;
  persistedCapacityHydrationError = null;
  for (const state of Object.values(lanes)) {
    state.active = 0;
    state.reserved = 0;
    state.peak = 0;
    state.queue.splice(0, state.queue.length);
  }
}
