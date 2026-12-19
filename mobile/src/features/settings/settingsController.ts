import {
  applyMobilePreferencePatch,
  parseStoredMobilePreferences,
  serializeMobilePreferences,
  validatePreferencePatch,
} from './settingsPolicy';
import {
  DEFAULT_MOBILE_PREFERENCES,
  INITIAL_MOBILE_SETTINGS_STATE,
  type MobilePreferenceStorage,
  type MobileSettingsErrorCode,
  type MobileSettingsState,
  type MobileSettingsUpdateResult,
} from './types';

function isPreferenceStorage(value: unknown): value is MobilePreferenceStorage {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    typeof (value as { read?: unknown }).read === 'function' &&
    typeof (value as { write?: unknown }).write === 'function'
  );
}

export class MobileSettingsController {
  private readonly storage: MobilePreferenceStorage;
  private readonly listeners = new Set<(state: MobileSettingsState) => void>();
  private state: MobileSettingsState = INITIAL_MOBILE_SETTINGS_STATE;
  private generation = 0;

  constructor(storage: MobilePreferenceStorage) {
    if (!isPreferenceStorage(storage)) throw new TypeError('invalid_preference_storage');
    this.storage = storage;
  }

  getState(): MobileSettingsState {
    return this.state;
  }

  subscribe(listener: (state: MobileSettingsState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async load(): Promise<void> {
    if (this.isDisposed()) return;
    const generation = ++this.generation;
    this.setState({ phase: 'loading', errorCode: null });
    try {
      const raw = await this.storage.read();
      if (generation !== this.generation || this.isDisposed()) return;
      if (raw === null) {
        this.setState({
          phase: 'ready',
          preferences: DEFAULT_MOBILE_PREFERENCES,
          errorCode: null,
        });
        return;
      }
      if (typeof raw !== 'string') {
        this.setState({
          phase: 'ready',
          preferences: DEFAULT_MOBILE_PREFERENCES,
          errorCode: 'preferences_invalid',
        });
        return;
      }
      const preferences = parseStoredMobilePreferences(raw);
      if (!preferences) {
        this.setState({
          phase: 'ready',
          preferences: DEFAULT_MOBILE_PREFERENCES,
          errorCode: 'preferences_invalid',
        });
        return;
      }
      this.setState({ phase: 'ready', preferences, errorCode: null });
    } catch {
      if (generation !== this.generation || this.isDisposed()) return;
      this.setState({
        phase: 'error',
        preferences: DEFAULT_MOBILE_PREFERENCES,
        saving: false,
        errorCode: 'preferences_unavailable',
      });
    }
  }

  async update(patch: unknown): Promise<MobileSettingsUpdateResult> {
    if (this.state.phase !== 'ready') {
      return this.reject('preferences_not_ready');
    }
    if (this.state.saving) return this.reject('preferences_save_in_progress');
    const validation = validatePreferencePatch(patch);
    if (!validation.ok) return this.reject(validation.code);
    const next = applyMobilePreferencePatch(this.state.preferences, validation.patch);
    return this.persist(next);
  }

  async reset(): Promise<MobileSettingsUpdateResult> {
    if (this.state.phase !== 'ready') {
      return this.reject('preferences_not_ready');
    }
    if (this.state.saving) return this.reject('preferences_save_in_progress');
    return this.persist(DEFAULT_MOBILE_PREFERENCES);
  }

  async dispose(): Promise<void> {
    if (this.isDisposed()) return;
    this.generation += 1;
    this.setState({ phase: 'disposed', saving: false });
    this.listeners.clear();
  }

  private async persist(preferences: MobileSettingsState['preferences']): Promise<MobileSettingsUpdateResult> {
    let serialized: string;
    try {
      serialized = serializeMobilePreferences(preferences);
    } catch {
      return this.reject('preferences_invalid');
    }
    this.setState({ saving: true, errorCode: null });
    try {
      await this.storage.write(serialized);
    } catch {
      if (this.isDisposed()) {
        return Object.freeze({
          ok: false,
          code: 'preferences_persist_failed' as const,
          preferences: this.state.preferences,
        });
      }
      this.setState({ saving: false, errorCode: 'preferences_persist_failed' });
      return Object.freeze({
        ok: false,
        code: 'preferences_persist_failed' as const,
        preferences: this.state.preferences,
      });
    }
    if (this.isDisposed()) {
      return Object.freeze({
        ok: false,
        code: 'preferences_not_ready' as const,
        preferences: this.state.preferences,
      });
    }
    this.setState({ preferences, saving: false, errorCode: null });
    return Object.freeze({
      ok: true,
      preferences: this.state.preferences,
    });
  }

  private reject(code: MobileSettingsErrorCode): MobileSettingsUpdateResult {
    if (this.state.phase === 'ready') {
      this.setState({ errorCode: code });
    }
    return Object.freeze({
      ok: false,
      code,
      preferences: this.state.preferences,
    });
  }

  private setState(patch: Partial<MobileSettingsState>): void {
    if (this.isDisposed()) return;
    const next: MobileSettingsState = Object.freeze({
      ...this.state,
      ...patch,
      revision: this.state.revision + 1,
    });
    this.state = next;
    for (const listener of [...this.listeners]) listener(next);
  }

  private isDisposed(): boolean {
    return this.state.phase === 'disposed';
  }
}

export function isSafePreferenceStorage(value: unknown): value is MobilePreferenceStorage {
  return isPreferenceStorage(value);
}
