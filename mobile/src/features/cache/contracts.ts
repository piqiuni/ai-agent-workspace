export interface OfflineClock {
  now(): number;
}

export interface OfflineScope {
  readonly gatewayId: string;
  readonly userId: string;
}

export interface OfflineCacheLimits {
  /** Maximum entries across all Gateway/user partitions in one cache store. */
  readonly maxEntries: number;
  /** Maximum sum of serialized entry bytes across all partitions. */
  readonly maxBytes: number;
  /** Maximum age from an entry's last update before it is no longer readable. */
  readonly maxAgeMs: number;
}

/**
 * Native storage must seal bytes with a platform keystore-backed key before
 * they reach file storage, and must return plaintext bytes only to the JS
 * adapter after unwrapping them. The JS layer never receives or derives that
 * key. Implementations may only report `encrypted-at-rest` after enforcing
 * that boundary; otherwise callers must use `do-not-persist`.
 */
export interface NativeEncryptedStorage {
  readonly protection: 'encrypted-at-rest';
  /** Reads must return null for a missing key or reject without inventing data. */
  read(storageKey: string): Promise<Uint8Array | null>;
  /** Replaces one key atomically; a failed write must leave the prior value intact. */
  write(storageKey: string, plaintextPayload: Uint8Array): Promise<void>;
  /** Removes one key idempotently. */
  remove(storageKey: string): Promise<void>;
  /** Lists only keys owned by the supplied prefix. */
  listKeys(prefix: string): Promise<readonly string[]>;
}

export type OfflinePersistencePolicy =
  | {
      readonly mode: 'do-not-persist';
    }
  | {
      readonly mode: 'encrypted-at-rest';
      readonly storage: NativeEncryptedStorage;
    };

export const DO_NOT_PERSIST_POLICY: OfflinePersistencePolicy = Object.freeze({
  mode: 'do-not-persist',
});

export const CACHE_PARTITION_SCHEMA = 'sovrel-mobile-offline-cache-v1' as const;
export const CACHE_ENTRY_SCHEMA = 'sovrel-mobile-offline-cache-entry-v1' as const;
export const DRAFT_PARTITION_SCHEMA = 'sovrel-mobile-offline-draft-partition-v1' as const;
export const DRAFT_RECORD_SCHEMA = 'sovrel-mobile-offline-draft-v1' as const;
export const RECOVERY_PARTITION_SCHEMA = 'sovrel-mobile-manual-recovery-partition-v1' as const;
export const RECOVERY_RECORD_SCHEMA = 'sovrel-mobile-unknown-write-recovery-v1' as const;

export type OfflineFoundationErrorCode =
  | 'invalid_clock'
  | 'invalid_policy'
  | 'invalid_scope'
  | 'invalid_limits'
  | 'invalid_namespace'
  | 'invalid_key'
  | 'invalid_id'
  | 'invalid_method'
  | 'invalid_target'
  | 'invalid_value'
  | 'invalid_json'
  | 'invalid_record'
  | 'unknown_field'
  | 'unknown_schema'
  | 'scope_mismatch'
  | 'sensitive_field'
  | 'secret_value'
  | 'absolute_path'
  | 'value_too_large'
  | 'entry_too_large'
  | 'clock_regression'
  | 'encryption_required'
  | 'storage_read_failed'
  | 'storage_write_failed'
  | 'storage_remove_failed'
  | 'storage_list_failed'
  | 'recovery_conflict'
  | 'recovery_capacity_exceeded'
  | 'invalid_resync_snapshot'
  | 'authentication_required'
  | 'resync_failed';

export class OfflineFoundationError extends Error {
  readonly code: OfflineFoundationErrorCode;

  constructor(code: OfflineFoundationErrorCode) {
    super(code);
    this.name = 'OfflineFoundationError';
    this.code = code;
  }
}

export class OfflineStorageError extends OfflineFoundationError {
  constructor(code: OfflineFoundationErrorCode) {
    super(code);
    this.name = 'OfflineStorageError';
  }
}

export interface CachedReadModel<T = unknown> {
  readonly schema: typeof CACHE_ENTRY_SCHEMA;
  readonly scope: OfflineScope;
  readonly namespace: string;
  readonly key: string;
  readonly value: T;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly expiresAt: number;
  readonly byteLength: number;
  readonly readOnly: true;
  readonly fromCache: true;
}

export interface OfflineDraftTarget {
  readonly kind: string;
  readonly id?: string;
}

export interface OfflineDraft {
  readonly schema: typeof DRAFT_RECORD_SCHEMA;
  readonly draftId: string;
  readonly gatewayId: string;
  readonly userId: string;
  readonly target: OfflineDraftTarget;
  readonly body: string;
  readonly attachmentIds: readonly string[];
  readonly revision: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface OpaqueTargetRef {
  readonly kind: string;
  readonly id: string;
}

export interface ManualRecoveryStep {
  readonly required: true;
  readonly kind: 'inspect_and_start_new_operation';
  readonly autoReplay: false;
}

export interface UnknownWriteRecoveryRecord {
  readonly schema: typeof RECOVERY_RECORD_SCHEMA;
  readonly operationId: string;
  readonly gatewayId: string;
  readonly userId: string;
  readonly method: string;
  readonly target: OpaqueTargetRef | null;
  readonly state: 'manual_recovery_required';
  readonly safeToResendSameOperationId: false;
  readonly requiresUserInitiatedNewOperation: true;
  readonly manualRecovery: ManualRecoveryStep;
  readonly recordedAt: number;
}
