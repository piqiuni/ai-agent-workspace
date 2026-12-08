import * as React from 'react';
import { useEffect, useState } from 'react';
import { ArrowUpRight, FileSpreadsheet, UploadCloud, X } from 'lucide-react';
import {
  api,
  ApiError,
  type PmPromoteResult,
  type PmSnapshotResult,
} from '../../lib/api';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import '../../i18n/pmCatalogs';

export interface PromoteToGitHubDialogProps {
  projectId: string;
  githubRepo?: string | null;
  githubProjectNumber?: number | null;
  phases?: readonly string[];
  initialTab?: 'promote' | 'snapshot';
  initialPromotePreview?: PmPromoteResult | null;
  initialSnapshotPreview?: PmSnapshotResult | null;
  onClose: () => void;
  onChanged?: () => void;
}

function errMsg(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

export function PromoteToGitHubDialog({
  projectId,
  githubRepo: initialRepo = '',
  githubProjectNumber = null,
  phases = [],
  initialTab = 'promote',
  initialPromotePreview = null,
  initialSnapshotPreview = null,
  onClose,
  onChanged,
}: PromoteToGitHubDialogProps) {
  const { t } = useT();
  const [section, setSection] = useState<'promote' | 'snapshot'>(initialTab);
  const [phase, setPhase] = useState('');
  const [githubRepo, setGithubRepo] = useState(initialRepo ?? '');
  const [writePath, setWritePath] = useState('docs/progress.md');

  const [promoteResult, setPromoteResult] = useState<PmPromoteResult | null>(
    initialPromotePreview,
  );
  const [snapshotResult, setSnapshotResult] = useState<PmSnapshotResult | null>(
    initialSnapshotPreview,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handlePromote = async (dryRun: boolean) => {
    if (!githubRepo.trim() || busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await api.pmPromoteToGitHub(projectId, {
        phase: phase.trim() || null,
        githubRepo: githubRepo.trim(),
        githubProjectNumber,
        dryRun,
      });
      setPromoteResult(res.result);
      if (!dryRun) {
        setNotice(
          t('pm.promote.summary', {
            created: res.result.createdCount,
            skipped: res.result.skippedCount,
            failed: res.result.failedCount,
          }),
        );
        onChanged?.();
      }
    } catch (cause) {
      setError(errMsg(cause, t('pm.error.save')));
    } finally {
      setBusy(false);
    }
  };

  const handleSnapshot = async (dryRun: boolean) => {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await api.pmExportSnapshot(projectId, {
        phase: phase.trim() || null,
        writePath: writePath.trim() || 'docs/progress.md',
        dryRun,
      });
      setSnapshotResult(res.result);
      if (!dryRun && res.result.written) {
        setNotice(
          t('pm.snapshot.writtenNotice', {
            path: res.result.outputPath,
            done: res.result.doneItems,
            total: res.result.totalItems,
          }),
        );
        onChanged?.();
      }
    } catch (cause) {
      setError(errMsg(cause, t('pm.error.save')));
    } finally {
      setBusy(false);
    }
  };

  const wouldCreateCount =
    promoteResult?.items.filter((i) => i.action === 'would_create').length ?? 0;

  return (
    <div
      className="plan-modal-backdrop"
      data-testid="promote-dialog-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="plan-modal plan-modal--wide"
        role="dialog"
        aria-modal="true"
        aria-labelledby="promote-dialog-title"
        data-testid="promote-dialog"
      >
        <header className="plan-modal__head">
          <div className="plan-modal__title-wrap">
            <UploadCloud size={16} aria-hidden="true" />
            <div>
              <h2 id="promote-dialog-title">{t('pm.promote.title')}</h2>
              <p className="plan-modal__sub">{t('pm.promote.subtitle')}</p>
            </div>
          </div>
          <button
            type="button"
            className="button button--small button--ghost"
            aria-label={t('pm.detail.close')}
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </header>

        <div className="plan-subtabs" role="tablist" aria-label={t('pm.promote.title')}>
          <button
            type="button"
            role="tab"
            aria-selected={section === 'promote'}
            className={`plan-subtab${section === 'promote' ? ' plan-subtab--active' : ''}`}
            onClick={() => setSection('promote')}
            data-testid="promote-tab-btn"
          >
            <ArrowUpRight size={13} aria-hidden="true" />
            <span>{t('pm.promote.tabPromote')}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={section === 'snapshot'}
            className={`plan-subtab${section === 'snapshot' ? ' plan-subtab--active' : ''}`}
            onClick={() => setSection('snapshot')}
            data-testid="snapshot-tab-btn"
          >
            <FileSpreadsheet size={13} aria-hidden="true" />
            <span>{t('pm.promote.tabSnapshot')}</span>
          </button>
        </div>

        <div className="plan-modal__body">
          {error ? (
            <div className="plan-alert plan-alert--error" role="alert">
              {error}
            </div>
          ) : null}
          {notice ? (
            <div className="plan-alert plan-alert--notice" role="status">
              {notice}
            </div>
          ) : null}

          <label className="plan-field">
            <span>{t('pm.promote.phaseLabel')}</span>
            <input
              type="text"
              list="plan-promote-phase-options"
              placeholder={t('pm.promote.phasePlaceholder')}
              value={phase}
              onChange={(e) => setPhase(e.target.value)}
            />
            {phases.length > 0 ? (
              <datalist id="plan-promote-phase-options">
                {phases.map((entry) => (
                  <option key={entry} value={entry} />
                ))}
              </datalist>
            ) : null}
          </label>

          {section === 'promote' ? (
            <>
              <label className="plan-field">
                <span>{t('pm.promote.repoLabel')}</span>
                <input
                  type="text"
                  placeholder={t('pm.settings.githubRepoPlaceholder')}
                  value={githubRepo}
                  onChange={(e) => setGithubRepo(e.target.value)}
                  data-testid="promote-repo-input"
                />
              </label>

              {promoteResult ? (
                <div className="plan-promote-list" data-testid="promote-preview-list">
                  {promoteResult.items.length === 0 ? (
                    <p className="plan-muted-note">{t('pm.promote.emptyPlan')}</p>
                  ) : (
                    promoteResult.items.map((entry) => (
                      <div key={entry.ref} className="plan-promote-row">
                        <span>
                          <strong>{entry.ref}</strong> {entry.title}
                          {entry.githubIssue ? ` -> ${entry.githubIssue}` : ''}
                          {entry.error ? ` (${entry.error})` : ''}
                        </span>
                        <span className="plan-promote-row__action">
                          {t(`pm.promote.action.${entry.action}`)}
                        </span>
                      </div>
                    ))
                  )}
                </div>
              ) : null}

              <footer className="plan-modal__footer">
                <button
                  type="button"
                  className="button button--small button--ghost"
                  disabled={!githubRepo.trim() || busy}
                  onClick={() => void handlePromote(true)}
                  data-testid="promote-dryrun-btn"
                >
                  {busy ? <Spinner size={12} /> : null}
                  <span>{t('pm.promote.dryRunBtn')}</span>
                </button>
                <button
                  type="button"
                  className="button button--small button--accent"
                  disabled={!githubRepo.trim() || busy || wouldCreateCount === 0}
                  onClick={() => void handlePromote(false)}
                  data-testid="promote-confirm-btn"
                >
                  {busy ? <Spinner size={12} /> : <UploadCloud size={12} aria-hidden="true" />}
                  <span>{t('pm.promote.confirmBtn', { count: wouldCreateCount })}</span>
                </button>
              </footer>
            </>
          ) : (
            <>
              <label className="plan-field">
                <span>{t('pm.snapshot.pathLabel')}</span>
                <input
                  type="text"
                  placeholder={t('pm.snapshot.pathPlaceholder')}
                  value={writePath}
                  onChange={(e) => setWritePath(e.target.value)}
                  data-testid="snapshot-path-input"
                />
              </label>

              {snapshotResult ? (
                <div className="plan-preview-box" data-testid="snapshot-preview-box">
                  <div className="plan-preview-box__label">{snapshotResult.outputPath}</div>
                  <pre className="plan-preview-box__pre">{snapshotResult.markdown}</pre>
                </div>
              ) : null}

              <footer className="plan-modal__footer">
                <button
                  type="button"
                  className="button button--small button--ghost"
                  disabled={busy}
                  onClick={() => void handleSnapshot(true)}
                  data-testid="snapshot-preview-btn"
                >
                  {busy ? <Spinner size={12} /> : null}
                  <span>{t('pm.snapshot.previewBtn')}</span>
                </button>
                <button
                  type="button"
                  className="button button--small button--accent"
                  disabled={busy || !writePath.trim()}
                  onClick={() => void handleSnapshot(false)}
                  data-testid="snapshot-write-btn"
                >
                  {busy ? <Spinner size={12} /> : <FileSpreadsheet size={12} aria-hidden="true" />}
                  <span>{t('pm.snapshot.writeBtn')}</span>
                </button>
              </footer>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
