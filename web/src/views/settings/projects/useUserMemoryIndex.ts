import { useEffect, useState } from 'react';
import {
  api,
  ApiError,
  type UserMemoryIndexApplyReceipt,
  type UserMemoryIndexDiffIntent,
  type UserMemoryIndexHistoryResponse,
  type UserMemoryIndexResponse,
  type UserMemoryIndexRollbackReceipt,
} from '../../../lib/api';
import { useT } from '../../../i18n/store';
import '../../../i18n/settingsCatalogs';

export interface UserMemoryIndexController {
  userMemoryIndex: UserMemoryIndexResponse | null;
  userMemoryIntent: UserMemoryIndexDiffIntent | null;
  userMemoryReceipt: UserMemoryIndexApplyReceipt | null;
  userMemoryConfirmed: boolean;
  userMemoryHistory: UserMemoryIndexHistoryResponse | null;
  userMemorySnapshotId: string;
  userMemoryRollbackConfirmed: boolean;
  userMemoryRollbackReceipt: UserMemoryIndexRollbackReceipt | null;
  userMemoryBusy: boolean;
  userMemoryError: string;
  userMemoryHistoryError: string;
  previewUserMemoryIndex: () => Promise<void>;
  applyUserMemoryIndex: () => Promise<void>;
  rollbackUserMemoryIndex: () => Promise<void>;
  setUserMemoryConfirmed: (confirmed: boolean) => void;
  setUserMemorySnapshot: (snapshotId: string) => void;
  setUserMemoryRollbackConfirmed: (confirmed: boolean) => void;
}

export function useUserMemoryIndex(): UserMemoryIndexController {
  const { t } = useT();
  const [userMemoryIndex, setUserMemoryIndex] = useState<UserMemoryIndexResponse | null>(null);
  const [userMemoryIntent, setUserMemoryIntent] = useState<UserMemoryIndexDiffIntent | null>(null);
  const [userMemoryReceipt, setUserMemoryReceipt] =
    useState<UserMemoryIndexApplyReceipt | null>(null);
  const [userMemoryConfirmed, setUserMemoryConfirmed] = useState(false);
  const [userMemoryHistory, setUserMemoryHistory] =
    useState<UserMemoryIndexHistoryResponse | null>(null);
  const [userMemorySnapshotId, setUserMemorySnapshotId] = useState('');
  const [userMemoryRollbackConfirmed, setUserMemoryRollbackConfirmed] = useState(false);
  const [userMemoryRollbackReceipt, setUserMemoryRollbackReceipt] =
    useState<UserMemoryIndexRollbackReceipt | null>(null);
  const [userMemoryBusy, setUserMemoryBusy] = useState(false);
  const [userMemoryError, setUserMemoryError] = useState('');
  const [userMemoryHistoryError, setUserMemoryHistoryError] = useState('');

  const loadUserMemoryHistory = async () => {
    setUserMemoryHistoryError('');
    try {
      const history = await api.userMemoryIndexHistory();
      setUserMemoryHistory(history);
      setUserMemorySnapshotId((current) =>
        history.snapshots.some((snapshot) => snapshot.id === current) ? current : '',
      );
    } catch (cause) {
      setUserMemoryHistoryError(
        messageOf(cause, t('settings.projects.error.userMemoryIndexHistory')),
      );
    }
  };

  useEffect(() => {
    void loadUserMemoryHistory();
  }, []);

  const previewUserMemoryIndex = async () => {
    setUserMemoryBusy(true);
    setUserMemoryError('');
    setUserMemoryConfirmed(false);
    setUserMemoryReceipt(null);
    setUserMemoryRollbackConfirmed(false);
    setUserMemoryRollbackReceipt(null);
    try {
      const [index, intent] = await Promise.all([
        api.userMemoryIndex(),
        api.userMemoryIndexDiffIntent(),
      ]);
      setUserMemoryIndex(index);
      setUserMemoryIntent(intent);
      await loadUserMemoryHistory();
    } catch (cause) {
      setUserMemoryIntent(null);
      setUserMemoryError(messageOf(cause, t('settings.projects.error.userMemoryIndexDiff')));
    } finally {
      setUserMemoryBusy(false);
    }
  };

  const applyUserMemoryIndex = async () => {
    const intent = userMemoryIntent;
    if (!intent || !userMemoryConfirmed) return;
    setUserMemoryBusy(true);
    setUserMemoryError('');
    try {
      const receipt = await api.userMemoryIndexApply({
        confirm: true,
        baselineHash: intent.baselineHash,
        indexHash: intent.hash,
      });
      setUserMemoryReceipt(receipt);
      setUserMemoryConfirmed(false);
      setUserMemoryIntent(await api.userMemoryIndexDiffIntent());
      setUserMemoryIndex(await api.userMemoryIndex());
      await loadUserMemoryHistory();
      setUserMemoryRollbackConfirmed(false);
    } catch (cause) {
      setUserMemoryError(messageOf(cause, t('settings.projects.error.userMemoryIndexApply')));
    } finally {
      setUserMemoryBusy(false);
    }
  };

  const rollbackUserMemoryIndex = async () => {
    const intent = userMemoryIntent;
    const snapshotId = userMemorySnapshotId;
    if (!intent || !snapshotId || !userMemoryRollbackConfirmed) return;
    setUserMemoryBusy(true);
    setUserMemoryError('');
    try {
      const receipt = await api.userMemoryIndexRollback({
        confirm: true,
        snapshotId,
        baselineHash: intent.baselineHash,
      });
      setUserMemoryRollbackReceipt(receipt);
      setUserMemoryRollbackConfirmed(false);
      setUserMemorySnapshotId('');
      setUserMemoryIntent(await api.userMemoryIndexDiffIntent());
      setUserMemoryIndex(await api.userMemoryIndex());
      await loadUserMemoryHistory();
    } catch (cause) {
      setUserMemoryError(messageOf(cause, t('settings.projects.error.userMemoryIndexRollback')));
    } finally {
      setUserMemoryBusy(false);
    }
  };

  const setUserMemorySnapshot = (snapshotId: string) => {
    setUserMemorySnapshotId(snapshotId);
    setUserMemoryRollbackConfirmed(false);
    setUserMemoryRollbackReceipt(null);
  };

  return {
    userMemoryIndex,
    userMemoryIntent,
    userMemoryReceipt,
    userMemoryConfirmed,
    userMemoryHistory,
    userMemorySnapshotId,
    userMemoryRollbackConfirmed,
    userMemoryRollbackReceipt,
    userMemoryBusy,
    userMemoryError,
    userMemoryHistoryError,
    previewUserMemoryIndex,
    applyUserMemoryIndex,
    rollbackUserMemoryIndex,
    setUserMemoryConfirmed,
    setUserMemorySnapshot,
    setUserMemoryRollbackConfirmed,
  };
}

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}
