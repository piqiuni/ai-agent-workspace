import { useCallback, useEffect, useRef, useState } from 'react';
import type { OfflineScope } from '../cache';
import { useOfflineData } from '../drafts/OfflineDataProvider';
import {
  gatewayIdentityKey,
  type GatewayIdentity,
} from '../work/gatewayIdentity';
import { RunsController } from './runsController';
import {
  parseRunsCacheValue,
  RUNS_CACHE_NAMESPACE,
  runsCacheKey,
  runsCacheTombstone,
  runsStateFromCachedSnapshot,
  serializeRunsCache,
} from './runsCache';
import {
  INITIAL_RUNS_STATE,
  type RunsGatewayClient,
  type RunsGatewaySnapshot,
  type RunsState,
} from './types';

function initialState(identity: GatewayIdentity | null): RunsState {
  return Object.freeze({
    ...INITIAL_RUNS_STATE,
    identity,
    scopeKey: gatewayIdentityKey(identity),
  });
}

export type RunsCacheMode = 'none' | 'read-only' | 'read-write' | 'clear';

export function useRunsController(
  client: RunsGatewayClient | null,
  identity: GatewayIdentity | null,
  cacheMode: RunsCacheMode = 'none',
  cacheScope: OfflineScope | null = null,
  deviceId: string | null = null,
): {
  readonly state: RunsState;
  reconnect: () => Promise<void>;
  refresh: () => Promise<void>;
  disconnect: () => void;
  revoke: () => void;
} {
  const scopeKey = gatewayIdentityKey(identity);
  const cacheKey = cacheScope ? runsCacheKey(cacheScope, deviceId) : null;
  const { getReadModelForScope, putReadModelForScope } = useOfflineData();
  const lastTrustedCacheRef = useRef<{
    scope: OfflineScope;
    key: string;
  } | null>(null);
  const [state, setState] = useState<RunsState>(() => initialState(identity));
  const controllerRef = useRef<{
    scopeKey: string | null;
    client: RunsGatewayClient;
    controller: RunsController;
    unsubscribe: () => void;
  } | null>(null);

  useEffect(() => {
    if (!cacheScope || !cacheKey) return;
    const previous = lastTrustedCacheRef.current;
    if (
      previous &&
      (previous.scope.gatewayId !== cacheScope.gatewayId ||
        previous.scope.userId !== cacheScope.userId ||
        previous.key !== cacheKey)
    ) {
      void putReadModelForScope(previous.scope, {
        namespace: RUNS_CACHE_NAMESPACE,
        key: previous.key,
        value: runsCacheTombstone(),
      }).catch(() => undefined);
    }
    lastTrustedCacheRef.current = { scope: cacheScope, key: cacheKey };
  }, [
    cacheKey,
    cacheScope?.gatewayId,
    cacheScope?.userId,
    putReadModelForScope,
  ]);

  useEffect(() => {
    let cancelled = false;
    const current = controllerRef.current;
    if (client && current?.client === client && current.scopeKey === scopeKey) {
      return;
    }
    if (cacheMode === 'clear') {
      const clearTarget =
        lastTrustedCacheRef.current ??
        (cacheScope && cacheKey ? { scope: cacheScope, key: cacheKey } : null);
      if (clearTarget) {
        void putReadModelForScope(clearTarget.scope, {
          namespace: RUNS_CACHE_NAMESPACE,
          key: clearTarget.key,
          value: runsCacheTombstone(),
        }).catch(() => undefined);
      }
      if (current) {
        current.unsubscribe();
        void current.controller.dispose();
        controllerRef.current = null;
      }
      setState(initialState(identity));
      return () => {
        cancelled = true;
      };
    }
    if (!client) {
      if (current && current.scopeKey === scopeKey) {
        current.controller.disconnect();
        return undefined;
      }
      if (current) {
        current.unsubscribe();
        void current.controller.dispose();
        controllerRef.current = null;
      }
      setState(initialState(identity));
      if (cacheMode === 'read-only' && cacheScope && cacheKey) {
        void getReadModelForScope(cacheScope, {
          namespace: RUNS_CACHE_NAMESPACE,
          key: cacheKey,
        })
          .then((entry) => {
            if (cancelled) return;
            const snapshot = entry ? parseRunsCacheValue(entry.value) : null;
            setState(
              snapshot
                ? runsStateFromCachedSnapshot(snapshot, identity, entry!.updatedAt)
                : initialState(identity),
            );
          })
          .catch(() => {
            if (!cancelled) setState(initialState(identity));
          });
      }
      return () => {
        cancelled = true;
      };
    }
    if (current) {
      current.unsubscribe();
      void current.controller.dispose();
    }
    setState(initialState(identity));
    const startController = (seed?: {
      snapshot: RunsGatewaySnapshot;
      cachedAt: number;
    }) => {
      if (cancelled) return;
      const cachedSnapshot = seed?.snapshot ?? null;
      const controller = new RunsController(client, identity, {
        ...(cachedSnapshot && seed
          ? { seed: { snapshot: cachedSnapshot, cachedAt: seed.cachedAt } }
          : {}),
        ...(cacheMode === 'read-write'
          ? {
              onSnapshot: (snapshot: RunsGatewaySnapshot) => {
                if (!cacheScope || !cacheKey) return;
                void putReadModelForScope(cacheScope, {
                  namespace: RUNS_CACHE_NAMESPACE,
                  key: cacheKey,
                  value: serializeRunsCache(snapshot),
                }).catch(() => undefined);
              },
              onAuthorizationCleared: () => {
                if (!cacheScope || !cacheKey) return;
                void putReadModelForScope(cacheScope, {
                  namespace: RUNS_CACHE_NAMESPACE,
                  key: cacheKey,
                  value: runsCacheTombstone(),
                }).catch(() => undefined);
              },
            }
          : {}),
      });
      const unsubscribe = controller.subscribe(setState);
      controllerRef.current = { scopeKey, client, controller, unsubscribe };
      setState(controller.getState());
      void controller.start();
    };
    if (cacheMode === 'read-write' && cacheScope && cacheKey) {
      void getReadModelForScope(cacheScope, {
        namespace: RUNS_CACHE_NAMESPACE,
        key: cacheKey,
      })
        .then((entry) => {
          if (cancelled) return;
          const snapshot = entry ? parseRunsCacheValue(entry.value) : null;
          startController(
            snapshot && entry
              ? { snapshot, cachedAt: entry.updatedAt }
              : undefined,
          );
        })
        .catch(() => {
          startController();
        });
    } else {
      startController();
    }
    return () => {
      cancelled = true;
    };
  }, [
    cacheKey,
    cacheMode,
    cacheScope?.gatewayId,
    cacheScope?.userId,
    client,
    getReadModelForScope,
    putReadModelForScope,
    scopeKey,
  ]);

  useEffect(
    () => () => {
      const current = controllerRef.current;
      controllerRef.current = null;
      if (current) {
        current.unsubscribe();
        void current.controller.dispose();
      }
    },
    [],
  );

  const effectiveState = state.scopeKey === scopeKey ? state : initialState(identity);
  const reconnect = useCallback(
    () => {
      const current =
        controllerRef.current?.scopeKey === scopeKey
          ? controllerRef.current.controller
          : null;
      return current?.reconnect() ?? Promise.resolve();
    },
    [scopeKey],
  );
  const refresh = useCallback(
    () => {
      const current =
        controllerRef.current?.scopeKey === scopeKey
          ? controllerRef.current.controller
          : null;
      return current?.refresh() ?? Promise.resolve();
    },
    [scopeKey],
  );
  const disconnect = useCallback(() => {
    if (controllerRef.current?.scopeKey === scopeKey) {
      controllerRef.current.controller.disconnect();
    }
  }, [scopeKey]);
  const revoke = useCallback(() => {
    if (controllerRef.current?.scopeKey === scopeKey) {
      controllerRef.current.controller.revoke();
    }
    const clearTarget =
      lastTrustedCacheRef.current ??
      (cacheScope && cacheKey ? { scope: cacheScope, key: cacheKey } : null);
    if (clearTarget) {
      void putReadModelForScope(clearTarget.scope, {
        namespace: RUNS_CACHE_NAMESPACE,
        key: clearTarget.key,
        value: runsCacheTombstone(),
      }).catch(() => undefined);
    }
  }, [
    cacheKey,
    cacheScope?.gatewayId,
    cacheScope?.userId,
    putReadModelForScope,
    scopeKey,
  ]);

  return {
    state: effectiveState,
    reconnect,
    refresh,
    disconnect,
    revoke,
  };
}
