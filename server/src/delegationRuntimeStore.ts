import {
  getDelegationRuntimeRun,
  listDelegationRuntimeRuns,
  recoverAbandonedDelegationRuntimeRuns,
  reserveDelegationRuntimeRun,
  transitionDelegationRuntimeRun,
} from "./db.js";
import type { DelegationRuntimeStore } from "./delegationRuntime.js";

/**
 * SQLite CAS store for the internal delegation runtime contract.
 *
 * This module deliberately exposes no HTTP routes and starts no Provider. It is
 * the persistence boundary that a later Codex native adapter will use.
 */
export const delegationRuntimeStore: DelegationRuntimeStore = {
  insert: reserveDelegationRuntimeRun,
  get: getDelegationRuntimeRun,
  transition: transitionDelegationRuntimeRun,
};

export function recoverDelegationRuntimeRuns(now = Date.now()): number {
  return recoverAbandonedDelegationRuntimeRuns(now);
}

export function listUserDelegationRuntimeRuns(userId: string) {
  return listDelegationRuntimeRuns(userId);
}
