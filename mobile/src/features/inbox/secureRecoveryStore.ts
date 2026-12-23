import {
  createExpoSecureKeyValueStore,
  type SecureKeyValueStore,
} from '../../security/secureKeyValueStore';
import type { InboxItemGuard, InboxRecoveryStore } from './types';

class UnreadableInboxRecoveryStore implements InboxRecoveryStore {
  read(): readonly InboxItemGuard[] {
    throw new Error('inbox_recovery_unavailable');
  }

  write(): never {
    throw new Error('inbox_recovery_unavailable');
  }
}

class SecureInboxRecoveryStore implements InboxRecoveryStore {
  private guards: readonly InboxItemGuard[];

  constructor(
    private readonly store: SecureKeyValueStore,
    private readonly key: string,
    initial: readonly InboxItemGuard[],
  ) {
    this.guards = Object.freeze(initial.map((guard) => Object.freeze({ ...guard })));
  }

  read(): readonly InboxItemGuard[] {
    return this.guards.map((guard) => ({ ...guard }));
  }

  async write(guards: readonly InboxItemGuard[]): Promise<void> {
    const normalized = guards.map((guard) => ({
      itemId: guard.itemId,
      operationId: guard.operationId,
      revision: guard.revision,
      status: guard.status,
    }));
    await this.store.setItem(this.key, JSON.stringify(normalized));
    this.guards = Object.freeze(normalized.map((guard) => Object.freeze(guard)));
  }
}

export function inboxRecoveryStorageKey(partition: string): string {
  let encoded = '';
  for (let index = 0; index < partition.length; index += 1) {
    encoded += partition.charCodeAt(index).toString(16).padStart(4, '0');
  }
  return `sovrel.mobile.inbox.v1.${encoded}`;
}

export function createUnreadableInboxRecoveryStore(): InboxRecoveryStore {
  return new UnreadableInboxRecoveryStore();
}

export async function loadSecureInboxRecoveryStore(
  partition: string,
  store: SecureKeyValueStore = createExpoSecureKeyValueStore(),
  legacyPartition: string | null = null,
): Promise<InboxRecoveryStore> {
  const key = inboxRecoveryStorageKey(partition);
  try {
    const raw = await store.getItem(key);
    if (raw === null) {
      if (legacyPartition && legacyPartition !== partition) {
        const legacyKey = inboxRecoveryStorageKey(legacyPartition);
        const legacyRaw = await store.getItem(legacyKey);
        if (legacyRaw !== null) {
          const parsedLegacy = JSON.parse(legacyRaw) as unknown;
          if (!Array.isArray(parsedLegacy)) return new UnreadableInboxRecoveryStore();
          try {
            await store.setItem(key, legacyRaw);
          } catch {
            return new SecureInboxRecoveryStore(
              store,
              legacyKey,
              parsedLegacy as readonly InboxItemGuard[],
            );
          }
          try {
            await store.deleteItem(legacyKey);
          } catch {
            // The new scoped key is authoritative; a stale legacy copy cannot win on read.
          }
          return new SecureInboxRecoveryStore(store, key, parsedLegacy as readonly InboxItemGuard[]);
        }
      }
      return new SecureInboxRecoveryStore(store, key, []);
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return new UnreadableInboxRecoveryStore();
    return new SecureInboxRecoveryStore(
      store,
      key,
      parsed as readonly InboxItemGuard[],
    );
  } catch {
    return new UnreadableInboxRecoveryStore();
  }
}
