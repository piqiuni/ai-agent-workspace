export const DELEGATION_RUNTIME_STATES = [
  "queued",
  "dispatching",
  "running",
  "cancel_requested",
  "succeeded",
  "failed",
  "canceled",
  "outcome_unknown",
] as const;
export type DelegationRuntimeState = (typeof DELEGATION_RUNTIME_STATES)[number];

export const DELEGATION_RUNTIME_TERMINAL_STATES = [
  "succeeded",
  "failed",
  "canceled",
  "outcome_unknown",
] as const;
export type DelegationRuntimeTerminalState =
  (typeof DELEGATION_RUNTIME_TERMINAL_STATES)[number];

const RUNTIME_TRANSITIONS: Record<
  DelegationRuntimeState,
  readonly DelegationRuntimeState[]
> = {
  queued: ["dispatching", "canceled", "failed"],
  dispatching: ["running", "failed", "cancel_requested", "outcome_unknown"],
  running: ["succeeded", "failed", "canceled", "cancel_requested", "outcome_unknown"],
  cancel_requested: ["cancel_requested", "canceled", "outcome_unknown"],
  succeeded: [],
  failed: [],
  canceled: [],
  outcome_unknown: [],
};

export function isTerminalRuntimeState(state: DelegationRuntimeState): boolean {
  return (DELEGATION_RUNTIME_TERMINAL_STATES as readonly string[]).includes(state);
}

export function canTransitionRuntime(
  from: DelegationRuntimeState,
  to: DelegationRuntimeState,
): boolean {
  return RUNTIME_TRANSITIONS[from].includes(to);
}

export class DelegationRuntimeError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DelegationRuntimeError";
  }
}

export function fail(status: number, code: string, message: string): never {
  throw new DelegationRuntimeError(status, code, message);
}
