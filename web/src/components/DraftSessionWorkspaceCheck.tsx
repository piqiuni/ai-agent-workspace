import { ShieldCheck } from 'lucide-react';
import type { Host, Workspace } from '../lib/api';
import {
  isWorkspaceRetryState,
  type WorkspaceVerificationView,
} from '../lib/workspaceVerification';
import { useT } from '../i18n/store';
import { HostStatusDot } from './HostStatusDot';
import { Spinner } from './ui';

export interface DraftSessionWorkspaceCheckProps {
  workspace: Workspace;
  hostLabel: string;
  hostStatus?: Host['status'];
  readiness: WorkspaceVerificationView;
  blocked: boolean;
  verifying: boolean;
  verifyError: string;
  onVerify: () => void;
}

export function DraftSessionWorkspaceCheck({
  workspace,
  hostLabel,
  hostStatus = 'unknown',
  readiness,
  blocked,
  verifying,
  verifyError,
  onVerify,
}: DraftSessionWorkspaceCheckProps) {
  const { t } = useT();
  return (
    <div
      className={`draft-session__workspace-check draft-session__workspace-check--${readiness.tone}`}
      data-workspace-verification-state={readiness.state}
      role={blocked ? 'alert' : 'status'}
    >
      <div className="draft-session__workspace-check-head">
        <span className="chip">
          <HostStatusDot status={hostStatus} hostName={hostLabel} size="sm" />
          {hostLabel}
        </span>
        <strong>{readiness.label}</strong>
        {(readiness.canVerify || verifying) && readiness.state !== 'verified' ? (
          <button
            type="button"
            className="button button--small"
            data-workspace-verify={workspace.id}
            disabled={verifying}
            onClick={onVerify}
          >
            {verifying ? (
              <Spinner size={12} />
            ) : (
              <ShieldCheck size={12} aria-hidden="true" />
            )}
            {verifying
              ? t('settings.projects.verifying')
              : isWorkspaceRetryState(readiness.state)
                ? t('common.workspacePreview.retryVerify')
                : t('common.workspacePreview.verifyAction')}
          </button>
        ) : null}
      </div>
      {readiness.detail ? <p className="draft-session__hint">{readiness.detail}</p> : null}
      {verifyError ? (
        <div className="composer-error" role="alert">
          {verifyError}
        </div>
      ) : null}
    </div>
  );
}
