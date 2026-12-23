import type {
  OperationLookup,
  OperationReceipt,
  ProtocolError,
} from "@sovrel/mobile-contracts";
import type {
  MobileOperationBeginResult,
  MobileOperationLedger,
  MobileOperationScope,
  MobileOperationRegistration,
  MobileOperationStatusResult,
  OperationLedgerIdentity,
} from "./types.js";
import { protocolErrorFor } from "./errors.js";

interface StoredOperation {
  readonly fingerprint: string;
  readonly method: string;
  readonly createdAt: number;
  updatedAt: number;
  receipt: OperationReceipt;
}

export interface InMemoryOperationLedgerOptions {
  readonly now?: () => number;
  readonly retentionMs?: number;
}

/**
 * Deterministic protocol test double. It is intentionally not durable and must
 * not be used by a production Gateway listener.
 */
export class InMemoryOperationLedger implements MobileOperationLedger {
  readonly durable = false;
  private readonly operations = new Map<string, StoredOperation>();
  private readonly inFlight = new Set<string>();
  private readonly now: () => number;
  private readonly retentionMs: number;

  constructor(options: InMemoryOperationLedgerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.retentionMs = positiveSafeInteger(
      options.retentionMs ?? 30 * 24 * 60 * 60 * 1000,
      "retentionMs",
    );
  }

  async begin(registration: MobileOperationRegistration): Promise<MobileOperationBeginResult> {
    assertIdentity(registration);
    const key = operationKey(registration);
    const existing = this.operations.get(key);
    if (existing) {
      if (isExpired(existing, this.now(), this.retentionMs)) {
        return { kind: "expired" };
      }
      if (
        existing.receipt.state === "in_progress" &&
        !this.inFlight.has(key)
      ) {
        existing.receipt = outcomeUnknownReceipt(existing, this.now());
        existing.updatedAt = this.now();
      }
      return {
        kind: "existing",
        receipt: {
          ...cloneReceipt(existing.receipt),
          fingerprintMatched: existing.fingerprint === registration.fingerprint,
        },
      };
    }
    const receipt: OperationReceipt = {
      operationId: registration.operationId,
      method: registration.method,
      state: "in_progress",
      fingerprintMatched: true,
      safeToResendSameOperationId: false,
    };
    this.operations.set(key, {
      fingerprint: registration.fingerprint,
      method: registration.method,
      createdAt: registration.createdAt,
      updatedAt: registration.createdAt,
      receipt,
    });
    this.inFlight.add(key);
    return { kind: "new" };
  }

  async finish(input: {
    readonly userId: string;
    readonly deviceId: string;
    readonly operationId: string;
    readonly state: "accepted" | "completed" | "rejected" | "outcome_unknown";
    readonly resultRef?: { readonly kind: string; readonly id: string };
    readonly error?: ProtocolError;
    readonly settledAt: number;
  }): Promise<OperationReceipt> {
    const key = operationKey(input);
    try {
      const stored = this.operations.get(key);
      if (!stored) throw new Error("Operation ledger record is missing");
      if (stored.receipt.state !== "in_progress") {
        if (stored.receipt.state === input.state) return cloneReceipt(stored.receipt);
        throw new Error("Operation ledger terminal transition is immutable");
      }
      const receipt: OperationReceipt = {
        operationId: input.operationId,
        method: stored.method,
        state: input.state,
        fingerprintMatched: true,
        safeToResendSameOperationId: false,
        ...(input.resultRef
          ? { resultRef: { kind: input.resultRef.kind, id: input.resultRef.id } }
          : {}),
        ...(input.error ? { error: cloneProtocolError(input.error) } : {}),
        settledAt: input.settledAt,
      };
      stored.receipt = receipt;
      stored.updatedAt = input.settledAt;
      return cloneReceipt(receipt);
    } finally {
      this.inFlight.delete(key);
    }
  }

  async get(identity: OperationLedgerIdentity, now: number): Promise<MobileOperationStatusResult> {
    assertIdentity(identity);
    const stored = this.operations.get(operationKey(identity));
    if (!stored) {
      return {
        operationId: identity.operationId,
        state: "not_seen",
        safeToResendSameOperationId: true,
      };
    }
    if (isExpired(stored, now, this.retentionMs)) {
      return { operationId: identity.operationId, state: "expired" };
    }
    if (stored.receipt.state === "in_progress" && !this.inFlight.has(operationKey(identity))) {
      stored.receipt = outcomeUnknownReceipt(stored, now);
      stored.updatedAt = now;
    }
    return cloneReceipt(stored.receipt);
  }

  countOutcomeUnknown(scope: MobileOperationScope, now: number): number {
    if (!scope.userId.trim() || !scope.deviceId.trim()) {
      throw new Error("Operation ledger scope fields must be non-empty");
    }
    const prefix = `${scope.userId}\u0000${scope.deviceId}\u0000`;
    let count = 0;
    for (const [key, stored] of this.operations) {
      if (
        key.startsWith(prefix) &&
        stored.receipt.state === "outcome_unknown" &&
        !isExpired(stored, now, this.retentionMs)
      ) {
        count += 1;
      }
    }
    return count;
  }

  count(): number {
    return this.operations.size;
  }
}

function operationKey(identity: OperationLedgerIdentity): string {
  return `${identity.userId}\u0000${identity.deviceId}\u0000${identity.operationId}`;
}

function assertIdentity(identity: OperationLedgerIdentity): void {
  if (!identity.userId.trim() || !identity.deviceId.trim() || !identity.operationId.trim()) {
    throw new Error("Operation ledger identity fields must be non-empty");
  }
}

function isExpired(stored: StoredOperation, now: number, retentionMs: number): boolean {
  return now - stored.createdAt >= retentionMs;
}

function positiveSafeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
  return value;
}

function cloneReceipt(receipt: OperationReceipt): OperationReceipt {
  return {
    ...receipt,
    ...(receipt.resultRef ? { resultRef: { ...receipt.resultRef } } : {}),
    ...(receipt.error ? { error: cloneProtocolError(receipt.error) } : {}),
  };
}

function cloneProtocolError(error: ProtocolError): ProtocolError {
  return {
    ...error,
    ...(error.resource ? { resource: { ...error.resource } } : {}),
  };
}

function outcomeUnknownReceipt(stored: StoredOperation, settledAt: number): OperationReceipt {
  return {
    operationId: stored.receipt.operationId,
    method: stored.method,
    state: "outcome_unknown",
    fingerprintMatched: true,
    safeToResendSameOperationId: false,
    error: protocolErrorFor("operation_outcome_unknown"),
    settledAt,
  };
}
