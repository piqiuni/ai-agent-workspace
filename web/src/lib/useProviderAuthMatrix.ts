import { useCallback, useEffect, useState } from 'react';
import {
  api,
  type HostProviderAuthMatrix,
  type HostProviderAuthProvider,
  type HostProviderCapability,
  type ProviderId,
} from './api';
import type { MessageKey } from '../i18n/types';

export type CliModelPickerStatusKind =
  | 'ok'
  | 'unauthenticated'
  | 'missing'
  | 'unavailable'
  | 'unknown';

export interface CliModelPickerStatus {
  kind: CliModelPickerStatusKind;
  tone: 'ok' | 'warn' | 'error' | 'muted';
  badgeKey: MessageKey | null;
  detailKey: MessageKey | null;
  loginCommand: string | null;
  blocksUsage: boolean;
}

const CLI_LOGIN_COMMANDS: Record<ProviderId, string> = {
  codex: 'codex login',
  'claude-code': 'claude login',
  agy: 'agy login',
};

const OK_STATUS: CliModelPickerStatus = {
  kind: 'ok',
  tone: 'ok',
  badgeKey: null,
  detailKey: null,
  loginCommand: null,
  blocksUsage: false,
};

const UNKNOWN_STATUS: CliModelPickerStatus = {
  kind: 'unknown',
  tone: 'muted',
  badgeKey: null,
  detailKey: null,
  loginCommand: null,
  blocksUsage: false,
};

export function resolveCliModelPickerStatus(
  provider: ProviderId,
  row: HostProviderAuthProvider | null | undefined,
  cap?: HostProviderCapability | null,
): CliModelPickerStatus {
  if (row?.availability === 'missing' || cap?.availability === 'missing') {
    return {
      kind: 'missing',
      tone: 'error',
      badgeKey: 'composer.cliStatus.missing',
      detailKey: 'composer.cliStatus.missingDetail',
      loginCommand: null,
      blocksUsage: true,
    };
  }
  if (row?.availability === 'available' && row.loginStatus === 'unauthenticated') {
    return {
      kind: 'unauthenticated',
      tone: 'warn',
      badgeKey: 'composer.cliStatus.unauthenticated',
      detailKey: 'composer.cliStatus.unauthenticatedDetail',
      loginCommand: CLI_LOGIN_COMMANDS[provider],
      blocksUsage: true,
    };
  }
  if (
    row?.availability === 'unsupported' ||
    (row?.availability === 'unknown' && row.errorKind !== null) ||
    cap?.availability === 'unsupported'
  ) {
    return {
      kind: 'unavailable',
      tone: 'error',
      badgeKey: 'composer.cliStatus.unavailable',
      detailKey: 'composer.cliStatus.unavailableDetail',
      loginCommand: null,
      blocksUsage: true,
    };
  }
  if (row?.availability === 'available' && row.loginStatus === 'authenticated') {
    return OK_STATUS;
  }
  return UNKNOWN_STATUS;
}

export function buildHostProviderAuthMap(
  matrix: HostProviderAuthMatrix | null,
  hostId: string | null | undefined,
): Partial<Record<ProviderId, HostProviderAuthProvider>> | undefined {
  if (!matrix || !hostId) return undefined;
  const group = matrix.groups.find((entry) => entry.hostId === hostId);
  if (!group) return undefined;
  const map: Partial<Record<ProviderId, HostProviderAuthProvider>> = {};
  for (const row of group.providers) {
    map[row.provider] = row;
  }
  return map;
}

const SOFT_TTL_MS = 30_000;
let cachedMatrix: HostProviderAuthMatrix | null = null;
let cachedAt = 0;
let inflightFetch: Promise<HostProviderAuthMatrix | null> | null = null;
const listeners = new Set<(matrix: HostProviderAuthMatrix | null) => void>();

function notifyListeners(next: HostProviderAuthMatrix | null) {
  for (const listener of listeners) {
    listener(next);
  }
}

async function fetchPassiveMatrix(force = false): Promise<HostProviderAuthMatrix | null> {
  const now = Date.now();
  if (!force && cachedMatrix && now - cachedAt < SOFT_TTL_MS) {
    return cachedMatrix;
  }
  if (inflightFetch) return inflightFetch;
  inflightFetch = api
    .hostProviderAuth()
    .then((matrix) => {
      cachedMatrix = matrix;
      cachedAt = Date.now();
      notifyListeners(matrix);
      return matrix;
    })
    .catch(() => cachedMatrix)
    .finally(() => {
      inflightFetch = null;
    });
  return inflightFetch;
}

/**
 * Passive, module-cached subscription to `GET /api/hosts/provider-auth` with
 * explicit targeted re-check support for model pickers.
 */
export function useProviderAuthMatrix(enabled = true) {
  const [matrix, setMatrix] = useState<HostProviderAuthMatrix | null>(() => cachedMatrix);
  const [refreshingKey, setRefreshingKey] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled) return;
    listeners.add(setMatrix);
    void fetchPassiveMatrix(false);
    return () => {
      listeners.delete(setMatrix);
    };
  }, [enabled]);

  const refreshProvider = useCallback(async (hostId: string, provider: ProviderId) => {
    const key = `${hostId}:${provider}`;
    setRefreshingKey(key);
    try {
      await api.refreshHostProviderAuth([{ hostId, provider }]);
      await fetchPassiveMatrix(true);
    } catch {
      /* keep previous cached status on transient network failure */
    } finally {
      setRefreshingKey((cur) => (cur === key ? null : cur));
    }
  }, []);

  return { matrix, refreshingKey, refreshProvider };
}
