import { AsyncLocalStorage } from "node:async_hooks";
import type { HostProbeLane } from "./hostProbeScheduler.js";

const laneContext = new AsyncLocalStorage<{ lane: HostProbeLane }>();

export function runWithHostProbeLane<T>(lane: HostProbeLane, task: () => T): T {
  return laneContext.run({ lane }, task);
}

export function currentHostProbeLane(): HostProbeLane | null {
  return laneContext.getStore()?.lane ?? null;
}
