import {
  OfflineFoundationError,
  OfflineStorageError,
  type NativeEncryptedStorage,
  type OfflinePersistencePolicy,
  type OfflineScope,
} from './contracts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assertStorageBoundary(storage: unknown): NativeEncryptedStorage {
  if (
    !isRecord(storage) ||
    storage.protection !== 'encrypted-at-rest' ||
    typeof storage.read !== 'function' ||
    typeof storage.write !== 'function' ||
    typeof storage.remove !== 'function' ||
    typeof storage.listKeys !== 'function'
  ) {
    throw new OfflineStorageError('encryption_required');
  }
  return storage as unknown as NativeEncryptedStorage;
}

export function assertPersistencePolicy(
  policy: unknown,
): asserts policy is OfflinePersistencePolicy {
  if (!isRecord(policy)) throw new OfflineStorageError('invalid_policy');
  if (policy.mode === 'do-not-persist') {
    if (Object.keys(policy).some((key) => key !== 'mode')) {
      throw new OfflineStorageError('invalid_policy');
    }
    return;
  }
  if (policy.mode === 'encrypted-at-rest') {
    const keys = Object.keys(policy);
    if (
      keys.length !== 2 ||
      !keys.includes('mode') ||
      !keys.includes('storage')
    ) {
      throw new OfflineStorageError('invalid_policy');
    }
    assertStorageBoundary(policy.storage);
    return;
  }
  throw new OfflineStorageError('invalid_policy');
}

function cloneBytes(value: Uint8Array): Uint8Array {
  return new Uint8Array(value);
}

export class OfflinePartitionBackend {
  readonly #prefix: string;
  readonly #storage: NativeEncryptedStorage | null;
  readonly #volatile = new Map<string, Uint8Array>();

  constructor(policy: OfflinePersistencePolicy, prefix: string) {
    assertPersistencePolicy(policy);
    this.#prefix = prefix;
    this.#storage = policy.mode === 'encrypted-at-rest' ? policy.storage : null;
  }

  get persistent(): boolean {
    return this.#storage !== null;
  }

  storageKey(gatewayId: string, userId: string): string {
    return `${this.#prefix}${gatewayId.length}:${gatewayId}:${userId.length}:${userId}`;
  }

  storageKeyForScope(scope: OfflineScope): string {
    return this.storageKey(scope.gatewayId, scope.userId);
  }

  async read(storageKey: string): Promise<Uint8Array | null> {
    if (!this.#storage) {
      const value = this.#volatile.get(storageKey);
      return value ? cloneBytes(value) : null;
    }
    let result: unknown;
    try {
      result = await this.#storage.read(storageKey);
    } catch (error) {
      if (error instanceof OfflineStorageError) throw error;
      throw new OfflineStorageError('storage_read_failed');
    }
    if (result === null) return null;
    if (!(result instanceof Uint8Array)) {
      throw new OfflineStorageError('storage_read_failed');
    }
    return cloneBytes(result);
  }

  async write(storageKey: string, payload: Uint8Array): Promise<void> {
    if (!this.#storage) {
      this.#volatile.set(storageKey, cloneBytes(payload));
      return;
    }
    try {
      await this.#storage.write(storageKey, cloneBytes(payload));
    } catch (error) {
      if (error instanceof OfflineStorageError) throw error;
      throw new OfflineStorageError('storage_write_failed');
    }
  }

  async remove(storageKey: string): Promise<void> {
    if (!this.#storage) {
      this.#volatile.delete(storageKey);
      return;
    }
    try {
      await this.#storage.remove(storageKey);
    } catch (error) {
      if (error instanceof OfflineStorageError) throw error;
      throw new OfflineStorageError('storage_remove_failed');
    }
  }

  async listKeys(): Promise<readonly string[]> {
    if (!this.#storage) {
      return [...this.#volatile.keys()].filter((key) => key.startsWith(this.#prefix)).sort();
    }
    let result: unknown;
    try {
      result = await this.#storage.listKeys(this.#prefix);
    } catch (error) {
      if (error instanceof OfflineStorageError) throw error;
      throw new OfflineStorageError('storage_list_failed');
    }
    if (
      !Array.isArray(result) ||
      result.some((key) => typeof key !== 'string' || !key.startsWith(this.#prefix))
    ) {
      throw new OfflineStorageError('storage_list_failed');
    }
    return Object.freeze([...new Set(result)].sort());
  }

  async readAll(): Promise<ReadonlyMap<string, Uint8Array>> {
    const keys = await this.listKeys();
    const output = new Map<string, Uint8Array>();
    for (const key of keys) {
      const value = await this.read(key);
      if (value) output.set(key, value);
    }
    return output;
  }

  async applyBatch(
    writes: ReadonlyMap<string, Uint8Array>,
    removes: readonly string[],
  ): Promise<void> {
    if (removes.some((key) => writes.has(key))) {
      throw new OfflineFoundationError('invalid_record');
    }
    for (const key of [...writes.keys()].sort()) {
      await this.write(key, writes.get(key)!);
    }
    let firstRemoveError: unknown = null;
    for (const key of [...new Set(removes)].sort()) {
      try {
        await this.remove(key);
      } catch (error) {
        if (firstRemoveError === null) firstRemoveError = error;
      }
    }
    if (firstRemoveError !== null) throw firstRemoveError;
  }
}
