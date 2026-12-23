import type { SwitchState } from '@sovrel/p2p-transport';
import type {
  P2pDiagnosticCode,
  P2pHandoffCommitInput,
  P2pHandoffCommitResult,
  P2pHandoffCoordinator,
  P2pHandoffFallbackInput,
  P2pHandoffPrepareInput,
  P2pHandoffPrepareResult,
  P2pHandoffRollbackInput,
  P2pPathTimers,
  P2pStayOnRelayReason,
} from './p2pPathTypes';

export type {
  P2pHandoffCommitInput,
  P2pHandoffCommitResult,
  P2pHandoffCoordinator,
  P2pHandoffFallbackInput,
  P2pHandoffPrepareInput,
  P2pHandoffPrepareResult,
  P2pHandoffRollbackInput,
};

export class P2pTimeoutError extends Error {
  constructor(label: string) {
    super(label);
    this.name = 'P2pTimeoutError';
  }
}

export function withP2pTimeout<T>(
  timers: P2pPathTimers,
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let handle: unknown = null;
  return new Promise<T>((resolve, reject) => {
    handle = timers.setTimeout(() => {
      handle = null;
      reject(new P2pTimeoutError(label));
    }, timeoutMs);
    promise.then(
      (value) => {
        if (handle !== null) timers.clearTimeout(handle);
        handle = null;
        resolve(value);
      },
      (error) => {
        if (handle !== null) timers.clearTimeout(handle);
        handle = null;
        reject(error);
      },
    );
  });
}

/**
 * Default production coordinator for #468. Keeps automatic switching disabled
 * so effectivePath remains on Relay until #469 implements the four-step safe
 * handoff barrier and write-ledger recovery protocol.
 */
export class DisabledP2pHandoffCoordinator implements P2pHandoffCoordinator {
  readonly enabled = false;

  async prepare(_input: P2pHandoffPrepareInput): Promise<P2pHandoffPrepareResult> {
    return Object.freeze({
      ok: false,
      reason: 'handoff_disabled',
      code: 'handoff_disabled',
    });
  }

  async commit(_input: P2pHandoffCommitInput): Promise<P2pHandoffCommitResult> {
    return Object.freeze({
      ok: false,
      reason: 'handoff_disabled',
      rolledBack: true,
      code: 'handoff_disabled',
    });
  }

  async rollback(_input: P2pHandoffRollbackInput): Promise<void> {
    return undefined;
  }

  async fallbackToRelay(_input: P2pHandoffFallbackInput): Promise<void> {
    return undefined;
  }
}

export const disabledP2pHandoffCoordinator: P2pHandoffCoordinator = Object.freeze(
  new DisabledP2pHandoffCoordinator(),
);

export type P2pHandoffRunOutcome =
  | Readonly<{ status: 'disabled' }>
  | Readonly<{ status: 'aborted' }>
  | Readonly<{ status: 'committed' }>
  | Readonly<{
      status: 'rolled_back';
      reason: P2pStayOnRelayReason;
      code: P2pDiagnosticCode;
      retryable: boolean;
    }>;

export async function runP2pHandoffSequence(input: Readonly<{
  coordinator: P2pHandoffCoordinator;
  timers: P2pPathTimers;
  attemptId: string;
  p2pSessionId: string;
  routeGeneration: number;
  p2pBindingDigest: string;
  relayConnectionEpoch: string | null;
  signal: AbortSignal;
  prepareTimeoutMs: number;
  commitTimeoutMs: number;
  canContinue: () => boolean;
  onSwitchPhase: (phase: Extract<SwitchState, 'preparing' | 'barrier' | 'committing'>) => void;
}>): Promise<P2pHandoffRunOutcome> {
  if (!input.coordinator.enabled) return Object.freeze({ status: 'disabled' });
  const rollback = async (reason: P2pStayOnRelayReason, prepareToken?: string): Promise<void> => {
    await input.coordinator
      .rollback({
        attemptId: input.attemptId,
        p2pSessionId: input.p2pSessionId,
        routeGeneration: input.routeGeneration,
        reason,
        ...(prepareToken === undefined ? {} : { prepareToken }),
      })
      .catch(() => undefined);
  };
  let phase: 'preparing' | 'committing' = 'preparing';
  let prepareToken: string | undefined;
  try {
    input.onSwitchPhase('preparing');
    if (!input.canContinue()) {
      await rollback('auth_invalidated');
      return Object.freeze({ status: 'aborted' });
    }
    const prepared = await withP2pTimeout(
      input.timers,
      input.coordinator.prepare({
        attemptId: input.attemptId,
        p2pSessionId: input.p2pSessionId,
        routeGeneration: input.routeGeneration,
        p2pBindingDigest: input.p2pBindingDigest,
        relayConnectionEpoch: input.relayConnectionEpoch,
        signal: input.signal,
      }),
      input.prepareTimeoutMs,
      'handoff_prepare_timeout',
    );
    if (!prepared.ok) {
      if (!input.canContinue()) {
        await rollback('auth_invalidated');
        return Object.freeze({ status: 'aborted' });
      }
      await rollback(prepared.reason);
      return Object.freeze({
        status: 'rolled_back',
        reason: prepared.reason,
        code: prepared.code ?? 'handoff_prepare_failed',
        retryable: false,
      });
    }
    prepareToken = prepared.prepareToken;
    if (!input.canContinue()) {
      await rollback('auth_invalidated', prepareToken);
      return Object.freeze({ status: 'aborted' });
    }
    input.onSwitchPhase('barrier');
    if (!input.canContinue()) {
      await rollback('auth_invalidated', prepareToken);
      return Object.freeze({ status: 'aborted' });
    }
    phase = 'committing';
    input.onSwitchPhase('committing');
    if (!input.canContinue()) {
      await rollback('auth_invalidated', prepareToken);
      return Object.freeze({ status: 'aborted' });
    }
    const committed = await withP2pTimeout(
      input.timers,
      input.coordinator.commit({
        attemptId: input.attemptId,
        p2pSessionId: input.p2pSessionId,
        routeGeneration: input.routeGeneration,
        p2pBindingDigest: input.p2pBindingDigest,
        connectionEpoch: prepared.connectionEpoch,
        prepareToken,
        signal: input.signal,
      }),
      input.commitTimeoutMs,
      'handoff_commit_timeout',
    );
    if (!input.canContinue()) {
      await rollback('auth_invalidated', prepareToken);
      return Object.freeze({ status: 'aborted' });
    }
    if (!committed.ok) {
      if (!committed.rolledBack) await rollback(committed.reason, prepareToken);
      return Object.freeze({
        status: 'rolled_back',
        reason: committed.reason,
        code: committed.code ?? 'handoff_commit_failed',
        retryable: false,
      });
    }
    return Object.freeze({ status: 'committed' });
  } catch (error) {
    const code: P2pDiagnosticCode =
      error instanceof P2pTimeoutError
        ? phase === 'preparing'
          ? 'handoff_prepare_timeout'
          : 'handoff_commit_timeout'
        : phase === 'preparing'
          ? 'handoff_prepare_failed'
          : 'handoff_commit_failed';
    await rollback('direct_unavailable', prepareToken);
    if (!input.canContinue()) return Object.freeze({ status: 'aborted' });
    return Object.freeze({
      status: 'rolled_back',
      reason: 'direct_unavailable',
      code,
      retryable: true,
    });
  }
}
