import { Folder, Settings, SquareTerminal } from 'lucide-react';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import type { ClaudeTerminalReadiness } from '../../lib/claudeTerminalReadiness';

export function ClaudeComposerNotice({
  readiness,
  workspaceBusy,
  workspaceError,
  sessionLoading,
  onOpenTerminal,
  onOpenHostSettings,
  onPrepareWorkspace,
}: {
  readiness: ClaudeTerminalReadiness | null;
  workspaceBusy: boolean;
  workspaceError: string;
  sessionLoading: boolean;
  onOpenTerminal: () => void;
  onOpenHostSettings: () => void;
  onPrepareWorkspace: () => void;
}) {
  const { t } = useT();

  return (
    <div
      className={`composer-readonly${
        readiness && readiness.mode !== 'ready' ? ' composer-readonly--blocked' : ''
      }`}
    >
      {readiness ? (
        <>
          <span className="composer-readonly-headline">{readiness.headline}</span>
          <span className="composer-readonly-detail">{readiness.detail}</span>
          {readiness.mode === 'ready' ? (
            <button
              type="button"
              className="button button--small composer-readonly-action"
              onClick={onOpenTerminal}
            >
              <SquareTerminal size={12} aria-hidden="true" />
              {t('console.claude.openTerminal')}
            </button>
          ) : null}
          {readiness.mode === 'needs_binary' ? (
            <button
              type="button"
              className="button button--small composer-readonly-action"
              onClick={onOpenHostSettings}
            >
              <Settings size={12} aria-hidden="true" />
              {t('console.claude.setPath')}
            </button>
          ) : null}
          {readiness.mode === 'needs_workspace' ? (
            <button
              type="button"
              className="button button--small composer-readonly-action"
              disabled={workspaceBusy}
              onClick={onPrepareWorkspace}
            >
              {workspaceBusy ? <Spinner /> : <Folder size={12} aria-hidden="true" />}
              {readiness.action === 'verify'
                ? t('console.claude.verifyWorkspace')
                : t('console.claude.registerVerify')}
            </button>
          ) : null}
          {workspaceError ? <span className="field-error">{workspaceError}</span> : null}
        </>
      ) : (
        <span className="composer-readonly-detail">
          {!sessionLoading
            ? t('console.claude.detailUnavailable')
            : t('console.claude.checkingCapability')}
        </span>
      )}
    </div>
  );
}
