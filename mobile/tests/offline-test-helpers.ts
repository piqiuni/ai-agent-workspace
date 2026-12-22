import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import {
  OfflineFoundationError,
  type NativeEncryptedStorage,
  type OfflineClock,
  type OfflinePersistencePolicy,
  type OfflineScope,
} from '../src/features/cache/contracts';
import {
  decodeUtf8,
  encodeUtf8,
} from '../src/features/cache/strictJson';

export class MemoryEncryptedStorage implements NativeEncryptedStorage {
  readonly protection = 'encrypted-at-rest' as const;
  readonly entries = new Map<string, Uint8Array>();
  readonly #key = randomBytes(32);
  readonly calls = {
    read: [] as string[],
    write: [] as string[],
    remove: [] as string[],
    list: [] as string[],
  };
  failNextOperation: 'read' | 'write' | 'remove' | 'list' | null = null;

  async read(storageKey: string): Promise<Uint8Array | null> {
    this.calls.read.push(storageKey);
    this.#maybeFail('read');
    const value = this.entries.get(storageKey);
    return value ? this.#decrypt(value) : null;
  }

  async write(storageKey: string, plaintextPayload: Uint8Array): Promise<void> {
    this.calls.write.push(storageKey);
    this.#maybeFail('write');
    this.entries.set(storageKey, this.#encrypt(plaintextPayload));
  }

  async remove(storageKey: string): Promise<void> {
    this.calls.remove.push(storageKey);
    this.#maybeFail('remove');
    this.entries.delete(storageKey);
  }

  async listKeys(prefix: string): Promise<readonly string[]> {
    this.calls.list.push(prefix);
    this.#maybeFail('list');
    return [...this.entries.keys()].filter((key) => key.startsWith(prefix)).sort();
  }

  keyList(): readonly string[] {
    return [...this.entries.keys()].sort();
  }

  readJson(storageKey: string): Record<string, unknown> {
    const bytes = this.entries.get(storageKey);
    assert.ok(bytes, `missing storage key ${storageKey}`);
    const parsed = JSON.parse(decodeUtf8(this.#decrypt(bytes))) as unknown;
    assert.ok(parsed && typeof parsed === 'object' && !Array.isArray(parsed));
    return parsed as Record<string, unknown>;
  }

  writeJson(storageKey: string, value: unknown): void {
    this.entries.set(storageKey, this.#encrypt(encodeUtf8(JSON.stringify(value))));
  }

  readRaw(storageKey: string): Uint8Array {
    const bytes = this.entries.get(storageKey);
    assert.ok(bytes, `missing storage key ${storageKey}`);
    return new Uint8Array(bytes);
  }

  rawContainsText(storageKey: string, text: string): boolean {
    return Buffer.from(this.readRaw(storageKey)).includes(Buffer.from(text, 'utf8'));
  }

  #maybeFail(operation: 'read' | 'write' | 'remove' | 'list'): void {
    if (this.failNextOperation !== operation) return;
    this.failNextOperation = null;
    throw new Error('native_storage_failed_with_private_detail');
  }

  #encrypt(plaintext: Uint8Array): Uint8Array {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return new Uint8Array(Buffer.concat([Buffer.from([1]), iv, tag, ciphertext]));
  }

  #decrypt(blob: Uint8Array): Uint8Array {
    const bytes = Buffer.from(blob);
    if (bytes.length < 29 || bytes[0] !== 1) {
      throw new Error('invalid_encrypted_blob');
    }
    const iv = bytes.subarray(1, 13);
    const tag = bytes.subarray(13, 29);
    const ciphertext = bytes.subarray(29);
    const decipher = createDecipheriv('aes-256-gcm', this.#key, iv);
    decipher.setAuthTag(tag);
    return new Uint8Array(Buffer.concat([decipher.update(ciphertext), decipher.final()]));
  }
}

export class TestClock implements OfflineClock {
  current: number;

  constructor(current = 1_000) {
    this.current = current;
  }

  now(): number {
    return this.current;
  }
}

export function scope(gatewayId = 'gw:v1:gateway-a', userId = 'user-a'): OfflineScope {
  return Object.freeze({ gatewayId, userId });
}

export function memoryPolicy(): OfflinePersistencePolicy {
  return { mode: 'do-not-persist' };
}

export function encryptedPolicy(
  storage: NativeEncryptedStorage,
): OfflinePersistencePolicy {
  return { mode: 'encrypted-at-rest', storage };
}

export async function expectOfflineError(
  operation: Promise<unknown> | (() => unknown),
  code: OfflineFoundationError['code'],
): Promise<OfflineFoundationError> {
  let captured: OfflineFoundationError | null = null;
  const run = async (): Promise<void> => {
    await (typeof operation === 'function' ? operation() : operation);
  };
  await assert.rejects(run, (error: unknown) => {
    assert.ok(error instanceof OfflineFoundationError);
    assert.equal(error.code, code);
    assert.equal(error.message, code);
    captured = error;
    return true;
  });
  assert.ok(captured);
  return captured;
}

export function assertOfflineThrow(
  operation: () => unknown,
  code: OfflineFoundationError['code'],
): OfflineFoundationError {
  let captured: OfflineFoundationError | null = null;
  assert.throws(operation, (error: unknown) => {
    assert.ok(error instanceof OfflineFoundationError);
    assert.equal(error.code, code);
    assert.equal(error.message, code);
    captured = error;
    return true;
  });
  assert.ok(captured);
  return captured;
}
