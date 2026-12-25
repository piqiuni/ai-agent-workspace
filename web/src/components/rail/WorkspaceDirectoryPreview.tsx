import { useEffect, useRef, useState } from 'react';
import {
  File,
  Folder,
  Link2,
  RefreshCw,
  Settings,
  ShieldCheck,
} from 'lucide-react';
import {
  api,
  type WorkspaceReadOnlyPreview,
  type WorkspaceVerificationContext,
} from '../../lib/api';
import { Spinner } from '../ui';
import { useT } from '../../i18n/store';
import {
  describeWorkspaceVerificationSnapshot,
  isWorkspaceRetryState,
  localizedWorkspaceError,
} from '../../lib/workspaceVerification';
import {
  isWorkspaceVerifying,
  refreshWorkspaceState,
  subscribeVerifyingWorkspaces,
  verifyWorkspaceAndRefresh,
} from '../../lib/workspaceState';

export function WorkspaceDirectoryPreview({
  workspaceId,
  hostId,
  hostName,
  cwd,
  compact = false,
  autoLoad = true,
  verificationState,
  verificationContext,
  warningIgnored = false,
  onToggleWarning,
  onVerified,
  onOpenSettings,
  onVerifyingChange,
}: {
  workspaceId: string;
  hostId: string;
  hostName?: string;
  cwd: string;
  compact?: boolean;
  autoLoad?: boolean;
  verificationState?: string | null;
  verificationContext?: WorkspaceVerificationContext | null;
  warningIgnored?: boolean;
  onToggleWarning?: (ignored: boolean) => void;
  onVerified?: (workspaceId: string) => void;
  onOpenSettings?: () => void;
  onVerifyingChange?: (workspaceId: string, verifying: boolean) => void;
}) {
  const { t } = useT();
  const requestRef = useRef(0);
  const [preview, setPreview] = useState<WorkspaceReadOnlyPreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [verifying, setVerifying] = useState(() => isWorkspaceVerifying(workspaceId));
  const [globalVerifying, setGlobalVerifying] = useState(() =>
    isWorkspaceVerifying(workspaceId),
  );
  const [verifyNotice, setVerifyNotice] = useState('');
  const [verifyError, setVerifyError] = useState('');

  useEffect(() => {
    setGlobalVerifying(isWorkspaceVerifying(workspaceId));
    return subscribeVerifyingWorkspaces((ids) =>
      setGlobalVerifying(ids.has(workspaceId)),
    );
  }, [workspaceId]);

  const effectiveVerifying = verifying || globalVerifying;

  const load = async (refreshServerState: boolean) => {
    if (!workspaceId) return;
    const request = ++requestRef.current;
    setLoading(true);
    setError('');
    if (refreshServerState) {
      setVerifyError('');
      setVerifyNotice('');
    }
    const workspaceRefresh = refreshServerState
      ? refreshWorkspaceState(workspaceId).catch(() => null)
      : Promise.resolve(null);
    try {
      const result = await api.previewWorkspace(workspaceId);
      if (request === requestRef.current) setPreview(result.preview);
    } catch (cause) {
      if (request === requestRef.current) {
        setError(localizedWorkspaceError(cause, t, 'common.workspacePreview.error'));
      }
    } finally {
      await workspaceRefresh;
      if (request === requestRef.current) setLoading(false);
    }
  };

  const verifyPath = async () => {
    if (!workspaceId || effectiveVerifying) return;
    setVerifying(true);
    onVerifyingChange?.(workspaceId, true);
    setVerifyError('');
    setVerifyNotice('');
    try {
      await verifyWorkspaceAndRefresh(workspaceId);
      setVerifyNotice(t('common.workspacePreview.verifySucceeded'));
      onVerified?.(workspaceId);
      await load(false);
    } catch (cause) {
      const reason = localizedWorkspaceError(
        cause,
        t,
        'common.workspaceStatus.failedDetail',
      );
      setVerifyError(t('common.workspacePreview.verifyFailed', { reason }));
      await load(false);
    } finally {
      setVerifying(false);
      onVerifyingChange?.(workspaceId, false);
    }
  };

  useEffect(() => {
    requestRef.current += 1;
    setPreview(null);
    setVerifyNotice('');
    setVerifyError('');
    setError('');
    if (autoLoad) void load(true);
  }, [workspaceId, autoLoad]);

  const limit = compact ? 6 : 24;
  const entries = preview?.entries.slice(0, limit) ?? [];
  const effectiveContext = verificationContext ?? preview?.verification.context ?? null;
  const effectiveState =
    verificationState ??
    preview?.verification.state ??
    effectiveContext?.state ??
    'unverified';
  const baseView = describeWorkspaceVerificationSnapshot(
    effectiveState,
    effectiveContext,
    t,
    hostName ?? hostId,
  );
  const view = effectiveVerifying
    ? {
        ...baseView,
        state: 'verifying' as const,
        tone: 'idle' as const,
        label: t('common.workspacePreview.verifying'),
        detail: t('common.workspaceStatus.verifyingDetail', {
          host: hostName ?? hostId,
        }),
        canVerify: false,
        reasonCode: baseView.reasonCode,
      }
    : baseView;
  const verified = view.state === 'verified';
  const unverified = !verified;
  const isRetry = isWorkspaceRetryState(baseView.state);
  const showWarningBadge = unverified && !warningIgnored;

  return (
    <section
      className="workspace-directory-preview"
      data-workspace-preview={workspaceId}
      data-workspace-preview-host={hostId}
      data-workspace-preview-cwd={cwd}
      data-workspace-verification-state={view.state}
      data-workspace-authority={verified ? 'verified' : 'readonly'}
      data-workspace-warning-ignored={warningIgnored ? 'true' : 'false'}
      aria-label={t('common.workspacePreview.title')}
    >
      <div className="workspace-directory-preview__head">
        <span className="workspace-directory-preview__title">
          {t('common.workspacePreview.title')}
        </span>
        {hostName ? (
          <span
            className="chip"
            data-workspace-host-badge={hostId}
            title={hostName}
          >
            {hostName}
          </span>
        ) : null}
        {showWarningBadge ? (
          <span
            className={`chip ${
              view.tone === 'bad'
                ? 'chip--bad'
                : view.tone === 'warn'
                  ? 'chip--warn'
                  : ''
            }`}
          >
            {view.label}
          </span>
        ) : verified ? (
          <span className="chip chip--ok">{view.label}</span>
        ) : null}
        <button
          type="button"
          className="button button--small button--ghost"
          data-workspace-preview-refresh={workspaceId}
          disabled={loading}
          onClick={() => void load(true)}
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
        {verified
          ? t('common.workspaceStatus.verified')
          : t('common.workspacePreview.readOnly')}
      </div>
      {unverified ? (
        <div className="workspace-directory-preview__warning">
          <span>
            {warningIgnored
              ? t('common.workspacePreview.warningHidden')
              : view.detail ?? t('common.workspacePreview.unverifiedHint')}
          </span>
          <button
            type="button"
            className="button button--small button--accent"
            data-workspace-verify={workspaceId}
            disabled={effectiveVerifying || !view.canVerify}
            onClick={() => void verifyPath()}
          >
            {effectiveVerifying ? (
              <Spinner size={12} />
            ) : (
              <ShieldCheck size={12} aria-hidden="true" />
            )}
            {effectiveVerifying
              ? t('common.workspacePreview.verifying')
              : isRetry
                ? t('common.workspacePreview.retryVerify')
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
          {onOpenSettings ? (
            <button
              type="button"
              className="button button--small button--ghost"
              onClick={onOpenSettings}
            >
              <Settings size={12} aria-hidden="true" />
              {t('common.workspacePreview.openSettings')}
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
            onClick={() => void load(true)}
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
          onClick={() => void load(true)}
        >
          {t('common.workspacePreview.load')}
        </button>
      )}
    </section>
  );
}
