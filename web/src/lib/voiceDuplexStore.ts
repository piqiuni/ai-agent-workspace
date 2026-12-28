import { useEffect, useSyncExternalStore } from 'react';
import { api, type VoiceDuplexSettingsPublic } from './api';

export const DEFAULT_VOICE_DUPLEX_SETTINGS: VoiceDuplexSettingsPublic = Object.freeze({
  enabled: false,
  autoSendEnabled: false,
  bargeInEnabled: true,
  vadSilenceMs: 900,
  vadThreshold: 0.035,
  maxTurnDurationSec: 45,
  idleAutoStopSec: 90,
  maxSessionDurationMin: 15,
  maxTurnsPerSession: 30,
  ttsEnabled: false,
  ttsBackend: 'browser',
  ttsApiBaseUrl: 'https://api.openai.com/v1',
  ttsAllowLoopbackEndpoint: false,
  ttsModel: 'gpt-4o-mini-tts',
  ttsVoice: 'alloy',
  ttsFormat: 'mp3',
  ttsSpeed: 1.0,
  ttsFallbackToBrowser: true,
  ttsProviderAccountId: null,
  ttsApiKeyConfigured: false,
  ttsApiKeyHint: null,
  voiceAutoApproveAllowed: false,
});

let currentDuplexSettings: VoiceDuplexSettingsPublic = DEFAULT_VOICE_DUPLEX_SETTINGS;
let fetchedDuplexOnce = false;
let inFlightDuplexLoad: Promise<void> | null = null;
const duplexListeners = new Set<() => void>();

function notify(): void {
  for (const listener of [...duplexListeners]) listener();
}

export function getVoiceDuplexSettingsSnapshot(): VoiceDuplexSettingsPublic {
  return currentDuplexSettings;
}

export function setVoiceDuplexSettingsStore(next: VoiceDuplexSettingsPublic): void {
  currentDuplexSettings = { ...next, voiceAutoApproveAllowed: false };
  fetchedDuplexOnce = true;
  notify();
}

export function resetVoiceDuplexSettingsStoreForTest(): void {
  currentDuplexSettings = DEFAULT_VOICE_DUPLEX_SETTINGS;
  fetchedDuplexOnce = false;
  inFlightDuplexLoad = null;
  notify();
}

export async function loadVoiceDuplexSettingsOnce(): Promise<VoiceDuplexSettingsPublic> {
  if (fetchedDuplexOnce) return currentDuplexSettings;
  if (!inFlightDuplexLoad) {
    inFlightDuplexLoad = api
      .voiceDuplexSettings()
      .then((res) => {
        currentDuplexSettings = { ...res.settings, voiceAutoApproveAllowed: false };
        fetchedDuplexOnce = true;
        notify();
      })
      .catch(() => {
        /* Keep opt-in fail-closed default (enabled: false) before login or offline. */
      })
      .finally(() => {
        inFlightDuplexLoad = null;
      });
  }
  await inFlightDuplexLoad;
  return currentDuplexSettings;
}

function subscribe(listener: () => void): () => void {
  duplexListeners.add(listener);
  return () => {
    duplexListeners.delete(listener);
  };
}

export function useVoiceDuplexSettings(autoFetch = true): VoiceDuplexSettingsPublic {
  const snapshot = useSyncExternalStore(
    subscribe,
    getVoiceDuplexSettingsSnapshot,
    getVoiceDuplexSettingsSnapshot,
  );

  useEffect(() => {
    if (!autoFetch || typeof window === 'undefined') return;
    void loadVoiceDuplexSettingsOnce();
  }, [autoFetch]);

  return snapshot;
}
