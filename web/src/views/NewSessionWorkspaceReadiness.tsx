import { Spinner } from '../components/ui';
import {
  isWorkspaceRetryState,
  type WorkspaceLaunchGate,
  type WorkspaceVerificationView,
} from '../lib/workspaceVerification';
import { useT } from '../i18n/store';

export function NewSessionWorkspaceReadiness({
  workspaceId,
  readiness,
  gate,
  verifying,
  onVerify,
}: {
  workspaceId: string;
  readiness: WorkspaceVerificationView;
  gate: WorkspaceLaunchGate;
  verifying: boolean;
  onVerify: () => void;
}) {
  const { t } = useT();
  const isRetry = isWorkspaceRetryState(readiness.state);
  return (
    <div
      className={`codex-readiness codex-readiness--${
        readiness.tone === 'bad' ? 'error' : readiness.tone
      }`}
      role="group"
      aria-label={t('dialog.newSession.workspaceVerification')}
      data-workspace-verification-state={readiness.state}
    >
      <div className="codex-readiness__head">
        <span className="codex-readiness__label">{readiness.label}</span>
        {(readiness.canVerify || verifying) && readiness.state !== 'verified' ? (
          <button
            type="button"
            className="button button--small"
            data-workspace-verify={workspaceId}
            disabled={verifying}
            onClick={onVerify}
          >
            {verifying ? <Spinner /> : null}
            {verifying
              ? t('settings.projects.verifying')
              : isRetry
                ? t('common.workspacePreview.retryVerify')
                : t('dialog.newSession.verifyWorkspace')}
          </button>
        ) : null}
      </div>
      <div className="codex-readiness__detail">
        {readiness.detail ?? gate.message}
      </div>
    </div>
  );
}
