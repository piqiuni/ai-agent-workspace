import { useEffect, useState } from 'react';
import { File, Folder, Link2, RefreshCw, ShieldCheck } from 'lucide-react';
import { api, ApiError, type WorkspaceReadOnlyPreview } from '../../lib/api';
import { Spinner } from '../ui';
import { useT } from '../../i18n/store';

export function WorkspaceDirectoryPreview({
  workspaceId,
  hostId,
  cwd,
  compact = false,
  autoLoad = true,
  verificationState,
  warningIgnored = false,
  onToggleWarning,
  onVerified,
}: {
  workspaceId: string;
  hostId: string;
  cwd: string;
  compact?: boolean;
  autoLoad?: boolean;
  verificationState?: string | null;
  warningIgnored?: boolean;
  onToggleWarning?: (ignored: boolean) => void;
  onVerified?: (workspaceId: string) => void;
}) {
  const { t } = useT();
  const [preview, setPreview] = useState<WorkspaceReadOnlyPreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [verifyNotice, setVerifyNotice] = useState('');
  const [verifyError, setVerifyError] = useState('');
  const [localVerified, setLocalVerified] = useState(false);

  const load = async () => {
    if (!workspaceId) return;
    setLoading(true);
    setError('');
    try {
      const result = await api.previewWorkspace(workspaceId);
      setPreview(result.preview);
    } catch (cause) {
      setError(
        cause instanceof ApiError && cause.message
          ? cause.message
          : t('common.workspacePreview.error'),
      );
    } finally {
      setLoading(false);
    }
  };

  const verifyPath = async () => {
    if (!workspaceId || verifying) return;
    setVerifying(true);
    setVerifyError('');
    setVerifyNotice('');
    try {
      await api.verifyWorkspace(workspaceId);
      setLocalVerified(true);
      setVerifyNotice(t('common.workspacePreview.verifySucceeded'));
      onVerified?.(workspaceId);
    } catch (cause) {
      const reason =
        cause instanceof ApiError && cause.message
          ? cause.message
          : cause instanceof Error && cause.message
            ? cause.message
            : t('common.workspacePreview.error');
      setVerifyError(t('common.workspacePreview.verifyFailed', { reason }));
    } finally {
      setVerifying(false);
    }
  };

  useEffect(() => {
    setLocalVerified(false);
    setVerifyNotice('');
    setVerifyError('');
    if (autoLoad) void load();
  }, [workspaceId, autoLoad]);

  const limit = compact ? 6 : 24;
  const entries = preview?.entries.slice(0, limit) ?? [];
  const unverified =
    !localVerified &&
    (verificationState ?? preview?.verification.state) !== 'verified';

  return (
    <section
      className="workspace-directory-preview"
      data-workspace-preview={workspaceId}
      data-workspace-preview-host={hostId}
      data-workspace-preview-cwd={cwd}
      aria-label={t('common.workspacePreview.title')}
    >
      <div className="workspace-directory-preview__head">
        <span className="workspace-directory-preview__title">
          {t('common.workspacePreview.title')}
        </span>
        {unverified && !warningIgnored ? (
          <span className="chip chip--warn">
            {t('common.workspacePreview.unverified')}
          </span>
        ) : null}
        <button
          type="button"
          className="button button--small button--ghost"
          disabled={loading}
          onClick={() => void load()}
          title={t('common.workspacePreview.retry')}
        >
          {loading ? (
            <Spinner size={12} />
          ) : (
            <RefreshCw size={12} aria-hidden="true" />
          )}
          {t('common.action.refresh')}
        </button>
      </div>
      <div className="workspace-directory-preview__note">
        {t('common.workspacePreview.readOnly')}
      </div>
      {unverified ? (
        <div className="workspace-directory-preview__warning">
          <span>
            {warningIgnored
              ? t('common.workspacePreview.warningHidden')
              : preview?.verification.errorCode
                ? `${preview.verification.errorCode}: ${preview.verification.error ?? ''}`
                : t('common.workspacePreview.unverifiedHint')}
          </span>
          <button
            type="button"
            className="button button--small button--accent"
            data-workspace-verify={workspaceId}
            disabled={verifying}
            onClick={() => void verifyPath()}
          >
            {verifying ? (
              <Spinner size={12} />
            ) : (
              <ShieldCheck size={12} aria-hidden="true" />
            )}
            {verifying
              ? t('common.workspacePreview.verifying')
              : t('common.workspacePreview.verifyAction')}
          </button>
          {onToggleWarning ? (
            <button
              type="button"
              className="button button--small button--ghost"
              aria-pressed={warningIgnored}
              onClick={() => onToggleWarning(!warningIgnored)}
            >
              {warningIgnored
                ? t('common.workspacePreview.restoreWarning')
                : t('common.workspacePreview.ignoreWarning')}
            </button>
          ) : null}
        </div>
      ) : null}
      {verifyNotice ? (
        <div className="workspace-directory-preview__summary" role="status">
          {verifyNotice}
        </div>
      ) : null}
      {verifyError ? (
        <div className="workspace-directory-preview__error" role="alert">
          <span>{verifyError}</span>
        </div>
      ) : null}
      {loading && !preview ? (
        <div className="workspace-directory-preview__loading">
          <Spinner size={12} />
          {t('common.workspacePreview.loading')}
        </div>
      ) : error ? (
        <div className="workspace-directory-preview__error" role="status">
          <span>{error}</span>
          <button
            type="button"
            className="button button--small"
            disabled={loading}
            onClick={() => void load()}
          >
            {t('common.workspacePreview.retry')}
          </button>
        </div>
      ) : preview ? (
        <>
          <div className="workspace-directory-preview__summary">
            {t('common.workspacePreview.summary', {
              entries: preview.summary.entryCount,
              directories: preview.summary.directoryCount,
              files: preview.summary.fileCount,
            })}
            {preview.summary.truncated
              ? ` · ${t('common.workspacePreview.truncated', {
                  count: preview.summary.entryCount,
                })}`
              : null}
          </div>
          {entries.length === 0 ? (
            <div className="workspace-directory-preview__empty">
              {t('common.workspacePreview.empty')}
            </div>
          ) : (
            <ul className="workspace-directory-preview__entries">
              {entries.map((entry) => (
                <li key={`${entry.kind}:${entry.name}`}>
                  {entry.kind === 'dir' ? (
                    <Folder size={12} aria-hidden="true" />
                  ) : entry.kind === 'symlink' ? (
                    <Link2 size={12} aria-hidden="true" />
                  ) : (
                    <File size={12} aria-hidden="true" />
                  )}
                  <span className="workspace-directory-preview__name">
                    {entry.name}
                  </span>
                  <span className="workspace-directory-preview__kind">
                    {entry.kind}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {preview.entries.length > entries.length ? (
            <div className="workspace-directory-preview__more">
              {t('common.workspacePreview.truncated', {
                count: entries.length,
              })}
            </div>
          ) : null}
        </>
      ) : (
        <button
          type="button"
          className="button button--small button--ghost"
          disabled={loading}
          onClick={() => void load()}
        >
          {t('common.workspacePreview.load')}
        </button>
      )}
    </section>
  );
}
