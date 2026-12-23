import { bytesToHex, ComposerSha256 } from './composerSha256';
import type {
  ComposerErrorCode,
  ComposerGatewayClient,
  ComposerOperationReceipt,
  ComposerOperationResolution,
  ComposerState,
} from './types';
import type {
  ComposerPendingOperation,
  ComposerUnknownWriteGuard,
} from './unknownWriteGuard';

const PERSISTENT_GUARD_UNREADABLE = 'persistent-guard-unreadable';
const RESOLUTION_TIMEOUT_MS = 5_000;
const TERMINAL_RESOLUTIONS = new Set(['accepted', 'completed', 'rejected']);

export interface ComposerPendingJournalHost {
  getState(): ComposerState;
  setState(next: ComposerState): void;
  rejectedErrorCode(
    kind: 'send' | 'interrupt',
    rawCode: string | null,
  ): ComposerErrorCode;
}

interface ResolvedPending {
  readonly entry: ComposerPendingOperation;
  readonly status: ComposerOperationResolution;
}

export class ComposerPendingJournal {
  private readonly unknownIds = new Set<string>();
  private readonly pending = new Map<string, ComposerPendingOperation>();

  constructor(
    private readonly client: ComposerGatewayClient,
    private readonly guard: ComposerUnknownWriteGuard | undefined,
    private readonly host: ComposerPendingJournalHost,
  ) {}

  unknownOperationIds(): readonly string[] {
    return Object.freeze([...this.unknownIds].sort());
  }

  async restore(): Promise<void> {
    if (!this.guard) return;
    try {
      const loaded = await this.guard.load();
      for (const id of loaded.unknownOperationIds) this.unknownIds.add(id);
      for (const pending of loaded.pendingOperations) {
        this.pending.set(pending.operationId, pending);
        this.unknownIds.add(pending.operationId);
      }
      if (loaded.unknownOperationIds.length === 0 && loaded.pendingOperations.length === 0) {
        return;
      }
      const state = this.host.getState();
      const last = loaded.pendingOperations.at(-1);
      this.host.setState({
        ...state,
        ...(last
          ? {
              operation: {
                kind: kindForMethod(last.method),
                operationId: last.operationId,
                state: 'outcome_unknown' as const,
                errorCode: 'operation_outcome_unknown' as const,
              },
            }
          : {}),
        errorCode: last ? 'operation_outcome_unknown' : 'unknown_write_blocked',
        unknownOperationIds: this.unknownOperationIds(),
      });
    } catch {
      this.blockUnreadable();
    }
  }

  async begin(
    kind: 'send' | 'interrupt',
    operationId: string,
    sessionId: string,
    payload: Record<string, unknown>,
  ): Promise<boolean> {
    if (!this.guard) return true;
    const method = methodForKind(kind);
    const entry: ComposerPendingOperation = Object.freeze({
      operationId,
      method,
      target: sessionId,
      fingerprint: pendingFingerprint(method, sessionId, payload),
    });
    try {
      await this.guard.beginPending(entry);
      this.pending.set(operationId, entry);
      return true;
    } catch {
      this.blockUnreadable(kind, operationId);
      return false;
    }
  }

  async settle(operationId: string): Promise<boolean> {
    if (!this.guard) {
      this.pending.delete(operationId);
      this.unknownIds.delete(operationId);
      return true;
    }
    try {
      await this.guard.settlePending(operationId);
      this.pending.delete(operationId);
      this.unknownIds.delete(operationId);
      return true;
    } catch {
      this.blockUnreadable();
      return false;
    }
  }

  recordUnknown(operationId: string): void {
    this.unknownIds.add(operationId);
    if (!this.guard) return;
    void this.guard.record(operationId).catch(() => this.blockUnreadable());
  }

  async reconcile(): Promise<void> {
    if (!this.client.resolveOperation || this.pending.size === 0) return;
    const resolved: ResolvedPending[] = [];
    for (const entry of [...this.pending.values()]) {
      const status = await resolvePendingStatus(this.client, entry.operationId);
      if (
        !status ||
        status.operationId !== entry.operationId ||
        !TERMINAL_RESOLUTIONS.has(status.state) ||
        !(await this.commitResolved(entry.operationId))
      ) {
        continue;
      }
      resolved.push({ entry, status });
    }
    this.applyReconciled(resolved);
  }

  private async commitResolved(operationId: string): Promise<boolean> {
    if (!this.guard) {
      this.pending.delete(operationId);
      this.unknownIds.delete(operationId);
      return true;
    }
    try {
      await this.guard.settlePending(operationId);
      this.pending.delete(operationId);
      this.unknownIds.delete(operationId);
      return true;
    } catch {
      this.blockUnreadable();
      return false;
    }
  }

  private applyReconciled(resolved: readonly ResolvedPending[]): void {
    const unresolved = [...this.pending.values()];
    const state = this.host.getState();
    if (unresolved.length > 0) {
      const last = unresolved.at(-1)!;
      this.host.setState({
        ...state,
        operation: {
          kind: kindForMethod(last.method),
          operationId: last.operationId,
          state: 'outcome_unknown',
          errorCode: 'operation_outcome_unknown',
        },
        errorCode: 'unknown_write_blocked',
        unknownOperationIds: this.unknownOperationIds(),
      });
      return;
    }
    const last = resolved.at(-1);
    if (!last) return;
    const kind = kindForMethod(last.entry.method);
    const blocked = this.unknownIds.size > 0;
    if (last.status.state === 'rejected') {
      const errorCode = this.host.rejectedErrorCode(kind, last.status.errorCode);
      this.host.setState({
        ...state,
        operation: { kind, operationId: last.entry.operationId, state: 'rejected', errorCode },
        errorCode: blocked ? 'unknown_write_blocked' : errorCode,
        unknownOperationIds: this.unknownOperationIds(),
        noticeCode: null,
      });
      return;
    }
    const receiptState: ComposerOperationReceipt['state'] =
      last.status.state === 'accepted' ? 'accepted' : 'completed';
    const snapshot =
      kind === 'send' && state.snapshot
        ? Object.freeze({
            ...state.snapshot,
            sessionState: receiptState === 'accepted' ? ('running' as const) : ('idle' as const),
          })
        : state.snapshot;
    this.host.setState({
      ...state,
      snapshot,
      operation: {
        kind,
        operationId: last.entry.operationId,
        state: receiptState,
        errorCode: null,
      },
      errorCode: blocked ? 'unknown_write_blocked' : null,
      unknownOperationIds: this.unknownOperationIds(),
      noticeCode: null,
    });
  }

  private blockUnreadable(
    kind?: 'send' | 'interrupt',
    operationId?: string,
  ): void {
    this.unknownIds.add(PERSISTENT_GUARD_UNREADABLE);
    const state = this.host.getState();
    this.host.setState({
      ...state,
      ...(kind && operationId
        ? {
            operation: {
              kind,
              operationId,
              state: 'rejected' as const,
              errorCode: 'unknown_write_blocked' as const,
            },
          }
        : {}),
      errorCode: 'unknown_write_blocked',
      unknownOperationIds: this.unknownOperationIds(),
    });
  }
}

async function resolvePendingStatus(
  client: ComposerGatewayClient,
  operationId: string,
): Promise<ComposerOperationResolution | null> {
  if (!client.resolveOperation) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      client.resolveOperation({ operationId }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), RESOLUTION_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function methodForKind(
  kind: 'send' | 'interrupt',
): ComposerPendingOperation['method'] {
  return kind === 'send' ? 'sessions.send' : 'sessions.interrupt';
}

function kindForMethod(
  method: ComposerPendingOperation['method'],
): 'send' | 'interrupt' {
  return method === 'sessions.send' ? 'send' : 'interrupt';
}

function pendingFingerprint(
  method: ComposerPendingOperation['method'],
  target: string,
  payload: Record<string, unknown>,
): string {
  const canonical = JSON.stringify([method, target, stableValue(payload)]);
  return bytesToHex(
    new ComposerSha256().update(new TextEncoder().encode(canonical)).digest(),
  );
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, stableValue(record[key])]),
  );
}
