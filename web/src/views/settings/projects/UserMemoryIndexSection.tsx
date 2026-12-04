import { FileDiff, History, RotateCcw, Save } from 'lucide-react';
import { FieldError, Spinner } from '../../../components/ui';
import { formatBytes, formatRelative } from '../../../lib/format';
import { useT } from '../../../i18n/store';
import '../../../i18n/settingsCatalogs';
import type { UserMemoryIndexController } from './useUserMemoryIndex';

export function UserMemoryIndexSection({ memory }: { memory: UserMemoryIndexController }) {
  const { t } = useT();
  const {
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
  } = memory;

  return (
    <>
      <div className="project-settings-subhead">{t('settings.projects.userMemoryIndex')}</div>
      <div className="user-memory-index-toolbar">
        <code>CODEX_HUB_DATA/memory/users/&lt;user&gt;/MEMORY.md</code>
        <span className="chip">{t('settings.projects.userMemoryIndexPerUser')}</span>
        <button
          type="button"
          className="button button--small"
          disabled={userMemoryBusy}
          onClick={() => void previewUserMemoryIndex()}
        >
          {userMemoryBusy ? (
            <Spinner size={12} />
          ) : (
            <FileDiff size={12} aria-hidden="true" />
          )}
          {t('settings.projects.userMemoryIndexPreview')}
        </button>
      </div>
      {userMemoryError ? <FieldError>{userMemoryError}</FieldError> : null}
      {userMemoryIntent ? (
        <>
          <div className="memory-index-summary">
            <span>
              {userMemoryIntent.stats.entries} entries ·{' '}
              {userMemoryIntent.stats.lines} lines ·{' '}
              {formatBytes(userMemoryIntent.stats.bytes)}
            </span>
            {userMemoryIntent.stats.truncated ? (
              <span className="chip chip--warn">{t('settings.projects.truncated')}</span>
            ) : userMemoryIntent.baseline.state === 'missing' ? (
              <span className="chip">{t('settings.projects.userMemoryIndexMissing')}</span>
            ) : (
              <span className="chip chip--ok">{t('settings.projects.userMemoryIndexApplied')}</span>
            )}
          </div>
          <pre
            className="user-memory-index-preview"
            aria-label={t('settings.projects.userMemoryIndex')}
          >
            {userMemoryIntent.markdown}
          </pre>
          <div className="workspace-memory-confirm">
            <label className="user-memory-index-confirm">
              <input
                type="checkbox"
                checked={userMemoryConfirmed}
                onChange={(event) => setUserMemoryConfirmed(event.target.checked)}
              />
              {t('settings.projects.userMemoryIndexConfirm')}
            </label>
            <button
              type="button"
              className="button button--small"
              disabled={
                !userMemoryConfirmed ||
                userMemoryBusy ||
                userMemoryIntent.baseline.state === 'symlink' ||
                userMemoryIntent.baseline.state === 'not_file' ||
                userMemoryIntent.baseline.state === 'too_large' ||
                userMemoryIntent.baseline.state === 'unreadable' ||
                userMemoryIntent.baseline.state === 'unsafe'
              }
              onClick={() => void applyUserMemoryIndex()}
            >
              {userMemoryBusy ? (
                <Spinner size={12} />
              ) : (
                <Save size={12} aria-hidden="true" />
              )}
              {t('settings.projects.userMemoryIndexApply')}
            </button>
            {userMemoryReceipt ? (
              <span className="chip chip--ok">{t('settings.projects.userMemoryIndexApplied')}</span>
            ) : null}
          </div>
        </>
      ) : userMemoryIndex ? (
        <div className="memory-index-summary">
          <span>
            {userMemoryIndex.current.present
              ? `${formatBytes(userMemoryIndex.current.bytes)} on disk`
              : t('settings.projects.userMemoryIndexMissing')}
          </span>
          {userMemoryIndex.current.present ? (
            <span className="chip chip--ok">{t('settings.projects.userMemoryIndexApplied')}</span>
          ) : null}
        </div>
      ) : null}

      {userMemoryHistoryError ? <FieldError>{userMemoryHistoryError}</FieldError> : null}
      {userMemoryHistory ? (
        <div className="user-memory-history">
          <div className="user-memory-history-head">
            <History size={12} aria-hidden="true" />
            <span>{t('settings.projects.userMemoryIndexHistory')}</span>
            <span className="chip">
              {userMemoryHistory.snapshots.length}/{userMemoryHistory.limit}
            </span>
          </div>
          {userMemoryHistory.snapshots.length === 0 ? (
            <div className="settings-loading">
              {t('settings.projects.userMemoryIndexHistoryEmpty')}
            </div>
          ) : (
            <div className="user-memory-history-list">
              {userMemoryHistory.snapshots.map((snapshot) => (
                <label
                  key={snapshot.id}
                  className={`user-memory-history-entry${
                    snapshot.id === userMemorySnapshotId
                      ? ' user-memory-history-entry--selected'
                      : ''
                  }`}
                >
                  <input
                    type="radio"
                    name="user-memory-snapshot"
                    value={snapshot.id}
                    checked={snapshot.id === userMemorySnapshotId}
                    onChange={() => setUserMemorySnapshot(snapshot.id)}
                  />
                  <span className="user-memory-history-meta">
                    <strong>
                      {formatRelative(snapshot.replacedAt) || snapshot.id}
                      {snapshot.current
                        ? ` · ${t('settings.projects.userMemoryIndexHistoryCurrent')}`
                        : ''}
                    </strong>
                    <span className="user-memory-history-id">
                      {formatBytes(snapshot.bytes)} · {snapshot.id}
                    </span>
                    <span className="user-memory-history-id">
                      sha256 {snapshot.hash.slice(0, 16)}…
                    </span>
                  </span>
                </label>
              ))}
            </div>
          )}
          {userMemorySnapshotId && userMemoryIntent ? (
            <div className="workspace-memory-confirm">
              <label className="user-memory-index-confirm">
                <input
                  type="checkbox"
                  checked={userMemoryRollbackConfirmed}
                  onChange={(event) => setUserMemoryRollbackConfirmed(event.target.checked)}
                />
                {t('settings.projects.userMemoryIndexRollbackConfirm')}
              </label>
              <button
                type="button"
                className="button button--small"
                disabled={
                  !userMemoryRollbackConfirmed ||
                  userMemoryBusy ||
                  userMemoryIntent.baseline.state === 'symlink' ||
                  userMemoryIntent.baseline.state === 'not_file' ||
                  userMemoryIntent.baseline.state === 'too_large' ||
                  userMemoryIntent.baseline.state === 'unreadable' ||
                  userMemoryIntent.baseline.state === 'unsafe'
                }
                onClick={() => void rollbackUserMemoryIndex()}
              >
                {userMemoryBusy ? (
                  <Spinner size={12} />
                ) : (
                  <RotateCcw size={12} aria-hidden="true" />
                )}
                {t('settings.projects.userMemoryIndexRollback')}
              </button>
              {userMemoryRollbackReceipt ? (
                <span className="chip chip--ok">
                  {t('settings.projects.userMemoryIndexRollbackRestored')}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
