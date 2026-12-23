import {
  createExpoSecureKeyValueStore,
  type SecureKeyValueStore,
} from '../../security/secureKeyValueStore';
import { bytesToHex, ComposerSha256 } from './composerSha256';
import { isMobileOperationId } from '../../shared/mobileOperationIds';

const SAFE_SCOPE_PART = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,255}$/;
const SAFE_WRITE_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,159}$/;
const KEY_PREFIX = 'sovrel.composer.unknown-writes.v1.';
const persistentCache = new Map<string, Set<string>>();

export interface UnknownWriteGuardScope {
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly userScope: string;
  readonly sessionId: string;
}

export interface ComposerUnknownWriteGuard {
  load(): Promise<readonly string[]>;
  record(operationId: string): Promise<void>;
}

export interface UnknownWriteGuardOptions {
  readonly storage?: SecureKeyValueStore;
}

export function createPersistentUnknownWriteGuard(
  scope: UnknownWriteGuardScope,
  options: UnknownWriteGuardOptions = {},
): ComposerUnknownWriteGuard {
  if (
    !SAFE_SCOPE_PART.test(scope.gatewayId) ||
    !SAFE_SCOPE_PART.test(scope.deviceId) ||
    !SAFE_SCOPE_PART.test(scope.userScope) ||
    !SAFE_SCOPE_PART.test(scope.sessionId)
  ) {
    throw new TypeError('invalid_unknown_write_guard_scope');
  }
  const storageKey = hashedStorageKey(scope);
  const storage = options.storage ?? createExpoSecureKeyValueStore();
  return {
    async load() {
      const cached = persistentCache.get(storageKey) ?? new Set<string>();
      persistentCache.set(storageKey, cached);
      let raw: string | null;
      try {
        raw = await storage.getItem(storageKey);
      } catch {
        throw new Error('unknown_write_guard_unreadable');
      }
      if (raw !== null) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          throw new Error('unknown_write_guard_unreadable');
        }
        if (
          !Array.isArray(parsed) ||
          parsed.some((value) => !isStoredWriteId(value))
        ) {
          throw new Error('unknown_write_guard_unreadable');
        }
        for (const id of parsed) cached.add(id);
      }
      return Object.freeze([...cached]);
    },
    async record(operationId) {
      if (!isStoredWriteId(operationId)) {
        throw new Error('unknown_write_guard_invalid_id');
      }
      const cached = persistentCache.get(storageKey) ?? new Set<string>();
      persistentCache.set(storageKey, cached);
      cached.add(operationId);
      try {
        await storage.setItem(
          storageKey,
          JSON.stringify([...cached].sort()),
        );
      } catch {
        throw new Error('unknown_write_guard_unreadable');
      }
    },
  };
}

export const unavailableUnknownWriteGuard: ComposerUnknownWriteGuard =
  Object.freeze({
    async load(): Promise<readonly string[]> {
      throw new Error('unknown_write_guard_unavailable');
    },
    async record(): Promise<void> {
      throw new Error('unknown_write_guard_unavailable');
    },
  });

function isStoredWriteId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    SAFE_WRITE_ID.test(value) &&
    (isMobileOperationId(value) ||
      value === 'upload-outcome-unknown' ||
      value === 'persistent-guard-unreadable')
  );
}

function hashedStorageKey(scope: UnknownWriteGuardScope): string {
  const canonical = JSON.stringify([
    scope.gatewayId,
    scope.deviceId,
    scope.userScope,
    scope.sessionId,
  ]);
  const digest = bytesToHex(
    new ComposerSha256()
      .update(new TextEncoder().encode(canonical))
      .digest(),
  );
  return `${KEY_PREFIX}${digest}`;
}
