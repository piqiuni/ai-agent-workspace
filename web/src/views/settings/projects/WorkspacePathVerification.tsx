import { useEffect, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import type { Host, Workspace } from '../../../lib/api';
import { formatRelative } from '../../../lib/format';
import {
  describeWorkspaceLocalRoot,
  describeWorkspaceVerification,
} from '../../../lib/workspaceVerification';
import { Spinner } from '../../../components/ui';
import { WorkspaceDirectoryPreview } from '../../../components/rail/WorkspaceDirectoryPreview';
import { useT } from '../../../i18n/store';
import '../../../i18n/settingsCatalogs';
import {
  WORKSPACE_WARNING_PREFS_EVENT,
  isWorkspaceWarningIgnored,
  setWorkspaceWarningIgnored,
} from '../../../lib/workspaceWarningPrefs';

export function WorkspacePathVerification({
  workspace,
  host,
  verifyingWorkspaceId,
  onVerify,
}: {
  workspace: Workspace;
  host?: Host;
  verifyingWorkspaceId: string | null;
  onVerify: (workspace: Workspace) => void;
}) {
  const { t } = useT();
  const verificationState = describeWorkspaceVerification(host, workspace, {
    t,
    verifying: verifyingWorkspaceId === workspace.id,
  });
  const localRootView = describeWorkspaceLocalRoot(host, workspace);
  const mapping = workspace.verification;
  const verifiedAt = mapping?.verifiedAt ?? null;
  const relativeVerifiedAt = verifiedAt === null ? '' : formatRelative(verifiedAt);
  const localRootText =
    localRootView.state === 'remote'
      ? t('settings.projects.localRootRemote')
      : localRootView.value ?? t('settings.projects.localRootUnmapped');
  const verifiedLabel =
    verifiedAt === null
      ? t('settings.projects.verifiedNever')
      : relativeVerifiedAt === 'now'
        ? t('settings.projects.verifiedJustNow')
        : relativeVerifiedAt
          ? t('settings.projects.verifiedAgo', { time: relativeVerifiedAt })
          : t('settings.projects.verifiedUnknownTime');
  const stateTone =
    verificationState.tone === 'ok'
      ? 'chip--ok'
      : verificationState.tone === 'bad'
        ? 'chip--bad'
        : verificationState.tone === 'warn'
          ? 'chip--warn'
          : '';
  const [warningIgnored, setWarningIgnored] = useState(() =>
    isWorkspaceWarningIgnored(workspace.hostId, workspace.id),
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const sync = () =>
      setWarningIgnored(isWorkspaceWarningIgnored(workspace.hostId, workspace.id));
    window.addEventListener(WORKSPACE_WARNING_PREFS_EVENT, sync);
    return () => window.removeEventListener(WORKSPACE_WARNING_PREFS_EVENT, sync);
  }, [workspace.hostId, workspace.id]);

  return (
    <div className="workspace-verification">
      <div className="workspace-verification-head">
        <span className="workspace-verification-title">
          {t('settings.projects.pathVerification')}
        </span>
        <span className={`chip ${stateTone}`}>{verificationState.label}</span>
        <button
          type="button"
          className="button button--small"
          data-settings-workspace-verify={workspace.id}
          disabled={!verificationState.canVerify || verifyingWorkspaceId === workspace.id}
          title={
            verificationState.canVerify
              ? t('settings.projects.verifyActionTitle')
              : verificationState.detail ?? verificationState.label
          }
          onClick={() => onVerify(workspace)}
        >
          {verifyingWorkspaceId === workspace.id ? (
            <Spinner size={12} />
          ) : (
            <ShieldCheck size={12} aria-hidden="true" />
          )}
          {t('common.workspacePreview.verifyAction')}
        </button>
      </div>
      <div className="workspace-verification-grid">
        <div>
          <span className="workspace-verification-label">
            {t('settings.projects.localRoot')}
          </span>
          <code
            className={localRootView.state === 'value' ? undefined : 'muted'}
            title={localRootText}
          >
            {localRootText}
          </code>
        </div>
        <div>
          <span className="workspace-verification-label">{t('settings.projects.hostRoot')}</span>
          <code
            className={mapping?.hostRoot ? undefined : 'muted'}
            title={mapping?.hostRoot ?? t('settings.projects.hostRootNotRecorded')}
          >
            {mapping?.hostRoot ?? t('settings.projects.hostRootNotRecorded')}
          </code>
        </div>
        <div>
          <span className="workspace-verification-label">
            {t('settings.projects.verifiedAt')}
          </span>
          <span className="workspace-verification-time">{verifiedLabel}</span>
        </div>
        <div>
          <span className="workspace-verification-label">
            {t('settings.projects.errorLabel')}
          </span>
          <code className={verificationState.detail ? 'workspace-verification-error' : 'muted'}>
            {verificationState.detail ?? t('settings.projects.errorNone')}
          </code>
        </div>
      </div>
      {verificationState.detail && verificationState.state !== 'failed' ? (
        <div
          className={`workspace-verification-detail workspace-verification-detail--${verificationState.tone}`}
        >
          {verificationState.detail}
        </div>
      ) : null}
      {host &&
      host.kind !== 'ws' &&
      host.kind !== 'agent' &&
      host.enabled !== false &&
      verificationState.state !== 'verified' ? (
        <WorkspaceDirectoryPreview
          workspaceId={workspace.id}
          hostId={workspace.hostId}
          hostName={host?.name}
          cwd={workspace.cwd}
          autoLoad={false}
          verificationState={verificationState.state}
          verificationContext={workspace.verificationContext ?? null}
          warningIgnored={warningIgnored}
          onToggleWarning={(ignored) => {
            setWorkspaceWarningIgnored(workspace.hostId, workspace.id, ignored);
            setWarningIgnored(ignored);
          }}
        />
      ) : null}
    </div>
  );
}
