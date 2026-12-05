import { useSyncExternalStore } from 'react';
import type { Catalog, Locale, MessageKey } from './types';
import { zhCNBase } from './locales/zh-CN/base';
import { enUSBase } from './locales/en-US/base';

const STORAGE_KEY = 'codex.prefs.locale';
const DEFAULT_LOCALE: Locale = 'zh-CN';

const CATALOGS: Record<Locale, Partial<Catalog>> = {
  'zh-CN': zhCNBase,
  'en-US': enUSBase,
};

function isLocale(value: string | null): value is Locale {
  return value === 'zh-CN' || value === 'en-US';
}

let current: Locale = readStoredLocale();
let catalogRevision = 0;
let storeSnapshot = `${current}:${catalogRevision}`;
const listeners = new Set<() => void>();

function readStoredLocale(): Locale {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (isLocale(raw)) return raw;
  } catch {
    /* private mode */
  }
  return DEFAULT_LOCALE;
}

export function getLocale(): Locale {
  return current;
}

function getStoreSnapshot(): string {
  return storeSnapshot;
}

function notifyListeners(): void {
  storeSnapshot = `${current}:${catalogRevision}`;
  for (const listener of [...listeners]) listener();
}

export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function applyDocumentLang(locale: Locale): void {
  if (typeof document !== 'undefined') {
    document.documentElement.lang = locale;
  }
}

export function setLocale(next: Locale): void {
  if (next === current) return;
  current = next;
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    /* private mode */
  }
  applyDocumentLang(next);
  notifyListeners();
}

/** Apply the persisted locale once at boot, before the first render. */
export function initLocale(): void {
  current = readStoredLocale();
  storeSnapshot = `${current}:${catalogRevision}`;
  applyDocumentLang(current);
}

export function isDefaultLocale(): boolean {
  return current === DEFAULT_LOCALE;
}

export function catalogFor(locale: Locale): Partial<Catalog> {
  return CATALOGS[locale];
}

/** Add lazy feature copy without replacing the synchronously loaded base copy. */
export function registerCatalogMessages(
  locale: Locale,
  messages: Record<string, string>,
): void {
  const existing = CATALOGS[locale];
  let changed = false;
  for (const [key, value] of Object.entries(messages)) {
    if (existing[key as MessageKey] !== value) {
      changed = true;
      break;
    }
  }
  if (!changed) return;
  CATALOGS[locale] = { ...existing, ...messages };
  if (locale === current) {
    catalogRevision += 1;
    notifyListeners();
  }
}

function interpolate(template: string, vars?: Record<string, string | number>): string {
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (match, name) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match,
  );
}

export function translate(
  locale: Locale,
  key: MessageKey,
  vars?: Record<string, string | number>,
): string {
  const value = CATALOGS[locale][key];
  if (value === undefined) return `⟦${key}⟧`;
  return interpolate(value, vars);
}

/** Translate against the current locale without subscribing to changes. */
export function tNow(
  key: MessageKey,
  vars?: Record<string, string | number>,
): string {
  return translate(current, key, vars);
}

export interface Translator {
  locale: Locale;
  t: (key: MessageKey, vars?: Record<string, string | number>) => string;
}

const TRANSLATORS: Record<Locale, Translator> = {
  'zh-CN': Object.freeze({
    locale: 'zh-CN',
    t: (key: MessageKey, vars?: Record<string, string | number>) =>
      translate('zh-CN', key, vars),
  }),
  'en-US': Object.freeze({
    locale: 'en-US',
    t: (key: MessageKey, vars?: Record<string, string | number>) =>
      translate('en-US', key, vars),
  }),
};

export function useT(): Translator {
  const snapshot = useSyncExternalStore(
    subscribeLocale,
    getStoreSnapshot,
    getStoreSnapshot,
  );
  const locale: Locale = snapshot.startsWith('en-US:') ? 'en-US' : 'zh-CN';
  return TRANSLATORS[locale];
}
