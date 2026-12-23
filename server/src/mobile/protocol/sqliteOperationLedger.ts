import type { DatabaseSync } from "node:sqlite";
import type {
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

export function ensureMobileOperationLedgerSchema(database: DatabaseSync): void {
  database.exec(`
CREATE TABLE IF NOT EXISTS mobile_protocol_operations (
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  method TEXT NOT NULL,
  receipt_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, device_id, operation_id)
);
CREATE INDEX IF NOT EXISTS idx_mobile_protocol_operations_created
  ON mobile_protocol_operations(created_at);
`);
}

interface StoredRow {
  readonly fingerprint: string;
  readonly method: string;
  readonly receipt_json: string;
  readonly created_at: number;
}

export interface SqliteMobileOperationLedgerOptions {
  readonly retentionMs?: number;
}

export class SqliteMobileOperationLedger implements MobileOperationLedger {
  readonly durable = true;
  readonly #database: DatabaseSync;
  readonly #retentionMs: number;

  constructor(database: DatabaseSync, options: SqliteMobileOperationLedgerOptions = {}) {
    const retention = options.retentionMs ?? 30 * 24 * 60 * 60_000;
    if (!Number.isSafeInteger(retention) || retention <= 0) {
      throw new RangeError("retentionMs must be a positive safe integer");
    }
    this.#database = database;
    this.#retentionMs = retention;
    ensureMobileOperationLedgerSchema(database);
    this.#recoverInFlightOperations();
  }

  async begin(registration: MobileOperationRegistration): Promise<MobileOperationBeginResult> {
    assertIdentity(registration);
    const existing = this.#find(registration);
    if (existing) {
      if (isExpired(existing, registration.createdAt, this.#retentionMs)) {
        return { kind: "expired" };
      }
      const receipt = parseReceipt(existing.receipt_json);
      return {
        kind: "existing",
        receipt: {
          ...receipt,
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
    this.#database.prepare(
      `INSERT INTO mobile_protocol_operations
         (user_id, device_id, operation_id, fingerprint, method,
          receipt_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      registration.userId,
      registration.deviceId,
      registration.operationId,
      registration.fingerprint,
      registration.method,
      JSON.stringify(receipt),
      registration.createdAt,
      registration.createdAt,
    );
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
    assertIdentity(input);
    const existing = this.#find(input);
    if (!existing) throw new Error("Operation ledger record is missing");
    const current = parseReceipt(existing.receipt_json);
    if (current.state !== "in_progress") {
      if (current.state === input.state) return cloneReceipt(current);
      throw new Error("Operation ledger terminal transition is immutable");
    }
    const receipt: OperationReceipt = {
      operationId: input.operationId,
      method: existing.method,
      state: input.state,
      fingerprintMatched: true,
      safeToResendSameOperationId: false,
      ...(input.resultRef ? { resultRef: { ...input.resultRef } } : {}),
      ...(input.error ? { error: cloneProtocolError(input.error) } : {}),
      settledAt: input.settledAt,
    };
    this.#database.prepare(
      `UPDATE mobile_protocol_operations
       SET receipt_json = ?, updated_at = ?
       WHERE user_id = ? AND device_id = ? AND operation_id = ?`,
    ).run(
      JSON.stringify(receipt),
      input.settledAt,
      input.userId,
      input.deviceId,
      input.operationId,
    );
    return cloneReceipt(receipt);
  }

  async get(identity: OperationLedgerIdentity, now: number): Promise<MobileOperationStatusResult> {
    assertIdentity(identity);
    const existing = this.#find(identity);
    if (!existing) {
      return {
        operationId: identity.operationId,
        state: "not_seen",
        safeToResendSameOperationId: true,
      };
    }
    if (isExpired(existing, now, this.#retentionMs)) {
      return { operationId: identity.operationId, state: "expired" };
    }
    return cloneReceipt(parseReceipt(existing.receipt_json));
  }

  count(): number {
    return Number((this.#database.prepare(
      `SELECT COUNT(*) AS count FROM mobile_protocol_operations`,
    ).get() as { readonly count: number }).count);
  }

  countOutcomeUnknown(scope: MobileOperationScope, now: number): number {
    if (!scope.userId.trim() || !scope.deviceId.trim()) {
      throw new Error("Operation ledger scope fields must be non-empty");
    }
    const rows = this.#database.prepare(
      `SELECT receipt_json, created_at
       FROM mobile_protocol_operations
       WHERE user_id = ? AND device_id = ?`,
    ).all(scope.userId, scope.deviceId) as Array<{
      readonly receipt_json: string;
      readonly created_at: number;
    }>;
    let count = 0;
    for (const row of rows) {
      const state = parseReceipt(row.receipt_json).state;
      if (
        now - row.created_at < this.#retentionMs &&
        (state === "in_progress" || state === "outcome_unknown")
      ) {
        count += 1;
      }
    }
    return count;
  }

  #find(identity: OperationLedgerIdentity): StoredRow | undefined {
    return this.#database.prepare(
      `SELECT fingerprint, method, receipt_json, created_at
       FROM mobile_protocol_operations
       WHERE user_id = ? AND device_id = ? AND operation_id = ?`,
    ).get(identity.userId, identity.deviceId, identity.operationId) as StoredRow | undefined;
  }

  #recoverInFlightOperations(): void {
    const rows = this.#database.prepare(
      `SELECT user_id, device_id, operation_id, method, receipt_json, updated_at
       FROM mobile_protocol_operations
       WHERE receipt_json LIKE '%in_progress%'`,
    ).all() as Array<{
      readonly user_id: string;
      readonly device_id: string;
      readonly operation_id: string;
      readonly method: string;
      readonly receipt_json: string;
      readonly updated_at: number;
    }>;
    const update = this.#database.prepare(
      `UPDATE mobile_protocol_operations
       SET receipt_json = ?, updated_at = ?
       WHERE user_id = ? AND device_id = ? AND operation_id = ?`,
    );
    for (const row of rows) {
      const current = parseReceipt(row.receipt_json);
      if (current.state !== "in_progress") continue;
      const recovered: OperationReceipt = {
        operationId: row.operation_id,
        method: row.method,
        state: "outcome_unknown",
        fingerprintMatched: current.fingerprintMatched,
        safeToResendSameOperationId: false,
        error: {
          code: "internal_error",
          messageKey: "mobile.error.internal_error",
          detail: "Gateway restarted before operation completion was recorded",
          safeToRetrySameOperation: false,
        },
        settledAt: row.updated_at,
      };
      update.run(
        JSON.stringify(recovered),
        row.updated_at,
        row.user_id,
        row.device_id,
        row.operation_id,
      );
    }
  }
}

function assertIdentity(identity: OperationLedgerIdentity): void {
  if (!identity.userId.trim() || !identity.deviceId.trim() || !identity.operationId.trim()) {
    throw new Error("Operation ledger identity fields must be non-empty");
  }
}

function isExpired(row: StoredRow, now: number, retentionMs: number): boolean {
  return now - row.created_at >= retentionMs;
}

function parseReceipt(value: string): OperationReceipt {
  return JSON.parse(value) as OperationReceipt;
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
