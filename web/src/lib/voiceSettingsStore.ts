import { useEffect, useSyncExternalStore } from 'react';
import { api, type VoiceSettingsPublic } from './api';

export const DEFAULT_VOICE_SETTINGS: VoiceSettingsPublic = Object.freeze({
  enabled: false,
  backend: 'api',
  language: 'auto',
  apiBaseUrl: 'https://api.openai.com/v1',
  apiModel: 'whisper-1',
  apiKeyConfigured: false,
  providerAccountId: null,
  localCliPath: '',
  localModelPath: '',
  localExtraArgs: '',
});

let currentSettings: VoiceSettingsPublic = DEFAULT_VOICE_SETTINGS;
let fetchedOnce = false;
let inFlightLoad: Promise<void> | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of [...listeners]) listener();
}

export function getVoiceSettingsSnapshot(): VoiceSettingsPublic {
  return currentSettings;
}

export function setVoiceSettingsStore(next: VoiceSettingsPublic): void {
  currentSettings = next;
  fetchedOnce = true;
  notify();
}

export function resetVoiceSettingsStoreForTest(): void {
  currentSettings = DEFAULT_VOICE_SETTINGS;
  fetchedOnce = false;
  inFlightLoad = null;
  notify();
}

export async function loadVoiceSettingsOnce(): Promise<VoiceSettingsPublic> {
  if (fetchedOnce) return currentSettings;
  if (!inFlightLoad) {
    inFlightLoad = api
      .voiceSettings()
      .then((res) => {
        currentSettings = res.settings;
        fetchedOnce = true;
        notify();
      })
      .catch(() => {
        /* Keep opt-in fail-closed default (enabled: false) before login or offline. */
      })
      .finally(() => {
        inFlightLoad = null;
      });
  }
  await inFlightLoad;
  return currentSettings;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useVoiceSettings(autoFetch = true): VoiceSettingsPublic {
  const snapshot = useSyncExternalStore(
    subscribe,
    getVoiceSettingsSnapshot,
    getVoiceSettingsSnapshot,
  );

  useEffect(() => {
    if (!autoFetch || typeof window === 'undefined') return;
    void loadVoiceSettingsOnce();
  }, [autoFetch]);

  return snapshot;
}
