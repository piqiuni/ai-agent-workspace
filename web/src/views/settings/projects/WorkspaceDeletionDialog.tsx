import { useEffect, useRef, useState } from 'react';
import { RefreshCw, ShieldAlert, X } from 'lucide-react';
import {
  api,
  ApiError,
  type Workspace,
  type WorkspaceDeletionReceipt,
  type WorkspaceDeleteImpact,
} from '../../../lib/api';
import { useT } from '../../../i18n/store';
import {
  eligibleWorkspaceReparentTargets,
  workspaceDeleteErrorCode,
  workspaceDeleteImpactFromError,
} from '../../../lib/workspaceDeletion';
import { useDialogFocus } from '../../../lib/dialogFocus';
import { IconButton, Spinner } from '../../../components/ui';

export interface WorkspaceDeletionDialogProps {
  workspace: Workspace;
  onClose: () => void;
  onDeleted: (
    workspaceId: string,
    receipt: WorkspaceDeletionReceipt,
  ) => Promise<void> | void;
}

export function WorkspaceDeletionDialog({
  workspace,
  onClose,
  onDeleted,
}: WorkspaceDeletionDialogProps) {
  const { t } = useT();
  const requestRef = useRef(0);
  const [impact, setImpact] = useState<WorkspaceDeleteImpact | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState<'stale' | 'conflict' | null>(null);
  const [selectedTarget, setSelectedTarget] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const { dialogRef, close, onKeyDown } = useDialogFocus<HTMLElement>(
    () => {
      if (!busy) onClose();
    },
    '#workspace-delete-cancel',
  );

  const loadImpact = async () => {
    const request = ++requestRef.current;
    setLoading(true);
    setError('');
    setConflict(null);
    setImpact(null);
    setSelectedTarget('');
    setConfirmed(false);
    try {
      const result = await api.workspaceDeleteImpact(workspace.id);
      if (request !== requestRef.current) return;
      if (
        result.impact.workspaceId !== workspace.id ||
        result.impact.revision !== 'workspace-reference-snapshot-v1'
      ) {
        setError(t('settings.projects.deleteLoadFailed'));
        return;
      }
      setImpact(result.impact);
    } catch {
      if (request === requestRef.current) {
        setError(t('settings.projects.deleteLoadFailed'));
      }
    } finally {
      if (request === requestRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    void loadImpact();
    return () => {
      requestRef.current += 1;
    };
  }, [workspace.id]);

  const eligibleTargets = impact
    ? eligibleWorkspaceReparentTargets(workspace, impact.reparentTargets)
    : [];
  const selectedTargetIsEligible = eligibleTargets.some(
    (target) => target.id === selectedTarget,
  );
  const canSubmit =
    Boolean(impact) &&
    !loading &&
    !busy &&
    confirmed &&
    (!impact!.requiresResolution || selectedTargetIsEligible);

  const handleDelete = async () => {
    if (!impact || !canSubmit || busy) return;
    setBusy(true);
    setError('');
    setConflict(null);
    try {
      const result = impact.requiresResolution
        ? await api.resolveWorkspaceDeletion(workspace.id, {
            confirm: true,
            expectedFingerprint: impact.fingerprint,
            reparentToWorkspaceId: selectedTarget,
          })
        : await api.resolveWorkspaceDeletion(workspace.id);
      await onDeleted(workspace.id, result.deletion);
    } catch (cause) {
      const code = workspaceDeleteErrorCode(cause);
      const refreshed = workspaceDeleteImpactFromError(cause);
      if (
        cause instanceof ApiError &&
        cause.status === 409 &&
        refreshed?.workspaceId === workspace.id
      ) {
        setImpact(refreshed);
        setSelectedTarget('');
        setConfirmed(false);
        setConflict(code === 'workspace_references_changed' ? 'stale' : 'conflict');
      } else {
        setError(t('settings.projects.error.removeWorkspace'));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="dialog-layer" role="presentation">
      <section
        ref={dialogRef}
        className="dialog workspace-delete-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="workspace-delete-title"
        tabIndex={-1}
        onKeyDown={onKeyDown}
        data-workspace-delete-dialog={workspace.id}
        data-workspace-delete-fingerprint={impact?.fingerprint ?? ''}
        data-workspace-delete-requires-resolution={
          impact ? String(impact.requiresResolution) : ''
        }
      >
        <header className="dialog-head">
          <div>
            <h2 id="workspace-delete-title" className="dialog-title">
              {t('settings.projects.deletePreviewTitle')}
            </h2>
            <code title={workspace.cwd}>{workspace.cwd}</code>
          </div>
          <IconButton
            icon={X}
            label={t('common.action.close')}
            disabled={busy}
            onClick={close}
          />
        </header>
        <div className="dialog-body">
          {loading ? (
            <div className="workspace-delete-dialog__loading" role="status">
              <Spinner size={14} />
              <span>{t('settings.projects.deleteChecking')}</span>
            </div>
          ) : error ? (
            <div className="field-error" role="alert">
              <span>{error}</span>
              <button
                type="button"
                className="button button--small"
                onClick={() => void loadImpact()}
              >
                <RefreshCw size={12} aria-hidden="true" />
                {t('common.action.retry')}
              </button>
            </div>
          ) : impact ? (
            <>
              {conflict ? (
                <div
                  className="workspace-delete-dialog__conflict"
                  role="alert"
                  data-workspace-delete-conflict={conflict}
                >
                  {conflict === 'stale'
                    ? t('settings.projects.deleteStale')
                    : t('settings.projects.deleteConflict')}
                </div>
              ) : null}
              {impact.requiresResolution ? (
                <>
                  <div
                    className="workspace-delete-dialog__impact"
                    data-workspace-delete-impact={impact.totalReferences}
                  >
                    <ShieldAlert size={15} aria-hidden="true" />
                    <span>
                      {t('settings.projects.deleteImpactSummary', {
                        count: impact.totalReferences,
                      })}
                    </span>
                  </div>
                  <ul
                    className="workspace-delete-dialog__references"
                    data-workspace-delete-references
                  >
                    {impact.references.map((reference) => (
                      <li key={`${reference.table}.${reference.column}`}>
                        {t('settings.projects.deleteReferenceRow', {
                          table: reference.table,
                          column: reference.column,
                          count: reference.count,
                        })}
                      </li>
                    ))}
                    {impact.childWorkspaceIds.length > 0 ? (
                      <li>
                        {t('settings.projects.deleteChildren', {
                          count: impact.childWorkspaceIds.length,
                        })}
                      </li>
                    ) : null}
                  </ul>
                  {eligibleTargets.length === 0 ? (
                    <div
                      className="field-error"
                      role="alert"
                      data-workspace-delete-no-target
                    >
                      {t('settings.projects.deleteNoTarget')}
                    </div>
                  ) : (
                    <label className="field">
                      <span className="field-label">
                        {t('settings.projects.deleteTargetLabel')}
                      </span>
                      <select
                        value={selectedTarget}
                        data-workspace-delete-target
                        onChange={(event) => {
                          setSelectedTarget(event.target.value);
                          setConfirmed(false);
                        }}
                      >
                        <option value="">
                          {t('settings.projects.deleteTargetPlaceholder')}
                        </option>
                        {eligibleTargets.map((target) => (
                          <option value={target.id} key={target.id}>
                            {target.branch
                              ? `${target.cwd} / ${target.branch}`
                              : target.cwd}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                </>
              ) : null}
              <label className="workspace-delete-dialog__confirm">
                <input
                  type="checkbox"
                  checked={confirmed}
                  data-workspace-delete-confirm
                  disabled={
                    impact.requiresResolution && !selectedTargetIsEligible
                  }
                  onChange={(event) => setConfirmed(event.target.checked)}
                />
                <span>
                  {impact.requiresResolution
                    ? t('settings.projects.deleteConfirmReparent')
                    : t('settings.projects.removeConfirm')}
                </span>
              </label>
            </>
          ) : null}
        </div>
        <footer className="dialog-foot">
          <button
            id="workspace-delete-cancel"
            type="button"
            className="button button--small"
            disabled={busy}
            onClick={close}
          >
            {t('common.action.cancel')}
          </button>
          <button
            type="button"
            className="button button--small button--danger"
            data-workspace-delete-submit
            disabled={!canSubmit}
            onClick={() => void handleDelete()}
          >
            {busy ? <Spinner size={12} /> : null}
            {impact?.requiresResolution
              ? t('settings.projects.deleteSubmitReparent')
              : t('settings.projects.removeAction')}
          </button>
        </footer>
      </section>
    </div>
  );
}
