import * as React from 'react';
import { AlertTriangle, Check, FileSearch, RefreshCw } from 'lucide-react';
import {
  api,
  type Host,
  type ProjectDefinitionCandidate,
  type ProjectDefinitionSelection,
  type ProjectDefinitionSourcePreview,
} from '../../lib/api';
import { useT } from '../../i18n/store';
import '../../i18n/pmCatalogs';
import { Spinner } from '../../components/ui';
import { HostStatusDot } from '../../components/HostStatusDot';

function sourceLabel(source: ProjectDefinitionCandidate['source'], t: ReturnType<typeof useT>['t']): string {
  if (source === 'project-v2') return t('pm.definition.sourceProjectV2');
  if (source === 'legacy-pm-v1') return t('pm.definition.sourceLegacy');
  if (source === 'default') return t('pm.definition.sourceDefault');
  return t('pm.definition.sourceUnknown');
}

function kindLabel(kind: string, t: ReturnType<typeof useT>['t']): string {
  if (kind === 'checkout') return t('pm.definition.kindCheckout');
  if (kind === 'worktree') return t('pm.definition.kindWorktree');
  return kind;
}

export function ProjectDefinitionSourcePanel({
  projectId,
  projectName,
  selection,
  hosts = [],
  onConfirmed,
}: {
  projectId: string;
  projectName: string;
  selection: ProjectDefinitionSelection;
  hosts?: readonly Host[];
  onConfirmed: () => void;
}) {
  const { t } = useT();
  const hostById = new Map(hosts.map((host) => [host.id, host]));
  const [workspaceId, setWorkspaceId] = React.useState('');
  const [preview, setPreview] = React.useState<ProjectDefinitionSourcePreview | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const selected = selection.candidates.find((candidate) => candidate.workspaceId === workspaceId);

  const choose = (candidate: ProjectDefinitionCandidate) => {
    setWorkspaceId(candidate.workspaceId);
    setPreview(null);
    setError('');
  };

  const loadPreview = async () => {
    if (!workspaceId || busy) return;
    setBusy(true);
    setError('');
    try {
      const next = await api.previewProjectDefinitionSource(
        projectId,
        workspaceId,
        crypto.randomUUID(),
      );
      setPreview(next);
    } catch (cause) {
      setPreview(null);
      setError(cause instanceof Error ? cause.message : t('pm.definition.errorPreview'));
    } finally {
      setBusy(false);
    }
  };

  const confirm = async () => {
    if (!preview || busy || preview.target.workspaceId !== workspaceId) return;
    setBusy(true);
    setError('');
    try {
      await api.confirmProjectDefinitionSource(
        projectId,
        workspaceId,
        preview.previewDigest,
        crypto.randomUUID(),
      );
      onConfirmed();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('pm.definition.errorConfirm'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="plan-definition-source" data-testid="project-definition-source">
      <header className="plan-definition-source__head">
        <FileSearch size={16} aria-hidden="true" />
        <div>
          <h3>{t('pm.definition.title')}</h3>
          <p>{t('pm.definition.description', { project: projectName || projectId })}</p>
        </div>
      </header>

      {selection.candidates.length === 0 ? (
        <div className="plan-alert plan-alert--warning" role="status">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{t('pm.definition.noCandidates')}</span>
        </div>
      ) : (
        <div className="plan-definition-source__candidates" role="radiogroup">
          {selection.candidates.map((candidate) => {
            const active = candidate.workspaceId === workspaceId;
            const matchedHost = hostById.get(candidate.hostId);
            const hostName = matchedHost?.name ?? candidate.hostId.slice(0, 8);
            return (
              <button
                type="button"
                role="radio"
                key={candidate.workspaceId}
                aria-checked={active}
                disabled={!candidate.available}
                title={candidate.workspaceId}
                className={`plan-definition-source__candidate${active ? ' is-active' : ''}${!candidate.available ? ' is-unavailable' : ''}`}
                data-definition-workspace={candidate.workspaceId}
                onClick={() => choose(candidate)}
              >
                <span className="plan-definition-source__card-head">
                  <span
                    className={`plan-definition-source__radio${active ? ' is-checked' : ''}`}
                    aria-hidden="true"
                  />
                  <strong>{candidate.label}</strong>
                </span>
                <span className="plan-definition-source__host" title={candidate.hostId}>
                  {matchedHost ? (
                    <HostStatusDot
                      status={matchedHost.enabled === false ? 'disabled' : matchedHost.status}
                      hostName={matchedHost.name}
                      size="sm"
                    />
                  ) : null}
                  <span>{hostName}</span>
                  <span>·</span>
                  <span>{kindLabel(candidate.kind, t)}</span>
                </span>
                <span>{t('pm.definition.branch')}: {candidate.branch || t('pm.definition.noBranch')}</span>
                <span>{sourceLabel(candidate.source, t)}</span>
                <span className={candidate.available ? 'is-ready' : 'is-warning'}>
                  {candidate.available ? t('pm.definition.available') : t('pm.definition.unavailable')}
                </span>
                {candidate.conflictCodes.length > 0 ? (
                  <span className="is-warning">
                    {t('pm.definition.conflicts', { count: candidate.conflictCodes.length })}
                  </span>
                ) : null}
                {candidate.diagnostics.length > 0 ? (
                  <span className="is-warning">
                    {t('pm.definition.diagnostics', { count: candidate.diagnostics.length })}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      )}

      {selected && !selected.available ? (
        <div className="plan-alert plan-alert--warning" role="status">
          {t('pm.definition.unavailableHint')}
        </div>
      ) : null}

      {preview ? (
        <div className="plan-definition-source__preview" data-testid="project-definition-preview">
          <strong>{t('pm.definition.previewTitle')}</strong>
          <span>{sourceLabel(preview.source, t)}</span>
          <span>{t('pm.definition.changed', { changed: String(preview.binding.changed) })}</span>
          {preview.conflicts.map((conflict) => (
            <p key={`${conflict.code}:${conflict.field}`} className="is-warning">
              {conflict.code}: {conflict.message}
            </p>
          ))}
          {preview.diagnostics.map((diagnostic) => (
            <p key={`${diagnostic.code}:${diagnostic.field}`} className="is-warning">
              {diagnostic.code}: {diagnostic.message}
            </p>
          ))}
        </div>
      ) : null}

      {error ? <div className="plan-alert plan-alert--error" role="alert">{error}</div> : null}

      <footer className="plan-definition-source__actions">
        <button
          type="button"
          className="button button--small"
          data-testid="project-definition-preview-source"
          disabled={!workspaceId || busy}
          onClick={() => void loadPreview()}
        >
          {busy ? <Spinner /> : <RefreshCw size={13} aria-hidden="true" />}
          {t('pm.definition.preview')}
        </button>
        <button
          type="button"
          className="button button--small button--accent"
          data-testid="project-definition-confirm"
          disabled={!preview || busy || !selected?.available}
          onClick={() => void confirm()}
        >
          <Check size={13} aria-hidden="true" />
          {t('pm.definition.confirm')}
        </button>
      </footer>
    </section>
  );
}
