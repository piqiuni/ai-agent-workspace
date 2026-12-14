import * as React from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckSquare,
  FileCode2,
  GitBranch,
  Layers,
  Play,
  Send,
  Square,
  X,
} from 'lucide-react';
import {
  api,
  ApiError,
  type WorkItem,
  type WorkItemBinding,
  type WorkItemStatus,
} from '../../lib/api';
import { Markdown } from '../../lib/markdown';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import '../../i18n/pmCatalogs';
import {
  formatDeliveryReceiptComment,
  type DeliveryReceiptDraft,
} from './issueDraftParser';
import { WorkItemEditor } from './WorkItemEditor';
import { RunHistory } from './RunHistory';
import { itemDraft, draftPatch, type WorkItemDraft } from './workItemEdit';
const ProjectExtensions = React.lazy(() => import('./projectExtensions/ProjectExtensions'));

export interface IssueDetailPaneProps {
  userId?: string;
  projectId: string;
  workItemRef: string;
  initialItem?: WorkItem | null;
  initialBindings?: readonly WorkItemBinding[];
  onClose: () => void;
  onUpdated?: (item: WorkItem) => void;
  onStartWork?: (projectId: string, item: WorkItem, tracker: string) => void;
}

const STATUSES: readonly WorkItemStatus[] = [
  'backlog',
  'ready',
  'in_progress',
  'review',
  'blocked',
  'done',
  'inbox',
  'cancelled',
];

function errMsg(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

export function IssueDetailPane({
  userId = '',
  projectId,
  workItemRef,
  initialItem = null,
  initialBindings = [],
  onClose,
  onUpdated,
  onStartWork,
}: IssueDetailPaneProps) {
  const { t } = useT();
  const [item, setItem] = useState<WorkItem | null>(initialItem);
  const [bindings, setBindings] = useState<readonly WorkItemBinding[]>(initialBindings);
  const [loading, setLoading] = useState(!initialItem);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [draft, setDraft] = useState<WorkItemDraft | null>(initialItem ? itemDraft(initialItem) : null);
  const [base, setBase] = useState<WorkItem | null>(initialItem);
  const [current, setCurrent] = useState<WorkItem | null>(null);
  const [unknown, setUnknown] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const paneRef = useRef<HTMLElement>(null);
  const writing = useRef(false);
  const [tracker, setTracker] = useState('');
  const draftKey = `pm-detail:${JSON.stringify([userId, projectId, tracker, workItemRef])}`;
  const dirty = Boolean(draft && base && JSON.stringify(draft) !== JSON.stringify(itemDraft(base)));
  const requestClose = () => {
    if (saving || writing.current) return;
    if (dirty || receiptDirty || unknown) setDiscard(true);
    else onClose();
  };

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    paneRef.current?.focus();
    return () => { if (previous?.isConnected) previous.focus(); };
  }, []);

  const [receiptOpen, setReceiptOpen] = useState(false);
  const [receiptStatus, setReceiptStatus] = useState<DeliveryReceiptDraft['status']>('done');
  const [receiptChecksRaw, setReceiptChecksRaw] = useState('');
  const [receiptBranch, setReceiptBranch] = useState('');
  const [receiptFilesRaw, setReceiptFilesRaw] = useState('');
  const [receiptSummary, setReceiptSummary] = useState('');
  const receiptDirty = Boolean(receiptSummary || receiptChecksRaw || receiptFilesRaw || receiptBranch || receiptStatus !== 'done');
  const markPending = () => {
    try {
      sessionStorage.setItem(draftKey, JSON.stringify({ draft, base, unknown: true,
        receipt: { status: receiptStatus, checks: receiptChecksRaw, branch: receiptBranch, files: receiptFilesRaw, summary: receiptSummary } }));
      return true;
    } catch {
      setUnknown(true); setError(t('pm.edit.unknown'));
      return false;
    }
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') requestClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, dirty, receiptDirty, unknown, saving]);

  useEffect(() => {
    if (!projectId || !workItemRef) return;
    let active = true;
    if (!initialItem) setLoading(true);
    setError('');
    setLoadFailed(false);
    void Promise.all([api.getPmItem(projectId, workItemRef), api.pmConfig(projectId)])
      .then(([res, configuration]) => {
        if (!active) return;
        setItem(res.item);
        setBase(res.item); setDraft(itemDraft(res.item));
        const source = configuration.config.mode === 'markdown' ? 'markdown' : `github:${configuration.config.githubRepo}`;
        setTracker(source);
        try {
          const saved = sessionStorage.getItem(`pm-detail:${JSON.stringify([userId, projectId, source, workItemRef])}`);
          if (saved) {
            const restored = JSON.parse(saved) as { draft?: WorkItemDraft; base?: WorkItem; unknown?: boolean;
              receipt?: { status: DeliveryReceiptDraft['status']; checks: string; branch: string; files: string; summary: string } };
            if (!restored || !restored.draft || !restored.base || restored.base.ref !== workItemRef ||
                !['title', 'body', 'dod', 'dependsOn', 'startDate', 'dueDate'].every(field =>
                  typeof restored.draft?.[field as keyof WorkItemDraft] === 'string') ||
                (restored.receipt && (!['done', 'review', 'blocked'].includes(restored.receipt.status) ||
                  !['checks', 'branch', 'files', 'summary'].every(field =>
                    typeof restored.receipt?.[field as 'checks'] === 'string')))) throw new Error('Invalid saved draft');
            {
              setDraft(restored.draft); setBase(restored.base); setUnknown(Boolean(restored.unknown));
              if (restored.receipt) {
                setReceiptStatus(restored.receipt.status); setReceiptChecksRaw(restored.receipt.checks);
                setReceiptBranch(restored.receipt.branch); setReceiptFilesRaw(restored.receipt.files);
                setReceiptSummary(restored.receipt.summary);
                setReceiptOpen(Boolean(restored.receipt.summary || restored.receipt.checks || restored.receipt.files));
              }
              if (restored.base.contentDigest !== res.item.contentDigest ||
                  restored.base.updatedAt !== res.item.updatedAt) setCurrent(res.item);
            }
          }
        } catch { setUnknown(true); setLoadFailed(true); setError(t('pm.edit.unknown')); }
        setBindings(res.bindings);
      })
      .catch((cause) => {
        if (active) {
          setLoadFailed(true);
          setError(errMsg(cause, t('pm.error.load')));
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [projectId, workItemRef]);

  useEffect(() => {
    if (loading || !tracker || !draft || !base) return;
    try {
      if (dirty || unknown || saving || receiptDirty) {
        sessionStorage.setItem(draftKey, JSON.stringify({ draft, base, unknown: unknown || saving,
          receipt: { status: receiptStatus, checks: receiptChecksRaw, branch: receiptBranch, files: receiptFilesRaw, summary: receiptSummary } }));
      }
      else sessionStorage.removeItem(draftKey);
    } catch { /* Private browsing or quota limits must not discard the active draft. */ }
  }, [draftKey, draft, base, dirty, unknown, loading, saving, receiptSummary, receiptChecksRaw, receiptFilesRaw, receiptStatus, receiptBranch]);

  useEffect(() => {
    const guard = (event: BeforeUnloadEvent) => {
      if (dirty || receiptDirty || unknown || saving) event.preventDefault();
    };
    window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
  }, [dirty, receiptDirty, unknown, saving]);

  const acceptItem = (next: WorkItem) => {
    setItem(next); setBase(next); setDraft(itemDraft(next)); setCurrent(null);
    onUpdated?.(next);
  };
  const assertSource = async () => {
    const { config } = await api.pmConfig(projectId);
    const source = config.mode === 'markdown' ? 'markdown' : `github:${config.githubRepo}`;
    if (!tracker || source !== tracker) {
      setLoadFailed(true);
      throw new Error(t('pm.edit.sourceChanged'));
    }
  };
  const writeError = async (cause: unknown) => {
    setError(errMsg(cause, t('pm.error.save')));
    if (cause instanceof ApiError && cause.code === 'operation_outcome_unknown') setUnknown(true);
    else if (cause instanceof ApiError && cause.status === 409 && item) {
      try { setCurrent((await api.getPmItem(projectId, item.ref)).item); }
      catch (readError) { setError(errMsg(readError, t('pm.error.load'))); }
    } else if (!(cause instanceof ApiError) || cause.status >= 500) setUnknown(true);
  };

  const receiptPreview = useMemo(() => {
    const checks = receiptChecksRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const files = receiptFilesRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!receiptSummary.trim() && checks.length === 0) return '';
    return formatDeliveryReceiptComment({
      status: receiptStatus,
      checks,
      summary: receiptSummary,
      branch: receiptBranch.trim() || undefined,
      files,
    });
  }, [receiptBranch, receiptChecksRaw, receiptFilesRaw, receiptStatus, receiptSummary]);

  const handleStatusChange = async (status: WorkItemStatus) => {
    if (!item || saving || unknown || loadFailed || writing.current) return;
    if (!markPending()) return;
    writing.current = true;
    setSaving(true);
    setError('');
    try {
      await assertSource();
      const res = await api.updatePmItem(projectId, item.ref, { status, expectedDigest: item.contentDigest, expectedUpdatedAt: item.updatedAt });
      acceptItem(res.item);
    } catch (cause) {
      await writeError(cause);
    } finally {
      writing.current = false;
      setSaving(false);
    }
  };

  const handleToggleDod = async (index: number, checked: boolean) => {
    if (!item || saving || unknown || loadFailed || writing.current) return;
    if (!markPending()) return;
    writing.current = true;
    setSaving(true);
    setError('');
    try {
      await assertSource();
      const res = await api.updatePmItem(projectId, item.ref, {
        dodIndex: index,
        dodChecked: checked,
        expectedDigest: item.contentDigest, expectedUpdatedAt: item.updatedAt,
      });
      acceptItem(res.item);
    } catch (cause) {
      await writeError(cause);
    } finally {
      writing.current = false;
      setSaving(false);
    }
  };

  const handleSubmitReceipt = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!item || !item.contentDigest || !receiptPreview || saving || unknown || loadFailed || writing.current) return;
    if (!markPending()) return;
    writing.current = true;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      await assertSource();
      const res = await api.appendPmComment(projectId, item.ref, receiptPreview, {
        expectedDigest: item.contentDigest, expectedUpdatedAt: item.updatedAt,
      });
      acceptItem(res.item);
      setReceiptSummary('');
      setReceiptChecksRaw('');
      setReceiptFilesRaw('');
      setReceiptBranch('');
      setReceiptStatus('done');
      setNotice(t('pm.detail.receiptSaved'));
      setReceiptOpen(false);
    } catch (cause) {
      await writeError(cause);
    } finally {
      writing.current = false;
      setSaving(false);
    }
  };
  const saveDraft = async () => {
    if (!draft || !base || saving || unknown || loadFailed || writing.current) return;
    if (!markPending()) return;
    writing.current = true; setSaving(true); setError('');
    try {
      await assertSource();
      const result = await api.updatePmItem(projectId, base.ref, draftPatch(draft, base));
      setItem(result.item); setBase(result.item); setDraft(itemDraft(result.item)); setCurrent(null);
      onUpdated?.(result.item);
    } catch (cause) {
      setError(errMsg(cause, t('pm.error.save')));
      if (cause instanceof ApiError && cause.code === 'operation_outcome_unknown') setUnknown(true);
      else if (cause instanceof ApiError && cause.status === 409) {
        try { setCurrent((await api.getPmItem(projectId, base.ref)).item); }
        catch (readError) { setError(errMsg(readError, t('pm.error.load'))); }
      } else if (!(cause instanceof ApiError) || cause.status >= 500) setUnknown(true);
    } finally { writing.current = false; setSaving(false); }
  };

  return (
    <div
      className="plan-detail-backdrop"
      data-testid="issue-detail-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) requestClose();
      }}
    >
      <aside
        className="plan-detail-pane"
        role="dialog"
        aria-modal="false"
        aria-labelledby="issue-detail-title"
        data-testid="issue-detail-pane"
        ref={paneRef} tabIndex={-1}
      >
        <header className="plan-detail-pane__head">
          <div className="plan-detail-pane__title-block">
            <span className="plan-detail-pane__ref">{item?.ref ?? workItemRef}</span>
            <h2 id="issue-detail-title">{item?.title ?? t('pm.detail.title')}</h2>
          </div>
          <button
            type="button"
            className="button button--small button--ghost"
            aria-label={t('pm.detail.close')}
            onClick={requestClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </header>

        <div className="plan-detail-pane__body">
          {unknown ? <p role="alert">{t('pm.edit.unknown')}</p> : null}
          {discard ? <div role="alertdialog"><p>{t('pm.edit.discard')}</p>
            <button onClick={() => setDiscard(false)}>{t('pm.edit.keep')}</button>
            <button onClick={() => { if (!unknown) { try { sessionStorage.removeItem(draftKey); } catch {} } onClose(); }}>{t('pm.edit.close')}</button></div> : null}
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

          {loading ? (
            <div className="plan-loading">
              <Spinner size={16} />
              <span>{t('pm.detail.loading')}</span>
            </div>
          ) : item ? (
            <>
              <div className="plan-detail-meta">
                <label className="plan-field">
                  <span>{t('pm.detail.status')}</span>
                  <select
                    value={item.status}
                    disabled={saving || unknown || dirty || loadFailed || loading || Boolean(current)}
                    onChange={(e) => void handleStatusChange(e.target.value as WorkItemStatus)}
                    data-testid="detail-status-select"
                  >
                    {STATUSES.map((status) => (
                      <option key={status} value={status}>
                        {t(`pm.board.col.${status}`)}
                      </option>
                    ))}
                  </select>
                </label>

                <div className="plan-detail-kv">
                  <span>{t('pm.detail.phase')}</span>
                  <strong>{item.phase ?? t('pm.intake.unscheduledPhase')}</strong>
                </div>

                <div className="plan-detail-kv">
                  <span>{t('pm.detail.priority')}</span>
                  <strong>{item.priority.toUpperCase()}</strong>
                </div>
              </div>
              {draft ? <WorkItemEditor draft={draft} current={current} busy={saving || unknown || loading || loadFailed}
                onChange={setDraft} onSave={() => void saveDraft()}
                onRebase={() => { if (current) { setBase(current); setItem(current); setCurrent(null); } }} /> : null}
              <RunHistory projectId={projectId} workItemRef={workItemRef} />

              <section className="plan-detail-section">
                <div className="plan-detail-section__head">
                  <h3>{t('pm.detail.ownerFiles')}</h3>
                  {onStartWork ? (
                    <button
                      type="button"
                      className="button button--small button--accent"
                      onClick={() => { void assertSource().then(() => onStartWork(projectId, item, tracker)).catch(cause => setError(errMsg(cause, t('pm.error.load')))); }}
                      disabled={saving || unknown || dirty || loading || loadFailed || receiptDirty || Boolean(current)}
                      data-testid="detail-start-work-btn"
                    >
                      <Play size={12} aria-hidden="true" />
                      <span>{t('pm.detail.startWorkBtn')}</span>
                    </button>
                  ) : null}
                </div>
                {item.ownerFiles.length > 0 ? (
                  <div className="plan-chip-row">
                    {item.ownerFiles.map((pattern) => (
                      <span key={pattern} className="plan-owner-chip">
                        <FileCode2 size={11} aria-hidden="true" />
                        <code>{pattern}</code>
                      </span>
                    ))}
                  </div>
                ) : (
                  <p className="plan-muted-note">{t('pm.detail.noOwnerFiles')}</p>
                )}
              </section>

              <section className="plan-detail-section" data-testid="detail-dod-section">
                <h3>{t('pm.detail.dodHeading')}</h3>
                {item.dod.length > 0 ? (
                  <div className="plan-detail-dod-list">
                    {item.dod.map((check, idx) => (
                      <button
                        key={`${idx}-${check.text}`}
                        type="button"
                        role="checkbox"
                        aria-checked={check.checked}
                        className={`plan-dod-item${check.checked ? ' plan-dod-item--done' : ''}`}
                        disabled={saving || unknown || dirty || loading || loadFailed || Boolean(current)}
                        onClick={() => void handleToggleDod(idx, !check.checked)}
                      >
                        {check.checked ? (
                          <CheckSquare size={14} aria-hidden="true" />
                        ) : (
                          <Square size={14} aria-hidden="true" />
                        )}
                        <span>{check.text}</span>
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className="plan-muted-note">{t('pm.detail.noDod')}</p>
                )}
              </section>

              <section className="plan-detail-section" data-testid="detail-bindings-section">
                <h3>{t('pm.detail.bindingsHeading')}</h3>
                {bindings.length > 0 || (item.bindings && item.bindings.length > 0) ? (
                  <div className="plan-detail-bindings">
                    {(bindings.length > 0 ? bindings : item.bindings ?? []).map((b) => (
                      <div key={b.id} className="plan-binding-chip">
                        {b.role === 'worktree' ? (
                          <GitBranch size={12} aria-hidden="true" />
                        ) : (
                          <Layers size={12} aria-hidden="true" />
                        )}
                        <span>{b.role}</span>
                        {b.branch ? <code>{b.branch}</code> : null}
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="plan-muted-note">{t('pm.detail.noBindings')}</p>
                )}
              </section>

              {item.body.trim() ? (
                <section className="plan-detail-section plan-detail-markdown">
                  <Markdown source={item.body} />
                </section>
              ) : null}

              <section className="plan-detail-section">
                {!item.contentDigest ? <p role="status">{t('pm.edit.receiptUnsupported')}</p> : null}
                <div className="plan-detail-section__head">
                  <h3>{t('pm.detail.receiptHeading')}</h3>
                  <button
                    type="button"
                    className="button button--small button--ghost"
                    onClick={() => setReceiptOpen((open) => !open)}
                    data-testid="detail-toggle-receipt-btn"
                  >
                    <span>
                      {receiptOpen
                        ? t('pm.detail.receiptHideBtn')
                        : t('pm.detail.receiptOpenBtn')}
                    </span>
                  </button>
                </div>

                {receiptOpen ? (
                  <form
                    className="plan-detail-receipt"
                    onSubmit={(e) => void handleSubmitReceipt(e)}
                    data-testid="detail-receipt-form"
                  >
                    <fieldset disabled={saving || unknown || loadFailed || loading || Boolean(current)} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
                    <label className="plan-field">
                      <span>{t('pm.detail.receiptStatusLabel')}</span>
                      <select
                        value={receiptStatus}
                        onChange={(e) =>
                          setReceiptStatus(e.target.value as DeliveryReceiptDraft['status'])
                        }
                      >
                        <option value="done">{t('pm.detail.receiptStatusDone')}</option>
                        <option value="review">{t('pm.detail.receiptStatusReview')}</option>
                        <option value="blocked">{t('pm.detail.receiptStatusBlocked')}</option>
                      </select>
                    </label>

                    <label className="plan-field">
                      <span>{t('pm.detail.receiptBranchLabel')}</span>
                      <input
                        type="text"
                        placeholder={t('pm.detail.receiptBranchPlaceholder')}
                        value={receiptBranch}
                        onChange={(e) => setReceiptBranch(e.target.value)}
                      />
                    </label>

                    <label className="plan-field">
                      <span>{t('pm.detail.receiptChecksLabel')}</span>
                      <input
                        type="text"
                        placeholder={t('pm.detail.receiptChecksPlaceholder')}
                        value={receiptChecksRaw}
                        onChange={(e) => setReceiptChecksRaw(e.target.value)}
                      />
                    </label>

                    <label className="plan-field">
                      <span>{t('pm.detail.receiptFilesLabel')}</span>
                      <input
                        type="text"
                        placeholder={t('pm.detail.receiptFilesPlaceholder')}
                        value={receiptFilesRaw}
                        onChange={(e) => setReceiptFilesRaw(e.target.value)}
                      />
                    </label>

                    <label className="plan-field">
                      <span>{t('pm.detail.receiptSummaryLabel')}</span>
                      <textarea
                        rows={3}
                        placeholder={t('pm.detail.receiptSummaryPlaceholder')}
                        value={receiptSummary}
                        onChange={(e) => setReceiptSummary(e.target.value)}
                      />
                    </label>

                    {receiptPreview ? (
                      <div className="plan-preview-box">
                        <div className="plan-preview-box__label">
                          {t('pm.detail.receiptPreviewHeading')}
                        </div>
                        <pre className="plan-preview-box__pre">{receiptPreview}</pre>
                      </div>
                    ) : null}

                    <div className="plan-modal__footer">
                      <button
                        type="submit"
                        className="button button--small button--accent"
                        disabled={!item.contentDigest || !receiptPreview || saving || unknown || dirty || loading || loadFailed || Boolean(current)}
                        data-testid="detail-receipt-submit-btn"
                      >
                        {saving ? <Spinner size={12} /> : <Send size={12} aria-hidden="true" />}
                        <span>{t('pm.detail.receiptSubmit')}</span>
                      </button>
                    </div>
                    </fieldset>
                  </form>
                ) : null}
              </section>
            </>
          ) : null}
        </div>
        <React.Suspense fallback={null}>
          <ProjectExtensions key={`${userId}:${projectId}`} userId={userId}
            projectId={projectId} slotOnly slot="task-detail" />
        </React.Suspense>
      </aside>
    </div>
  );
}
