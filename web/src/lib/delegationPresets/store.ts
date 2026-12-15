import { desktopBridge, type KeyValueStore } from '../desktop';
import {
  emptyDelegationPresetState,
  parseDelegationPresetState,
  removeDelegationPreset,
  saveDelegationPreset,
  serializeDelegationPresetState,
  type DelegationPresetMutation,
  type DelegationPresetState,
  type DelegationPresetStep,
} from './model';

export const DELEGATION_PRESET_STORAGE_PREFIX = 'sovrel.delegation-presets.v1.';

export function delegationPresetStorageKey(userId: string): string {
  const normalized = String(userId || '').trim();
  return normalized
    ? `${DELEGATION_PRESET_STORAGE_PREFIX}${encodeURIComponent(normalized)}`
    : '';
}

export function loadDelegationPresetState(
  userId: string,
  storage: KeyValueStore = desktopBridge.storage,
): DelegationPresetState {
  const key = delegationPresetStorageKey(userId);
  if (!key) return emptyDelegationPresetState('');
  try {
    return parseDelegationPresetState(storage.getItem(key), String(userId).trim());
  } catch {
    return emptyDelegationPresetState(String(userId).trim());
  }
}

export function saveDelegationPresetState(
  state: DelegationPresetState,
  storage: KeyValueStore = desktopBridge.storage,
): boolean {
  const key = delegationPresetStorageKey(state.userId);
  const payload = serializeDelegationPresetState(state);
  if (!key || !payload) return false;
  try {
    storage.setItem(key, payload);
    return true;
  } catch {
    return false;
  }
}

export function saveDelegationPresetForUser(
  userId: string,
  input: { id?: string; title: string; steps: DelegationPresetStep[] },
  storage: KeyValueStore = desktopBridge.storage,
): DelegationPresetMutation {
  const state = loadDelegationPresetState(userId, storage);
  const result = saveDelegationPreset(state, input);
  if (!result.ok) return result;
  return saveDelegationPresetState(result.state, storage)
    ? result
    : { ok: false, state, code: 'storage_failure' };
}

export function removeDelegationPresetForUser(
  userId: string,
  id: string,
  storage: KeyValueStore = desktopBridge.storage,
): DelegationPresetMutation {
  const state = loadDelegationPresetState(userId, storage);
  const result = removeDelegationPreset(state, id);
  if (!result.ok) return result;
  return saveDelegationPresetState(result.state, storage)
    ? result
    : { ok: false, state, code: 'storage_failure' };
}
