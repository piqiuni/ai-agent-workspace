export const INPUT_REUSE_SCHEMA_VERSION = 1;
export const MAX_RECENT_INPUTS = 50;
export const MAX_SAVED_INPUTS = 100;
export const MAX_INPUT_CHARS = 32_000;
export const MAX_INPUT_TITLE_CHARS = 120;
export const MAX_INPUT_LIBRARY_BYTES = 2 * 1024 * 1024;
export const RECENT_INPUT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface InputReuseEntry {
  id: string;
  text: string;
  title: string;
  favorite: boolean;
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number;
}

export interface InputReuseState {
  version: typeof INPUT_REUSE_SCHEMA_VERSION;
  userId: string;
  historyEnabled: boolean;
  entries: InputReuseEntry[];
}

export type InputReuseError =
  | 'invalid_user'
  | 'invalid_text'
  | 'title_required'
  | 'template_limit'
  | 'byte_limit'
  | 'duplicate_text'
  | 'not_found'
  | 'storage_failure';

export interface InputReuseMutation {
  ok: boolean;
  state: InputReuseState;
  code?: InputReuseError;
}

const ID_RE = /^ir-[0-9a-f]{8}-[0-9a-f]{8}$/;
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;

export function emptyInputReuseState(userId: string): InputReuseState {
  return {
    version: INPUT_REUSE_SCHEMA_VERSION,
    userId: String(userId || '').trim(),
    historyEnabled: false,
    entries: [],
  };
}

export function inputReuseId(text: string): string {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    first ^= code;
    first = Math.imul(first, 0x01000193);
    second ^= code + index;
    second = Math.imul(second, 0x85ebca6b);
  }
  return `ir-${(first >>> 0).toString(16).padStart(8, '0')}-${(second >>> 0)
    .toString(16)
    .padStart(8, '0')}`;
}

export function normalizeInputText(text: string): string | null {
  if (typeof text !== 'string' || !text.trim()) return null;
  if (text.length > MAX_INPUT_CHARS || CONTROL_RE.test(text)) return null;
  return text;
}

export function normalizeInputTitle(title: string): string {
  return String(title ?? '')
    .replace(CONTROL_RE, '')
    .trim()
    .slice(0, MAX_INPUT_TITLE_CHARS);
}

export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function validTimestamp(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function parseEntry(raw: unknown): InputReuseEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.id !== 'string' || !ID_RE.test(value.id)) return null;
  const text = normalizeInputText(typeof value.text === 'string' ? value.text : '');
  if (!text || inputReuseId(text) !== value.id) return null;
  const createdAt = validTimestamp(value.createdAt);
  const updatedAt = validTimestamp(value.updatedAt);
  const lastUsedAt = validTimestamp(value.lastUsedAt);
  if (createdAt === null || updatedAt === null || lastUsedAt === null) return null;
  return {
    id: value.id,
    text,
    title: normalizeInputTitle(typeof value.title === 'string' ? value.title : ''),
    favorite: value.favorite === true,
    pinned: value.pinned === true,
    createdAt,
    updatedAt,
    lastUsedAt,
  };
}

function normalizeEntries(
  entries: readonly InputReuseEntry[],
  now: number,
): InputReuseEntry[] | null {
  const ids = new Set<string>();
  const parsed: InputReuseEntry[] = [];
  for (const entry of entries) {
    if (ids.has(entry.id)) return null;
    ids.add(entry.id);
    parsed.push(entry);
  }

  const saved = parsed
    .filter((entry) => entry.favorite)
    .sort((left, right) => {
      if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
      return right.updatedAt - left.updatedAt;
    });
  if (saved.length > MAX_SAVED_INPUTS) return null;

  const recent = parsed
    .filter((entry) => !entry.favorite)
    .filter((entry) => now - entry.lastUsedAt <= RECENT_INPUT_TTL_MS)
    .sort((left, right) => right.lastUsedAt - left.lastUsedAt)
    .slice(0, MAX_RECENT_INPUTS);

  return [...saved, ...recent];
}

export function parseInputReuseState(
  raw: string | null,
  userId: string,
  now = Date.now(),
): InputReuseState {
  const normalizedUser = String(userId || '').trim();
  const empty = emptyInputReuseState(normalizedUser);
  if (!raw || !normalizedUser) return empty;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || parsed.version !== INPUT_REUSE_SCHEMA_VERSION) return empty;
    if (parsed.userId !== normalizedUser) return empty;
    if (typeof parsed.historyEnabled !== 'boolean' || !Array.isArray(parsed.entries)) {
      return empty;
    }
    const entries: InputReuseEntry[] = [];
    for (const item of parsed.entries) {
      const entry = parseEntry(item);
      if (!entry) return empty;
      entries.push(entry);
    }
    const normalized = normalizeEntries(entries, now);
    if (!normalized) return empty;
    return {
      version: INPUT_REUSE_SCHEMA_VERSION,
      userId: normalizedUser,
      historyEnabled: parsed.historyEnabled,
      entries: parsed.historyEnabled
        ? normalized
        : normalized.filter((entry) => entry.favorite),
    };
  } catch {
    return empty;
  }
}

export function serializeInputReuseState(state: InputReuseState): string | null {
  if (state.version !== INPUT_REUSE_SCHEMA_VERSION || !state.userId) return null;
  const entries = normalizeEntries(state.entries, Date.now());
  if (!entries) return null;
  const payload = JSON.stringify({
    ...state,
    entries: state.historyEnabled ? entries : entries.filter((entry) => entry.favorite),
  });
  return utf8ByteLength(payload) <= MAX_INPUT_LIBRARY_BYTES ? payload : null;
}

export function setInputReuseHistoryEnabled(
  state: InputReuseState,
  enabled: boolean,
): InputReuseState {
  if (!state.userId) return state;
  return {
    ...state,
    historyEnabled: Boolean(enabled),
    entries: enabled
      ? state.entries
      : state.entries.filter((entry) => entry.favorite),
  };
}

export function recordSuccessfulInput(
  state: InputReuseState,
  text: string,
  now = Date.now(),
): InputReuseState {
  const normalized = normalizeInputText(text);
  if (!state.userId || !state.historyEnabled || !normalized) return state;
  const id = inputReuseId(normalized);
  const existing = state.entries.find((entry) => entry.id === id);
  const next: InputReuseEntry = existing
    ? { ...existing, updatedAt: now, lastUsedAt: now }
    : {
        id,
        text: normalized,
        title: '',
        favorite: false,
        pinned: false,
        createdAt: now,
        updatedAt: now,
        lastUsedAt: now,
      };
  const entries = normalizeEntries(
    [next, ...state.entries.filter((entry) => entry.id !== id)],
    now,
  );
  if (!entries) return state;

  let bounded = entries;
  while (
    bounded.some((entry) => !entry.favorite) &&
    utf8ByteLength(JSON.stringify({ ...state, entries: bounded })) >
      MAX_INPUT_LIBRARY_BYTES
  ) {
    const oldestRecent = bounded
      .filter((entry) => !entry.favorite)
      .sort((left, right) => left.lastUsedAt - right.lastUsedAt)[0];
    if (!oldestRecent) break;
    bounded = bounded.filter((entry) => entry.id !== oldestRecent.id);
  }
  if (
    utf8ByteLength(JSON.stringify({ ...state, entries: bounded })) >
    MAX_INPUT_LIBRARY_BYTES
  ) {
    return state;
  }
  return { ...state, entries: bounded };
}

export function saveInputTemplate(
  state: InputReuseState,
  text: string,
  title: string,
  now = Date.now(),
): InputReuseMutation {
  if (!state.userId) return { ok: false, state, code: 'invalid_user' };
  const normalized = normalizeInputText(text);
  if (!normalized) return { ok: false, state, code: 'invalid_text' };
  const cleanTitle = normalizeInputTitle(title);
  if (!cleanTitle) return { ok: false, state, code: 'title_required' };

  const id = inputReuseId(normalized);
  const existing = state.entries.find((entry) => entry.id === id);
  if (!existing?.favorite) {
    const savedCount = state.entries.filter((entry) => entry.favorite).length;
    if (savedCount >= MAX_SAVED_INPUTS) {
      return { ok: false, state, code: 'template_limit' };
    }
  }
  const next: InputReuseEntry = existing
    ? {
        ...existing,
        text: normalized,
        title: cleanTitle,
        favorite: true,
        updatedAt: now,
        lastUsedAt: now,
      }
    : {
        id,
        text: normalized,
        title: cleanTitle,
        favorite: true,
        pinned: false,
        createdAt: now,
        updatedAt: now,
        lastUsedAt: now,
      };
  const entries = normalizeEntries(
    [next, ...state.entries.filter((entry) => entry.id !== id)],
    now,
  );
  if (!entries) return { ok: false, state, code: 'template_limit' };
  const candidate = { ...state, entries };
  if (utf8ByteLength(JSON.stringify(candidate)) > MAX_INPUT_LIBRARY_BYTES) {
    return { ok: false, state, code: 'byte_limit' };
  }
  return { ok: true, state: candidate };
}

export function updateInputTemplate(
  state: InputReuseState,
  id: string,
  input: { text: string; title: string },
  now = Date.now(),
): InputReuseMutation {
  const current = state.entries.find((entry) => entry.id === id && entry.favorite);
  if (!current) return { ok: false, state, code: 'not_found' };
  const normalized = normalizeInputText(input.text);
  if (!normalized) return { ok: false, state, code: 'invalid_text' };
  const cleanTitle = normalizeInputTitle(input.title);
  if (!cleanTitle) return { ok: false, state, code: 'title_required' };
  const nextId = inputReuseId(normalized);
  if (nextId !== id && state.entries.some((entry) => entry.id === nextId)) {
    return { ok: false, state, code: 'duplicate_text' };
  }
  const candidateEntries = state.entries.map((entry) => entry.id === id
    ? {
        ...entry,
        id: nextId,
        text: normalized,
        title: cleanTitle,
        updatedAt: now,
      }
    : entry);
  const entries = normalizeEntries(candidateEntries, now);
  if (!entries) return { ok: false, state, code: 'invalid_text' };
  const candidate = { ...state, entries };
  if (utf8ByteLength(JSON.stringify(candidate)) > MAX_INPUT_LIBRARY_BYTES) {
    return { ok: false, state, code: 'byte_limit' };
  }
  return { ok: true, state: candidate };
}

export function toggleInputTemplatePin(
  state: InputReuseState,
  id: string,
): InputReuseState {
  const current = state.entries.find((entry) => entry.id === id && entry.favorite);
  if (!current) return state;
  return {
    ...state,
    entries: normalizeEntries(
      state.entries.map((entry) => entry.id === id
        ? { ...entry, pinned: !entry.pinned }
        : entry),
      Date.now(),
    ) ?? state.entries,
  };
}

export function removeInputReuseEntry(state: InputReuseState, id: string): InputReuseState {
  if (!state.entries.some((entry) => entry.id === id)) return state;
  return { ...state, entries: state.entries.filter((entry) => entry.id !== id) };
}

export function clearRecentInputs(state: InputReuseState): InputReuseState {
  return { ...state, entries: state.entries.filter((entry) => entry.favorite) };
}

export function visibleRecentInputs(
  state: InputReuseState,
  query = '',
  now = Date.now(),
): InputReuseEntry[] {
  const needle = query.trim().toLocaleLowerCase();
  return state.entries
    .filter((entry) => !entry.favorite)
    .filter((entry) => now - entry.lastUsedAt <= RECENT_INPUT_TTL_MS)
    .sort((left, right) => right.lastUsedAt - left.lastUsedAt)
    .filter((entry) => !needle || entry.text.toLocaleLowerCase().includes(needle))
    .slice(0, MAX_RECENT_INPUTS);
}

export function visibleSavedInputs(
  state: InputReuseState,
  query = '',
): InputReuseEntry[] {
  const needle = query.trim().toLocaleLowerCase();
  return state.entries
    .filter((entry) => entry.favorite)
    .sort((left, right) => {
      if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
      return right.updatedAt - left.updatedAt;
    })
    .filter((entry) => {
      if (!needle) return true;
      return (
        entry.title.toLocaleLowerCase().includes(needle) ||
        entry.text.toLocaleLowerCase().includes(needle)
      );
    })
    .slice(0, MAX_SAVED_INPUTS);
}
