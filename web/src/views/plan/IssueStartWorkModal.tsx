import * as React from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Check, Copy, GitBranch, Layers, Play, X } from 'lucide-react';
import {
  api,
  ApiError,
  type OwnerFileConflict,
  type PmStartWorkResult,
  type WorkItem,
  type Workspace,
} from '../../lib/api';
import { desktopBridge } from '../../lib/desktop';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import '../../i18n/pmCatalogs';
import { knownStartRejection, readStartIntent, startIntentKey } from './startWorkIntent';

export interface IssueStartWorkModalProps {
  tracker?: string;
  userId?: string;
  projectId: string;
  item: WorkItem;
  conflicts?: readonly OwnerFileConflict[];
  onClose: () => void;
  onStarted: (result: PmStartWorkResult) => void;
}

function errMsg(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

function slugSuggestion(item: WorkItem): string {
  const refPart = item.ref.toLowerCase().replace(/[^a-z0-9_-]+/g, '').replace(/^#/, 'gh-');
  const titlePart = item.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return `feat/${[refPart, titlePart].filter(Boolean).join('-') || 'task'}`;
}

export function IssueStartWorkModal({
  userId = '',
  tracker: sourceTracker,
  projectId,
  item,
  conflicts = [],
  onClose,
  onStarted,
}: IssueStartWorkModalProps) {
  const { t } = useT();
  const [mode, setMode] = useState<'worktree' | 'primary'>('worktree');
  const [branchName, setBranchName] = useState(() => slugSuggestion(item));
  const [baseBranch, setBaseBranch] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<PmStartWorkResult | null>(null);
  const [copied, setCopied] = useState(false);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [workspaceId, setWorkspaceId] = useState('');
  const [checking, setChecking] = useState(true);
  const [liveConflicts, setLiveConflicts] = useState(conflicts);
  const [unknown, setUnknown] = useState(false);
  const [checkFailed, setCheckFailed] = useState(false);
  const [intentKey, setIntentKey] = useState('');
  const sending = useRef(false);

  useEffect(() => {
    let active = true;
    void Promise.all([api.logicalProjects(), api.pmWaveCheck(projectId, [item.ref]), api.pmConfig(projectId)])
      .then(([projects, wave, configuration]) => {
        if (!active) return;
        setWorkspaces(projects.projects.find(project => project.id === projectId)?.workspaces ?? []);
        setLiveConflicts(wave.conflicts);
        const tracker = configuration.config.mode === 'markdown' ? 'markdown' : `github:${configuration.config.githubRepo}`;
        if (!sourceTracker || sourceTracker !== tracker) {
          setCheckFailed(true); setError(t('pm.edit.sourceChanged')); return;
        }
        const key = startIntentKey(userId, projectId, tracker, item.ref);
        setIntentKey(key);
        const saved = readStartIntent(key);
        if (saved) {
          setMode(saved.request.mode); setWorkspaceId(saved.request.workspaceId);
          setBranchName(saved.request.branchName ?? ''); setBaseBranch(saved.request.baseBranch ?? '');
          if (saved.result) setResult(saved.result);
          else setUnknown(true);
        }
      }).catch(cause => { if (active) { setCheckFailed(true); setError(errMsg(cause, t('pm.error.load'))); } })
      .finally(() => { if (active) setChecking(false); });
    return () => { active = false; };
  }, [projectId, item.ref, userId]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const itemConflicts = useMemo(
    () => liveConflicts.filter((c) => c.leftRef === item.ref || c.rightRef === item.ref),
    [liveConflicts, item.ref],
  );

  const handleConfirmStart = async (event: React.FormEvent) => {
    event.preventDefault();
    if (sending.current || submitting || checking || checkFailed || unknown || !workspaceId || !intentKey) return;
    sending.current = true;
    setSubmitting(true);
    setError('');
    try {
      const { config } = await api.pmConfig(projectId);
      const tracker = config.mode === 'markdown' ? 'markdown' : `github:${config.githubRepo}`;
      if (!sourceTracker || tracker !== sourceTracker || intentKey !== startIntentKey(userId, projectId, tracker, item.ref)) {
        setCheckFailed(true); setError(t('pm.edit.sourceChanged')); return;
      }
      // Persist the immutable request before transmission; reopening never retries it.
      if (readStartIntent(intentKey)) { setUnknown(true); return; }
      const request = {
        mode,
        workspaceId,
        branchName: mode === 'worktree' ? branchName.trim() || undefined : undefined,
        baseBranch: mode === 'worktree' ? baseBranch.trim() || undefined : undefined,
        operationId: `start-work_${crypto.randomUUID()}`,
      };
      sessionStorage.setItem(intentKey, JSON.stringify({ request }));
      const res = await api.pmStartWork(projectId, item.ref, request);
      sessionStorage.setItem(intentKey, JSON.stringify({ request, result: res }));
      setResult(res);
      onStarted(res);
    } catch (cause) {
      setError(errMsg(cause, t('pm.error.save')));
      if (knownStartRejection(cause)) sessionStorage.removeItem(intentKey);
      else setUnknown(true);
    } finally {
      setSubmitting(false);
      sending.current = false;
    }
  };

  const handleCopyDraft = async () => {
    if (!result?.composerDraft) return;
    await desktopBridge.copyText(result.composerDraft);
    setCopied(true);
  };

  return (
    <div
      className="plan-modal-backdrop"
      data-testid="issue-start-work-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="plan-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="issue-start-work-title"
        data-testid="issue-start-work-modal"
      >
        <header className="plan-modal__head">
          <div className="plan-modal__title-wrap">
            <Play size={16} aria-hidden="true" />
            <div>
              <h2 id="issue-start-work-title">
                {t('pm.startWork.title', { ref: item.ref })}
              </h2>
              <p className="plan-modal__sub">{item.title}</p>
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

        <div className="plan-modal__body">
          <p className="plan-modal__lead">{t('pm.startWork.subtitle')}</p>

          {error ? (
            <div className="plan-alert plan-alert--error" role="alert">
              {error}
            </div>
          ) : null}
          {unknown ? <p role="alert">{t('pm.edit.unknown')}</p> : null}

          {itemConflicts.length > 0 ? (
            <div className="plan-alert plan-alert--warn" data-testid="start-work-conflict-warn">
              <div className="plan-alert__title">
                <AlertTriangle size={14} aria-hidden="true" />
                <strong>{t('pm.startWork.conflictHeading')}</strong>
              </div>
              <ul className="plan-conflict-list">
                {itemConflicts.map((conflict, idx) => {
                  const otherRef =
                    conflict.leftRef === item.ref ? conflict.rightRef : conflict.leftRef;
                  const leftPattern =
                    conflict.leftRef === item.ref ? conflict.leftPattern : conflict.rightPattern;
                  const rightPattern =
                    conflict.leftRef === item.ref ? conflict.rightPattern : conflict.leftPattern;
                  return (
                    <li key={`${conflict.leftRef}-${conflict.rightRef}-${idx}`}>
                      {t('pm.startWork.conflictWarn', {
                        otherRef,
                        leftPattern,
                        rightPattern,
                        reason: conflict.reason,
                      })}
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}

          {!result ? (
            <form className="plan-modal__form" onSubmit={(e) => void handleConfirmStart(e)}>
              <fieldset disabled={submitting || checking || unknown || checkFailed} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
              <label className="plan-field"><span>{t('pm.startWork.workspace')}</span>
                <select value={workspaceId} disabled={checking || submitting || unknown}
                  data-testid="start-work-workspace" onChange={event => setWorkspaceId(event.target.value)}>
                  <option value="">{t('pm.startWork.chooseWorkspace')}</option>
                  {workspaces.map(workspace => <option value={workspace.id} key={workspace.id}>
                    {workspace.hostId} · {workspace.cwd}
                  </option>)}
                </select>
              </label>
              <div className="plan-mode-cards" role="radiogroup" aria-label={t('pm.startWork.modeHeading')}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={mode === 'worktree'}
                  className={`plan-mode-card${mode === 'worktree' ? ' plan-mode-card--active' : ''}`}
                  onClick={() => setMode('worktree')}
                  data-testid="start-work-mode-worktree"
                >
                  <div className="plan-mode-card__head">
                    <GitBranch size={14} aria-hidden="true" />
                    <strong>{t('pm.startWork.modeWorktree')}</strong>
                  </div>
                  <p>{t('pm.startWork.modeWorktreeDesc')}</p>
                </button>

                <button
                  type="button"
                  role="radio"
                  aria-checked={mode === 'primary'}
                  className={`plan-mode-card${mode === 'primary' ? ' plan-mode-card--active' : ''}`}
                  onClick={() => setMode('primary')}
                  data-testid="start-work-mode-primary"
                >
                  <div className="plan-mode-card__head">
                    <Layers size={14} aria-hidden="true" />
                    <strong>{t('pm.startWork.modePrimary')}</strong>
                  </div>
                  <p>{t('pm.startWork.modePrimaryDesc')}</p>
                </button>
              </div>

              {mode === 'worktree' ? (
                <div className="plan-create-grid">
                  <label className="plan-field plan-field--wide">
                    <span>{t('pm.startWork.branchLabel')}</span>
                    <input
                      type="text"
                      placeholder={t('pm.startWork.branchPlaceholder', { ref: item.ref })}
                      value={branchName}
                      onChange={(e) => setBranchName(e.target.value)}
                      data-testid="start-work-branch-input"
                    />
                  </label>

                  <label className="plan-field plan-field--wide">
                    <span>{t('pm.startWork.baseBranchLabel')}</span>
                    <input
                      type="text"
                      placeholder={t('pm.startWork.baseBranchPlaceholder')}
                      value={baseBranch}
                      onChange={(e) => setBaseBranch(e.target.value)}
                    />
                  </label>
                </div>
              ) : null}

              <div className="plan-preview-box" data-testid="start-work-preview">
                <div className="plan-preview-box__label">{t('pm.startWork.previewHeading')}</div>
                <p className="plan-preview-box__text">
                  {mode === 'worktree'
                    ? t('pm.startWork.previewWorktree', {
                        branch: branchName.trim() || slugSuggestion(item),
                      })
                    : t('pm.startWork.previewPrimary', { ref: item.ref })}
                </p>
              </div>

              <footer className="plan-modal__footer">
                <button
                  type="button"
                  className="button button--small button--ghost"
                  onClick={onClose}
                >
                  {t('pm.intake.cancel')}
                </button>
                <button
                  type="submit"
                  className="button button--small button--accent"
                  disabled={submitting || checking || checkFailed || unknown || !workspaceId}
                  data-testid="start-work-confirm-btn"
                >
                  {submitting ? <Spinner size={12} /> : <Play size={12} aria-hidden="true" />}
                  <span>{t('pm.startWork.confirmStart')}</span>
                </button>
              </footer>
              </fieldset>
            </form>
          ) : (
            <div className="plan-modal__form" data-testid="start-work-result">
              <div className="plan-alert plan-alert--notice">
                {t('pm.startWork.startedNotice', { title: result.taskWorkspace.title })}
              </div>
              <div className="plan-preview-box">
                <div className="plan-preview-box__label">{t('pm.startWork.draftHeading')}</div>
                <pre className="plan-preview-box__pre">{result.composerDraft}</pre>
              </div>
              <footer className="plan-modal__footer">
                <button
                  type="button"
                  className="button button--small button--ghost"
                  onClick={() => void handleCopyDraft()}
                  data-testid="start-work-copy-draft-btn"
                >
                  {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                  <span>{copied ? t('pm.startWork.copied') : t('pm.startWork.copyDraft')}</span>
                </button>
                <button
                  type="button"
                  className="button button--small button--accent"
                  onClick={onClose}
                >
                  {t('pm.detail.close')}
                </button>
              </footer>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
