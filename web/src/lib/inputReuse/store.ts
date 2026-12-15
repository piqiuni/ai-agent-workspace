import { desktopBridge, type KeyValueStore } from '../desktop';
import {
  clearRecentInputs,
  emptyInputReuseState,
  parseInputReuseState,
  recordSuccessfulInput,
  removeInputReuseEntry,
  saveInputTemplate,
  serializeInputReuseState,
  setInputReuseHistoryEnabled,
  toggleInputTemplatePin,
  updateInputTemplate,
  type InputReuseMutation,
  type InputReuseState,
} from './model';

export const INPUT_REUSE_STORAGE_PREFIX = 'sovrel.input-reuse.v1.';

export function inputReuseStorageKey(userId: string): string {
  const normalized = String(userId || '').trim();
  if (!normalized) return '';
  return `${INPUT_REUSE_STORAGE_PREFIX}${encodeURIComponent(normalized)}`;
}

export function loadInputReuseState(
  userId: string,
  storage: KeyValueStore = desktopBridge.storage,
  now = Date.now(),
): InputReuseState {
  const key = inputReuseStorageKey(userId);
  if (!key) return emptyInputReuseState('');
  try {
    return parseInputReuseState(storage.getItem(key), String(userId).trim(), now);
  } catch {
    return emptyInputReuseState(String(userId).trim());
  }
}

export function saveInputReuseState(
  state: InputReuseState,
  storage: KeyValueStore = desktopBridge.storage,
): boolean {
  const key = inputReuseStorageKey(state.userId);
  const payload = serializeInputReuseState(state);
  if (!key || !payload) return false;
  try {
    storage.setItem(key, payload);
    return true;
  } catch {
    return false;
  }
}

export function recordSuccessfulInputForUser(
  userId: string,
  text: string,
  storage: KeyValueStore = desktopBridge.storage,
  now = Date.now(),
): boolean {
  if (!inputReuseStorageKey(userId)) return false;
  const state = loadInputReuseState(userId, storage, now);
  if (!state.historyEnabled) return false;
  const next = recordSuccessfulInput(state, text, now);
  if (next === state) return false;
  return saveInputReuseState(next, storage);
}

export function recordDeliveredInputForUser(
  userId: string,
  text: string,
  result: { ok?: boolean; mode?: string | null; queued?: boolean } | null | undefined,
  storage: KeyValueStore = desktopBridge.storage,
  now = Date.now(),
): boolean {
  if (!result || result.ok === false || result.queued === true) return false;
  const mode = typeof result?.mode === 'string' ? result.mode.toLowerCase() : '';
  if (
    mode &&
    ['queue', 'queued', 'failed', 'failure', 'error', 'unknown', 'outcome_unknown', 'canceled', 'cancelled']
      .includes(mode)
  ) {
    return false;
  }
  const recognized =
    result.ok === true ||
    ['start', 'steer', 'auto', 'accepted', 'sent', 'resume', 'create'].includes(mode);
  return recognized ? recordSuccessfulInputForUser(userId, text, storage, now) : false;
}

export function setInputReuseHistory(
  userId: string,
  enabled: boolean,
  storage: KeyValueStore = desktopBridge.storage,
): InputReuseMutation {
  const state = loadInputReuseState(userId, storage);
  const next = setInputReuseHistoryEnabled(state, enabled);
  return saveInputReuseState(next, storage)
    ? { ok: true, state: next }
    : { ok: false, state, code: 'storage_failure' };
}

export function saveNamedInputTemplate(
  userId: string,
  text: string,
  title: string,
  storage: KeyValueStore = desktopBridge.storage,
): InputReuseMutation {
  const state = loadInputReuseState(userId, storage);
  const result = saveInputTemplate(state, text, title);
  if (!result.ok) return result;
  return saveInputReuseState(result.state, storage)
    ? result
    : { ok: false, state: result.state, code: 'storage_failure' };
}

export function editNamedInputTemplate(
  userId: string,
  id: string,
  text: string,
  title: string,
  storage: KeyValueStore = desktopBridge.storage,
): InputReuseMutation {
  const state = loadInputReuseState(userId, storage);
  const result = updateInputTemplate(state, id, { text, title });
  if (!result.ok) return result;
  return saveInputReuseState(result.state, storage)
    ? result
    : { ok: false, state: result.state, code: 'storage_failure' };
}

export function toggleNamedInputPin(
  userId: string,
  id: string,
  storage: KeyValueStore = desktopBridge.storage,
): InputReuseMutation {
  const state = loadInputReuseState(userId, storage);
  const next = toggleInputTemplatePin(state, id);
  return saveInputReuseState(next, storage)
    ? { ok: true, state: next }
    : { ok: false, state, code: 'storage_failure' };
}

export function removeInputForUser(
  userId: string,
  id: string,
  storage: KeyValueStore = desktopBridge.storage,
): InputReuseMutation {
  const state = loadInputReuseState(userId, storage);
  const next = removeInputReuseEntry(state, id);
  return saveInputReuseState(next, storage)
    ? { ok: true, state: next }
    : { ok: false, state, code: 'storage_failure' };
}

export function clearRecentInputHistory(
  userId: string,
  storage: KeyValueStore = desktopBridge.storage,
): InputReuseMutation {
  const state = loadInputReuseState(userId, storage);
  const next = clearRecentInputs(state);
  return saveInputReuseState(next, storage)
    ? { ok: true, state: next }
    : { ok: false, state, code: 'storage_failure' };
}
