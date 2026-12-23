import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
} from 'react';
import {
  type CachedReadModel,
  DO_NOT_PERSIST_POLICY,
  OfflineFoundationError,
  type OfflineDraft,
  type OfflineScope,
  type GetReadModelInput,
  type PutReadModelInput,
} from '../cache';
import {
  createOfflineDataController,
  type OfflineDataController,
  type OfflineDataView,
} from './offlineDataController';
import type { GetDraftInput, SaveDraftInput } from './draftStore';

const DO_NOT_PERSIST_SCOPE: OfflineScope = Object.freeze({
  gatewayId: 'do-not-persist',
  userId: 'do-not-persist',
});

const EMPTY_VIEW: OfflineDataView = Object.freeze({
  state: 'stale-cache',
  readOnly: true,
  writeAuthority: 'none',
  cache: Object.freeze([]),
  drafts: Object.freeze([]),
  manualRecovery: Object.freeze([]),
});

export interface OfflineDataContextValue {
  readonly view: OfflineDataView;
  readonly draftCount: number;
  readonly manualRecoveryCount: number;
  readonly busy: boolean;
  readonly errorCode: string | null;
  saveDraft(input: Omit<SaveDraftInput, 'scope'>): Promise<OfflineDraft>;
  getDraft(input: Omit<GetDraftInput, 'scope'>): Promise<OfflineDraft | null>;
  putReadModel(
    input: Omit<PutReadModelInput, 'scope'>,
  ): Promise<CachedReadModel>;
  getReadModel(
    input: Omit<GetReadModelInput, 'scope'>,
  ): Promise<CachedReadModel | null>;
  putReadModelForScope(
    targetScope: OfflineScope,
    input: Omit<PutReadModelInput, 'scope'>,
  ): Promise<CachedReadModel>;
  getReadModelForScope(
    targetScope: OfflineScope,
    input: Omit<GetReadModelInput, 'scope'>,
  ): Promise<CachedReadModel | null>;
  clearOfflineData(): Promise<void>;
  refresh(): Promise<void>;
}

const OfflineDataContext = createContext<OfflineDataContextValue | null>(null);

export function OfflineDataProvider({
  children,
  scope = DO_NOT_PERSIST_SCOPE,
  controller,
}: PropsWithChildren<{
  readonly scope?: OfflineScope;
  readonly controller?: OfflineDataController;
}>) {
  const controllerRef = useRef<OfflineDataController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current =
      controller ??
      // Production JS-shell startup intentionally uses process-memory only.
      // Cross-process persistence requires a separately wired native adapter.
      createOfflineDataController({
        policy: DO_NOT_PERSIST_POLICY,
        clock: { now: () => Date.now() },
        cacheLimits: {
          maxEntries: 500,
          maxBytes: 2_000_000,
          maxAgeMs: 7 * 24 * 60 * 60 * 1000,
        },
      });
  }
  const activeController = controllerRef.current;
  const gatewayId = scope.gatewayId;
  const userId = scope.userId;
  const [view, setView] = useState<OfflineDataView>(EMPTY_VIEW);
  const [busy, setBusy] = useState(false);
  const [errorCode, setErrorCode] = useState<string | null>(null);

  const loadView = useCallback(async (): Promise<OfflineDataView> => {
    return activeController.browse({ gatewayId, userId });
  }, [activeController, gatewayId, userId]);

  const refresh = useCallback(async (): Promise<void> => {
    try {
      setView(await loadView());
      setErrorCode(null);
    } catch (error) {
      setErrorCode(
        error instanceof OfflineFoundationError ? error.code : 'offline_storage_failed',
      );
    }
  }, [loadView]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const saveDraft = useCallback(
    async (input: Omit<SaveDraftInput, 'scope'>): Promise<OfflineDraft> => {
      setBusy(true);
      try {
        const draft = await activeController.saveDraft({
          ...input,
          scope: { gatewayId, userId },
        });
        setView(await loadView());
        setErrorCode(null);
        return draft;
      } catch (error) {
        setErrorCode(
          error instanceof OfflineFoundationError ? error.code : 'offline_storage_failed',
        );
        throw error;
      } finally {
        setBusy(false);
      }
    },
    [activeController, gatewayId, loadView, userId],
  );

  const clearOfflineData = useCallback(async (): Promise<void> => {
    setBusy(true);
    try {
      await activeController.clearScope({ gatewayId, userId });
      setView(await loadView());
      setErrorCode(null);
    } catch (error) {
      setErrorCode(
        error instanceof OfflineFoundationError ? error.code : 'offline_storage_failed',
      );
      throw error;
    } finally {
      setBusy(false);
    }
  }, [activeController, gatewayId, loadView, userId]);

  const getDraft = useCallback(
    (input: Omit<GetDraftInput, 'scope'>): Promise<OfflineDraft | null> =>
      activeController.getDraft({ ...input, scope: { gatewayId, userId } }),
    [activeController, gatewayId, userId],
  );

  const putReadModel = useCallback(
    (input: Omit<PutReadModelInput, 'scope'>): Promise<CachedReadModel> =>
      activeController.putReadModel({ gatewayId, userId }, input),
    [activeController, gatewayId, userId],
  );

  const getReadModel = useCallback(
    (input: Omit<GetReadModelInput, 'scope'>): Promise<CachedReadModel | null> =>
      activeController.getReadModel({ gatewayId, userId }, input),
    [activeController, gatewayId, userId],
  );

  const putReadModelForScope = useCallback(
    (
      targetScope: OfflineScope,
      input: Omit<PutReadModelInput, 'scope'>,
    ): Promise<CachedReadModel> =>
      activeController.putReadModel(targetScope, input),
    [activeController],
  );

  const getReadModelForScope = useCallback(
    (
      targetScope: OfflineScope,
      input: Omit<GetReadModelInput, 'scope'>,
    ): Promise<CachedReadModel | null> =>
      activeController.getReadModel(targetScope, input),
    [activeController],
  );

  const value = useMemo<OfflineDataContextValue>(
    () => ({
      view,
      draftCount: view.drafts.length,
      manualRecoveryCount: view.manualRecovery.length,
      busy,
      errorCode,
      saveDraft,
      getDraft,
      putReadModel,
      getReadModel,
      putReadModelForScope,
      getReadModelForScope,
      clearOfflineData,
      refresh,
    }),
    [
      busy,
      clearOfflineData,
      errorCode,
      getDraft,
      getReadModel,
      getReadModelForScope,
      putReadModel,
      putReadModelForScope,
      refresh,
      saveDraft,
      view,
    ],
  );

  return <OfflineDataContext.Provider value={value}>{children}</OfflineDataContext.Provider>;
}

export function useOfflineData(): OfflineDataContextValue {
  const value = useContext(OfflineDataContext);
  if (!value) {
    throw new Error('useOfflineData must be used inside OfflineDataProvider');
  }
  return value;
}
