import {
  isCapacityFencePersistenceError,
  loadPendingAgentCapacityFences,
  loadReservedHostProbeCapacity,
  markPersistedCapacityHoldReleased,
  persistHostProbeCapacityReservation,
  reconcilePendingAgentCapacityFences,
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
interface CapacityFenceFailure {
  error: Error;
  retry?: () => void;
}
const capacityFenceFailures = new Map<string, CapacityFenceFailure>();
let nextCapacityFenceFailureKey = 1;

function occupied(state: LaneState): number {
  return state.active + state.reserved;
}

function updatePeak(state: LaneState): void {
  state.peak = Math.max(state.peak, occupied(state));
}

function drainLane(lane: HostProbeLane): void {
  if (capacityFenceFailures.size > 0) return;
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
  if (capacityReservations.has(holdId)) {
    state.active = Math.max(0, state.active - 1);
    drainLane(lane);
    return;
  }
  persistHostProbeCapacityReservation(holdId, lane);
  state.active = Math.max(0, state.active - 1);
  capacityReservations.set(holdId, lane);
  state.reserved += 1;
  updatePeak(state);
}

export function releaseHostProbeCapacity(holdId: string): boolean {
  const lane = capacityReservations.get(holdId);
  if (!lane) {
    releasedBeforeReservation.add(holdId);
    if (releasedBeforeReservation.size > 1_000) {
      const oldest = releasedBeforeReservation.values().next().value;
      if (oldest) releasedBeforeReservation.delete(oldest);
    }
    const clearedFailure = capacityFenceFailures.delete(holdId);
    if (clearedFailure && capacityFenceFailures.size === 0) {
      try {
        if (loadPendingAgentCapacityFences().length === 0) {
          persistedCapacityHydrated = false;
        }
      } catch {
        /* keep the hydrated fence state fail-closed */
      }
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

interface CapacityFenceFailureShape {
  error: Error;
  retry?: () => void;
}

function capacityFenceFailureFromError(error: unknown): CapacityFenceFailureShape | null {
  if (!error || typeof error !== "object") return null;
  const value = error as {
    capacityFencePersisted?: unknown;
    retryCapacityFence?: unknown;
    code?: unknown;
  };
  if (
    value.capacityFencePersisted !== false &&
    value.code !== "agent_capacity_fence_persistence_failed" &&
    typeof value.retryCapacityFence !== "function"
  ) {
    return null;
  }
  return {
    error:
      error instanceof Error
        ? error
        : new Error("durable Agent capacity fence persistence failed"),
    retry:
      typeof value.retryCapacityFence === "function"
        ? (value.retryCapacityFence as () => void)
        : undefined,
  };
}

export function markHostProbeCapacityFenceFailure(
  error: Error,
  retry?: () => void,
): void {
  const failure = capacityFenceFailureFromError(error) ?? { error, retry };
  const holdId = capacityHoldId(error);
  const key = holdId ?? `capacity-fence:${nextCapacityFenceFailureKey++}`;
  capacityFenceFailures.set(key, {
    error: failure.error,
    retry: failure.retry ?? retry,
  });
  for (const state of Object.values(lanes)) {
    for (const waiter of state.queue.splice(0)) {
      waiter.cleanup();
      waiter.reject(failure.error);
    }
  }
}

function retryCapacityFenceFailures(): void {
  if (capacityFenceFailures.size === 0) return;
  const failures = [...capacityFenceFailures.entries()];
  try {
    reconcilePendingAgentCapacityFences();
    for (const [key, failure] of failures) {
      failure.retry?.();
      capacityFenceFailures.delete(key);
    }
    reconstructHostProbeCapacityReservations(loadReservedHostProbeCapacity());
    persistedCapacityHydrated = true;
    persistedCapacityHydrationError = null;
  } catch (error) {
    const failure = failures[0]?.[1].error;
    if (failure) {
      if (capacityFenceFailures.size === 0) {
        markHostProbeCapacityFenceFailure(failure);
      }
      throw failure;
    }
    if (isCapacityFencePersistenceError(error)) {
      markHostProbeCapacityFenceFailure(error);
      throw error;
    }
    const unexpected = error instanceof Error ? error : new Error(String(error));
    persistedCapacityHydrationError = unexpected;
    throw unexpected;
  }
}

function ensurePersistedCapacityHydrated(): void {
  if (persistedCapacityHydrated) {
    if (capacityFenceFailures.size > 0) retryCapacityFenceFailures();
    return;
  }
  if (capacityFenceFailures.size > 0) {
    retryCapacityFenceFailures();
    if (persistedCapacityHydrated) return;
  }
  if (persistedCapacityHydrationError) throw persistedCapacityHydrationError;
  try {
    validatePersistedAgentSecurityState();
    reconcilePendingAgentCapacityFences();
    reconstructHostProbeCapacityReservations(loadReservedHostProbeCapacity());
    persistedCapacityHydrated = true;
  } catch (error) {
    if (isCapacityFencePersistenceError(error)) {
      markHostProbeCapacityFenceFailure(error);
      throw error;
    }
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
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onCallerAbort = () => controller.abort(options.signal?.reason ?? cancellationError(lane));
  if (options.signal?.aborted) onCallerAbort();
  else options.signal?.addEventListener("abort", onCallerAbort, { once: true });

  try {
    await acquireLane(lane, controller.signal);
  } catch (error) {
    options.signal?.removeEventListener("abort", onCallerAbort);
    throw timeoutError ?? error;
  }
  if (controller.signal.aborted) {
    releaseLane(lane);
    options.signal?.removeEventListener("abort", onCallerAbort);
    throw timeoutError ?? controller.signal.reason;
  }
  // Start the execution deadline after acquiring a lane slot so queued hosts
  // do not burn their timeout waiting behind another host probe.
  timer = setTimeout(() => {
    timeoutError = new HostProbeTimeoutError(lane, timeoutMs);
    controller.abort(timeoutError);
  }, timeoutMs);
  timer.unref?.();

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
    const fenceFailure = capacityFenceFailureFromError(error);
    if (fenceFailure) {
      lanes[lane].active = Math.max(0, lanes[lane].active - 1);
      markHostProbeCapacityFenceFailure(fenceFailure.error, fenceFailure.retry);
      return;
    }
    const holdId = capacityHoldId(error);
    if (holdId) {
      if (releasedBeforeReservation.delete(holdId)) {
        releaseLane(lane);
      } else {
        try {
          reserveLaneFromActive(lane, holdId);
        } catch (cause) {
          lanes[lane].active = Math.max(0, lanes[lane].active - 1);
          const failure =
            cause instanceof Error
              ? cause
              : new Error("durable Agent capacity fence persistence failed");
          markHostProbeCapacityFenceFailure(
            failure,
            (error as { retryCapacityFence?: () => void } | undefined)
              ?.retryCapacityFence,
          );
        }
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
  capacityFenceFailures.clear();
  nextCapacityFenceFailureKey = 1;
  persistedCapacityHydrated = false;
  persistedCapacityHydrationError = null;
  for (const state of Object.values(lanes)) {
    state.active = 0;
    state.reserved = 0;
    state.peak = 0;
    state.queue.splice(0, state.queue.length);
  }
}
