import { useEffect, useState } from 'react';
import {
  api,
  type ClaudeModeSettingsResponse,
  type ClaudeResumeMode,
} from './api';
import { desktopBridge, type KeyValueStore } from './desktop';

export const CLAUDE_RESUME_MODE_STORAGE_KEY = 'sovrel.claudeResumeMode';
export const DEFAULT_CLAUDE_RESUME_MODE: ClaudeResumeMode = 'turn-resume';

type ClaudeModeListener = (mode: ClaudeResumeMode) => void;
const listeners = new Set<ClaudeModeListener>();

export function parseClaudeResumeMode(
  value: unknown,
): ClaudeResumeMode | null {
  if (value === 'turn-resume' || value === 'pty-only') return value;
  return null;
}

export function extractClaudeResumeMode(
  response: ClaudeModeSettingsResponse | null | undefined,
): ClaudeResumeMode | null {
  if (!response) return null;
  return (
    parseClaudeResumeMode(response.mode) ??
    parseClaudeResumeMode(response.claudeResumeMode) ??
    parseClaudeResumeMode(response.claude_resume_mode)
  );
}

export function loadClaudeResumeMode(
  storage: KeyValueStore = desktopBridge.storage,
): ClaudeResumeMode {
  try {
    const raw = storage.getItem(CLAUDE_RESUME_MODE_STORAGE_KEY);
    return parseClaudeResumeMode(raw) ?? DEFAULT_CLAUDE_RESUME_MODE;
  } catch {
    return DEFAULT_CLAUDE_RESUME_MODE;
  }
}

export function saveClaudeResumeMode(
  mode: ClaudeResumeMode,
  storage: KeyValueStore = desktopBridge.storage,
): ClaudeResumeMode {
  const normalized = parseClaudeResumeMode(mode) ?? DEFAULT_CLAUDE_RESUME_MODE;
  try {
    storage.setItem(CLAUDE_RESUME_MODE_STORAGE_KEY, normalized);
  } catch {
    /* ignore storage quota/privacy failures */
  }
  for (const listener of listeners) {
    listener(normalized);
  }
  return normalized;
}

export function subscribeClaudeResumeMode(
  listener: ClaudeModeListener,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export async function syncClaudeResumeModeFromServer(
  storage: KeyValueStore = desktopBridge.storage,
): Promise<ClaudeResumeMode> {
  const local = loadClaudeResumeMode(storage);
  try {
    const response = await api.claudeModeSettings();
    const remote = extractClaudeResumeMode(response);
    if (remote) {
      return saveClaudeResumeMode(remote, storage);
    }
    return local;
  } catch {
    // Gracefully fall back to localStorage when backend has not rolled out
    // /api/settings/claude-mode yet.
    return local;
  }
}

export async function updateClaudeResumeMode(
  mode: ClaudeResumeMode,
  storage: KeyValueStore = desktopBridge.storage,
): Promise<{ mode: ClaudeResumeMode; synced: boolean }> {
  const saved = saveClaudeResumeMode(mode, storage);
  try {
    const response = await api.updateClaudeModeSettings(saved);
    const remote = extractClaudeResumeMode(response) ?? saved;
    if (remote !== saved) saveClaudeResumeMode(remote, storage);
    return { mode: remote, synced: true };
  } catch {
    return { mode: saved, synced: false };
  }
}

export function useClaudeResumeMode(
  override?: ClaudeResumeMode,
): [ClaudeResumeMode, (mode: ClaudeResumeMode) => Promise<{ mode: ClaudeResumeMode; synced: boolean }>] {
  const [mode, setMode] = useState<ClaudeResumeMode>(
    () => override ?? loadClaudeResumeMode(),
  );

  useEffect(() => {
    if (override) {
      setMode(override);
      return;
    }
    const unsub = subscribeClaudeResumeMode(setMode);
    void syncClaudeResumeModeFromServer().then(setMode);
    return unsub;
  }, [override]);

  const setAndSync = (next: ClaudeResumeMode) => updateClaudeResumeMode(next);
  return [override ?? mode, setAndSync];
}
