import { Folder } from 'lucide-react';
import { Spinner } from './ui';

export type WorkspaceOnboardingProbeStatus = 'unknown' | 'ready' | 'missing' | 'checking';

export function WorkspaceOnboardingCard({
  scopeHostName,
  hostCount,
  visibleSessionCount,
  cliProbe,
  onCheckCli,
  onAddHost,
  onNewSession,
}: {
  scopeHostName: string;
  hostCount: number;
  visibleSessionCount: number;
  cliProbe: { status: WorkspaceOnboardingProbeStatus; detail: string };
  onCheckCli: () => void;
  onAddHost: () => void;
  onNewSession: () => void;
}) {
  return (
    <section className="workbench-guide" aria-label="Workspace setup guide">
      <header className="workbench-guide__head">
        <Folder size={14} aria-hidden="true" />
        <h1>Start a workspace</h1>
        <span>{scopeHostName}</span>
      </header>
      <ol className="workbench-guide__steps">
        <li
          className={
            'workbench-guide__step workbench-guide__step--' + cliProbe.status
          }
        >
          <span className="workbench-guide__index" aria-hidden="true">1</span>
          <div className="workbench-guide__copy">
            <span className="workbench-guide__title">Detect an agent CLI</span>
            <span className="workbench-guide__detail">{cliProbe.detail}</span>
          </div>
          <button
            type="button"
            className="button button--small"
            disabled={cliProbe.status === 'checking'}
            onClick={onCheckCli}
          >
            {cliProbe.status === 'checking' ? <Spinner /> : null}
            Check CLI
          </button>
        </li>
        <li className="workbench-guide__step">
          <span className="workbench-guide__index" aria-hidden="true">2</span>
          <div className="workbench-guide__copy">
            <span className="workbench-guide__title">Add a project or Host</span>
            <span className="workbench-guide__detail">
              {hostCount} host{hostCount === 1 ? '' : 's'} configured ·{' '}
              {visibleSessionCount} session{visibleSessionCount === 1 ? '' : 's'} indexed
            </span>
          </div>
          <button
            type="button"
            className="button button--small"
            onClick={onAddHost}
          >
            Add Host
          </button>
        </li>
        <li className="workbench-guide__step">
          <span className="workbench-guide__index" aria-hidden="true">3</span>
          <div className="workbench-guide__copy">
            <span className="workbench-guide__title">Open your first tab</span>
            <span className="workbench-guide__detail">
              Pick a session in the rail, or start a new one here.
            </span>
          </div>
          <button
            type="button"
            className="button button--small button--accent"
            onClick={onNewSession}
          >
            New session
          </button>
        </li>
      </ol>
    </section>
  );
}
