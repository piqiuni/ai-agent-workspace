import { desktopBridge, type KeyValueStore } from './desktop';

export type DefaultCwdPolicy = 'last-used' | 'project-root' | 'ask';

export interface ProjectRulePrefs {
  defaultCwdPolicy: DefaultCwdPolicy;
  preferWorktree: boolean;
  rememberLastTabs: boolean;
}

export const PROJECT_RULES_STORAGE_KEY = 'codex.prefs.projectRules.v1';
export const PROJECT_RULES_CHANGE_EVENT = 'codex:projectruleschange';

export const DEFAULT_PROJECT_RULE_PREFS: ProjectRulePrefs = {
  defaultCwdPolicy: 'last-used',
  preferWorktree: false,
  rememberLastTabs: true,
};

export function isDefaultCwdPolicy(value: unknown): value is DefaultCwdPolicy {
  return value === 'last-used' || value === 'project-root' || value === 'ask';
}

export function normalizeProjectRulePrefs(
  raw?: Partial<ProjectRulePrefs> | null,
): ProjectRulePrefs {
  return {
    defaultCwdPolicy: isDefaultCwdPolicy(raw?.defaultCwdPolicy)
      ? raw.defaultCwdPolicy
      : DEFAULT_PROJECT_RULE_PREFS.defaultCwdPolicy,
    preferWorktree:
      typeof raw?.preferWorktree === 'boolean'
        ? raw.preferWorktree
        : DEFAULT_PROJECT_RULE_PREFS.preferWorktree,
    rememberLastTabs:
      typeof raw?.rememberLastTabs === 'boolean'
        ? raw.rememberLastTabs
        : DEFAULT_PROJECT_RULE_PREFS.rememberLastTabs,
  };
}

export function loadProjectRulePrefs(
  storage: KeyValueStore = desktopBridge.storage,
): ProjectRulePrefs {
  try {
    const raw = storage.getItem(PROJECT_RULES_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PROJECT_RULE_PREFS };
    return normalizeProjectRulePrefs(JSON.parse(raw) as Partial<ProjectRulePrefs>);
  } catch {
    return { ...DEFAULT_PROJECT_RULE_PREFS };
  }
}

export function saveProjectRulePrefs(
  patch: Partial<ProjectRulePrefs>,
  storage: KeyValueStore = desktopBridge.storage,
): ProjectRulePrefs {
  const current = loadProjectRulePrefs(storage);
  const next = normalizeProjectRulePrefs({ ...current, ...patch });
  try {
    storage.setItem(PROJECT_RULES_STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* private mode / quota */
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent<ProjectRulePrefs>(PROJECT_RULES_CHANGE_EVENT, { detail: next }),
    );
  }
  return next;
}

export function subscribeProjectRulePrefs(
  listener: (prefs: ProjectRulePrefs) => void,
): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<ProjectRulePrefs>).detail;
    listener(detail ? normalizeProjectRulePrefs(detail) : loadProjectRulePrefs());
  };
  window.addEventListener(PROJECT_RULES_CHANGE_EVENT, handler);
  return () => window.removeEventListener(PROJECT_RULES_CHANGE_EVENT, handler);
}
