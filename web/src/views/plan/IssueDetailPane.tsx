import * as React from 'react';
import { useEffect, useMemo, useState } from 'react';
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

export interface IssueDetailPaneProps {
  projectId: string;
  workItemRef: string;
  initialItem?: WorkItem | null;
  initialBindings?: readonly WorkItemBinding[];
  onClose: () => void;
  onUpdated?: (item: WorkItem) => void;
  onStartWork?: (projectId: string, item: WorkItem) => void;
}

const STATUSES: readonly WorkItemStatus[] = [
  'backlog',
  'ready',
  'in_progress',
  'review',
  'blocked',
  'done',
];

function errMsg(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

export function IssueDetailPane({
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

  const [receiptOpen, setReceiptOpen] = useState(false);
  const [receiptStatus, setReceiptStatus] = useState<DeliveryReceiptDraft['status']>('done');
  const [receiptChecksRaw, setReceiptChecksRaw] = useState('');
  const [receiptBranch, setReceiptBranch] = useState('');
  const [receiptFilesRaw, setReceiptFilesRaw] = useState('');
  const [receiptSummary, setReceiptSummary] = useState('');

  useEffect(() => {
    setItem(initialItem);
  }, [initialItem]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  useEffect(() => {
    if (!projectId || !workItemRef) return;
    let active = true;
    if (!initialItem) setLoading(true);
    setError('');
    void api
      .getPmItem(projectId, workItemRef)
      .then((res) => {
        if (!active) return;
        setItem(res.item);
        setBindings(res.bindings);
        const firstBranch = res.bindings.find((b) => Boolean(b.branch))?.branch;
        if (firstBranch) setReceiptBranch((prev) => prev || firstBranch);
      })
      .catch((cause) => {
        if (active && !initialItem) {
          setError(errMsg(cause, t('pm.error.load')));
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [initialItem, projectId, t, workItemRef]);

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
    if (!item || saving) return;
    setSaving(true);
    setError('');
    try {
      const res = await api.updatePmItem(projectId, item.ref, { status });
      setItem(res.item);
      onUpdated?.(res.item);
    } catch (cause) {
      setError(errMsg(cause, t('pm.error.save')));
    } finally {
      setSaving(false);
    }
  };

  const handleToggleDod = async (index: number, checked: boolean) => {
    if (!item || saving) return;
    setSaving(true);
    setError('');
    try {
      const res = await api.updatePmItem(projectId, item.ref, {
        dodIndex: index,
        dodChecked: checked,
      });
      setItem(res.item);
      onUpdated?.(res.item);
    } catch (cause) {
      setError(errMsg(cause, t('pm.error.save')));
    } finally {
      setSaving(false);
    }
  };

  const handleSubmitReceipt = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!item || !receiptPreview || saving) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const res = await api.appendPmComment(projectId, item.ref, receiptPreview);
      setItem(res.item);
      onUpdated?.(res.item);
      setReceiptSummary('');
      setReceiptChecksRaw('');
      setReceiptFilesRaw('');
      setNotice(t('pm.detail.receiptSaved'));
      setReceiptOpen(false);
    } catch (cause) {
      setError(errMsg(cause, t('pm.error.save')));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="plan-detail-backdrop"
      data-testid="issue-detail-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <aside
        className="plan-detail-pane"
        role="dialog"
        aria-modal="false"
        aria-labelledby="issue-detail-title"
        data-testid="issue-detail-pane"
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
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </header>

        <div className="plan-detail-pane__body">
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
                    disabled={saving}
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

              <section className="plan-detail-section">
                <div className="plan-detail-section__head">
                  <h3>{t('pm.detail.ownerFiles')}</h3>
                  {onStartWork ? (
                    <button
                      type="button"
                      className="button button--small button--accent"
                      onClick={() => onStartWork(projectId, item)}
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
                        disabled={saving}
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
                        disabled={!receiptPreview || saving}
                        data-testid="detail-receipt-submit-btn"
                      >
                        {saving ? <Spinner size={12} /> : <Send size={12} aria-hidden="true" />}
                        <span>{t('pm.detail.receiptSubmit')}</span>
                      </button>
                    </div>
                  </form>
                ) : null}
              </section>
            </>
          ) : null}
        </div>
      </aside>
    </div>
  );
}
