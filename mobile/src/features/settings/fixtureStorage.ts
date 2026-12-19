import type { MobilePreferenceStorage } from './types';

export interface FixturePreferenceStorage extends MobilePreferenceStorage {
  peek(): string | null;
}

export function createFixturePreferenceStorage(
  initial: string | null = null,
): FixturePreferenceStorage {
  let stored = initial;
  return {
    async read() {
      return stored;
    },
    async write(serialized: string) {
      stored = serialized;
    },
    async remove() {
      stored = null;
    },
    peek() {
      return stored;
    },
  };
}
