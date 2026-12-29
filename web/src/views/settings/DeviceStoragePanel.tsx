import * as React from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Archive,
  HardDrive,
  Lock,
  RefreshCw,
  Sparkles,
  Trash2,
} from 'lucide-react';
import {
  api,
  ApiError,
  type DeviceStorageReport,
  type Host,
  type StoragePolicyAction,
  type StoragePolicyAgent,
  type StoragePolicyPreview,
  type StorageCategoryEntry,
} from '../../lib/api';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';
import type { MessageKey } from '../../i18n/types';

export interface DeviceStoragePanelProps {
  hosts: Host[];
  initialReport?: DeviceStorageReport | null;
  autoLoad?: boolean;
}

export function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

function errMsg(error: unknown, fallback: string): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

export function DeviceStoragePanel({
  hosts,
  initialReport = null,
  autoLoad = true,
}: DeviceStoragePanelProps) {
  const { t } = useT();
  const eligibleHosts = useMemo(
    () => hosts.filter((h) => h.enabled !== false && (h.kind === 'local' || h.kind === 'ssh')),
    [hosts],
  );
  const [selectedHostId, setSelectedHostId] = useState<string>(() => eligibleHosts[0]?.id ?? '');
  const [report, setReport] = useState<DeviceStorageReport | null>(initialReport);
  const [loading, setLoading] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [policyAgent, setPolicyAgent] = useState<StoragePolicyAgent>('codex');
  const [policyAction, setPolicyAction] = useState<StoragePolicyAction>('archive');
  const [retainDays, setRetainDays] = useState(30);
  const [maxHistory, setMaxHistory] = useState(50);
  const [policyPreview, setPolicyPreview] = useState<StoragePolicyPreview | null>(null);
  const [policyBusy, setPolicyBusy] = useState(false);
  const [policyConfirm, setPolicyConfirm] = useState(false);
  const [policyDoubleConfirm, setPolicyDoubleConfirm] = useState(false);
  const pollAttemptsRef = React.useRef(0);

  useEffect(() => {
    if (!selectedHostId && eligibleHosts.length > 0) {
      setSelectedHostId(eligibleHosts[0]!.id);
    }
  }, [eligibleHosts, selectedHostId]);

  const loadStorage = useCallback(async (hostId: string, refresh = false, silent = false) => {
    if (!hostId) return;
    if (!silent) {
      setLoading(true);
      setError('');
      setNotice('');
      setConfirmOpen(false);
      setPolicyPreview(null);
      setPolicyConfirm(false);
      pollAttemptsRef.current = 0;
    }
    try {
      const data = await api.hostStorage(hostId, refresh);
      setReport(data);
      if (!silent) setSelectedIds([]);
    } catch (cause) {
      if (!silent) {
        setReport(null);
        setError(errMsg(cause, t('settings.storage.error.load')));
      }
    } finally {
      if (!silent) setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (!autoLoad || initialReport !== null || !selectedHostId) return;
    void loadStorage(selectedHostId, false);
  }, [autoLoad, initialReport, selectedHostId, loadStorage]);

  useEffect(() => {
    if (!autoLoad || !selectedHostId || !report?.refreshing || pollAttemptsRef.current >= 20) return;
    const timer = window.setTimeout(() => {
      pollAttemptsRef.current += 1;
      void loadStorage(selectedHostId, false, true);
    }, 1_500);
    return () => window.clearTimeout(timer);
  }, [autoLoad, selectedHostId, report?.refreshing, report?.scannedAt, loadStorage]);

  const toggleCategory = (cat: StorageCategoryEntry) => {
    if (!cat.cleanable) return;
    setConfirmOpen(false);
    setSelectedIds((prev) =>
      prev.includes(cat.id) ? prev.filter((id) => id !== cat.id) : [...prev, cat.id],
    );
  };

  const selectedBytes = useMemo(() => {
    if (!report || selectedIds.length === 0) return 0;
    let sum = 0;
    for (const agent of report.agents) {
      for (const cat of agent.categories) {
        if (selectedIds.includes(cat.id)) sum += cat.bytes;
      }
    }
    return sum;
  }, [report, selectedIds]);

  const handleCleanup = async () => {
    if (!selectedHostId || selectedIds.length === 0) return;
    setCleaning(true);
    setError('');
    setNotice('');
    try {
      const res = await api.cleanupHostStorage(selectedHostId, selectedIds);
      setConfirmOpen(false);
      setSelectedIds([]);
      setNotice(
        t('settings.storage.cleanupDone', {
          size: formatStorageBytes(res.freedBytes),
          files: res.removedFiles,
        }),
      );
      await loadStorage(selectedHostId, true);
    } catch (cause) {
      setError(errMsg(cause, t('settings.storage.error.cleanup')));
    } finally {
      setCleaning(false);
    }
  };

  const isDestructiveAction =
    policyAction === 'delete-archived' || policyAction === 'delete-brain-artifacts';

  const handlePolicyPreview = async () => {
    if (!selectedHostId) return;
    setPolicyBusy(true);
    setPolicyConfirm(false);
    setPolicyDoubleConfirm(false);
    setError('');
    setNotice('');
    try {
      const preview = await api.previewHostStoragePolicy(selectedHostId, {
        agent: policyAgent,
        retainDays,
        maxHistory,
        action: policyAction,
      });
      setPolicyPreview(preview);
      if (!preview.supported) {
        setError(
          t('settings.storage.policy.unsupported', {
            reason: preview.reason ?? 'unknown',
          }),
        );
      }
    } catch (cause) {
      setPolicyPreview(null);
      setError(errMsg(cause, t('settings.storage.policy.errorPreview')));
    } finally {
      setPolicyBusy(false);
    }
  };

  const handlePolicyExecute = async () => {
    if (!selectedHostId || !policyPreview?.supported) return;
    const destructive =
      policyPreview.action === 'delete-archived' ||
      policyPreview.action === 'delete-brain-artifacts';
    if (destructive && !policyDoubleConfirm) return;
    setPolicyBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await api.executeHostStoragePolicy(
        selectedHostId,
        {
          agent: policyPreview.agent,
          retainDays: policyPreview.retainDays,
          maxHistory: policyPreview.maxHistory,
          action: policyPreview.action,
        },
        destructive ? { doubleConfirmed: true } : undefined,
      );
      setReport(result.report);
      setPolicyPreview(null);
      setPolicyConfirm(false);
      setPolicyDoubleConfirm(false);
      const baseNotice = destructive
        ? t('settings.storage.policy.executedDelete', {
            files: result.deletedFiles,
            size: formatStorageBytes(result.deletedBytes),
          })
        : t('settings.storage.policy.executed', {
            files: result.archivedFiles,
            size: formatStorageBytes(result.archivedBytes),
          });
      setNotice(
        result.skippedProtected > 0
          ? `${baseNotice} ${t('settings.storage.policy.skippedProtected', { count: result.skippedProtected })}`
          : baseNotice,
      );
    } catch (cause) {
      setError(
        errMsg(
          cause,
          t(destructive ? 'settings.storage.policy.errorDelete' : 'settings.storage.policy.errorExecute'),
        ),
      );
    } finally {
      setPolicyBusy(false);
    }
  };

  const labelFor = (key: string): string => t(key as MessageKey);

  return (
    <section className="settings-section" data-settings-section="device-storage">
      <div className="settings-section-head">
        <HardDrive size={14} aria-hidden="true" />
        <h3 className="settings-section-title">{t('settings.storage.heading')}</h3>
      </div>

      <div className="storage-toolbar">
        <select
          aria-label={t('settings.storage.hostLabel')}
          disabled={!eligibleHosts.length}
          value={selectedHostId}
          onChange={(e) => {
            setSelectedHostId(e.target.value);
            setPolicyPreview(null);
            setPolicyConfirm(false);
            void loadStorage(e.target.value, false);
          }}
        >
          {!eligibleHosts.length && <option value="">{t('settings.hosts.empty')}</option>}
          {eligibleHosts.map((host) => (
            <option key={host.id} value={host.id}>
              {host.name} ({host.kind})
            </option>
          ))}
        </select>

        <button
          type="button"
          className="button button--ghost button--small"
          disabled={loading || !selectedHostId}
          onClick={() => void loadStorage(selectedHostId, true)}
        >
          {loading ? <Spinner size={12} /> : <RefreshCw size={12} aria-hidden="true" />}
          <span>{t('settings.storage.refresh')}</span>
        </button>

        {report ? (
          <span className="storage-agent-card__path">
            {t('settings.storage.methodLabel', { method: report.scanMethod })}
          </span>
        ) : null}
        {report?.refreshing ? (
          <span className="chip" data-testid="storage-refreshing-badge">
            <Spinner size={10} />
            <span>{t('settings.storage.refreshingBadge')}</span>
          </span>
        ) : report?.stale ? (
          <span className="chip" data-testid="storage-stale-badge">
            {t('settings.storage.staleBadge')}
          </span>
        ) : null}
      </div>

      <div className="storage-policy">
        <div className="storage-policy__head">
          <Archive size={13} aria-hidden="true" />
          <span>{t('settings.storage.policy.title')}</span>
        </div>
        <p className="storage-policy__hint">
          {t(
            policyAction === 'delete-archived'
              ? 'settings.storage.policy.deleteHint'
              : policyAction === 'delete-brain-artifacts'
                ? 'settings.storage.policy.brainHint'
                : 'settings.storage.policy.hint',
          )}
        </p>
        <div className="storage-policy__controls">
          <label>
            <span>{t('settings.storage.policy.action')}</span>
            <select
              data-testid="storage-policy-action"
              value={policyAction}
              onChange={(e) => {
                const nextAction = e.target.value as StoragePolicyAction;
                setPolicyAction(nextAction);
                if (nextAction === 'delete-brain-artifacts') setPolicyAgent('agy');
                setPolicyPreview(null);
                setPolicyConfirm(false);
                setPolicyDoubleConfirm(false);
              }}
            >
              <option value="archive">{t('settings.storage.policy.actionArchive')}</option>
              <option value="delete-archived">{t('settings.storage.policy.actionDeleteArchived')}</option>
              <option value="delete-brain-artifacts">{t('settings.storage.policy.actionDeleteBrainArtifacts')}</option>
            </select>
          </label>
          <label>
            <span>{t('settings.storage.policy.agent')}</span>
            <select
              value={policyAgent}
              onChange={(e) => {
                setPolicyAgent(e.target.value as StoragePolicyAgent);
                setPolicyPreview(null);
                setPolicyConfirm(false);
                setPolicyDoubleConfirm(false);
              }}
            >
              <option value="codex">Codex</option>
              <option value="claude">Claude Code</option>
              <option value="agy">AGY</option>
            </select>
          </label>
          <label>
            <span>{t('settings.storage.policy.retainDays')}</span>
            <input
              type="number"
              min={0}
              max={3650}
              value={retainDays}
              onChange={(e) => {
                setRetainDays(Math.max(0, Math.min(3650, Number(e.target.value) || 0)));
                setPolicyPreview(null);
                setPolicyConfirm(false);
              }}
            />
          </label>
          <label>
            <span>{t('settings.storage.policy.maxHistory')}</span>
            <input
              type="number"
              min={0}
              max={100000}
              value={maxHistory}
              onChange={(e) => {
                setMaxHistory(Math.max(0, Math.min(100000, Number(e.target.value) || 0)));
                setPolicyPreview(null);
                setPolicyConfirm(false);
              }}
            />
          </label>
          <button
            type="button"
            className="button button--small button--ghost"
            disabled={policyBusy || !selectedHostId}
            onClick={() => void handlePolicyPreview()}
          >
            {policyBusy ? <Spinner size={12} /> : <Archive size={12} aria-hidden="true" />}
            <span>{t('settings.storage.policy.preview')}</span>
          </button>
        </div>

        {policyPreview?.supported ? (
          <div className="storage-policy__preview" data-testid="storage-policy-preview">
            <div className="storage-policy__summary">
              <span>{t('settings.storage.policy.root', { path: policyPreview.root ?? '—' })}</span>
              <strong>
                {t(
                  policyPreview.action === 'archive'
                    ? 'settings.storage.policy.summary'
                    : 'settings.storage.policy.summaryDelete',
                  {
                    total: policyPreview.totalFiles,
                    keep: policyPreview.keepFiles,
                    archive: policyPreview.archiveFiles,
                    size: formatStorageBytes(policyPreview.archiveBytes),
                  },
                )}
              </strong>
            </div>
            {policyPreview.excludedActive > 0 || policyPreview.excludedRecent > 0 ? (
              <p className="storage-policy__held">
                {t('settings.storage.policy.held', {
                  active: policyPreview.excludedActive,
                  recent: policyPreview.excludedRecent,
                })}
              </p>
            ) : null}
            {policyPreview.files.length > 0 ? (
              <ul className="storage-policy__files">
                {policyPreview.files.slice(0, 12).map((file) => (
                  <li key={file.relativePath}>
                    <code>{file.relativePath}</code>
                    <span>{formatStorageBytes(file.bytes)}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="git-wt-empty">{t('settings.storage.policy.nothing')}</p>
            )}
            {policyPreview.archiveFiles > 0 ? (
              <div className="storage-policy__actions">
                {!policyConfirm ? (
                  <button
                    type="button"
                    className={`button button--small ${isDestructiveAction ? 'button--danger' : 'button--accent'}`}
                    onClick={() => setPolicyConfirm(true)}
                  >
                    {isDestructiveAction ? <Trash2 size={12} aria-hidden="true" /> : <Archive size={12} aria-hidden="true" />}
                    <span>
                      {t(
                        policyPreview.action === 'archive'
                          ? 'settings.storage.policy.execute'
                          : 'settings.storage.policy.executeDelete',
                      )}
                    </span>
                  </button>
                ) : (
                  <>
                    {policyPreview.action !== 'archive' ? (
                      <label className="storage-policy__double-confirm">
                        <input
                          type="checkbox"
                          data-testid="storage-policy-double-confirm"
                          checked={policyDoubleConfirm}
                          onChange={(e) => setPolicyDoubleConfirm(e.target.checked)}
                        />
                        <span>
                          {t(
                            policyPreview.action === 'delete-brain-artifacts'
                              ? 'settings.storage.policy.doubleConfirmBrainLabel'
                              : 'settings.storage.policy.doubleConfirmLabel',
                          )}
                        </span>
                      </label>
                    ) : null}
                    <button
                      type="button"
                      className={`button button--small ${policyPreview.action === 'archive' ? 'button--accent' : 'button--danger'}`}
                      disabled={policyBusy || (policyPreview.action !== 'archive' && !policyDoubleConfirm)}
                      data-testid="storage-policy-confirm-btn"
                      onClick={() => void handlePolicyExecute()}
                    >
                      {(() => {
                        if (policyBusy) return <Spinner size={12} />;
                        if (policyPreview.action === 'archive') return <Archive size={12} aria-hidden="true" />;
                        return <Trash2 size={12} aria-hidden="true" />;
                      })()}
                      <span>
                        {t(
                          policyPreview.action === 'archive'
                            ? 'settings.storage.policy.confirm'
                            : 'settings.storage.policy.confirmDelete',
                        )}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="button button--ghost button--small"
                      onClick={() => {
                        setPolicyConfirm(false);
                        setPolicyDoubleConfirm(false);
                      }}
                    >
                      {t('common.action.cancel')}
                    </button>
                  </>
                )}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {error ? <div className="git-wt-error" role="alert">{error}</div> : null}
      {notice ? <div className="git-wt-notice" role="status">{notice}</div> : null}

      {loading && !report ? (
        <div className="schedules-loading">
          <Spinner size={14} />
          <span>{t('settings.storage.loading')}</span>
        </div>
      ) : !report ? (
        <p className="git-wt-empty">{t('settings.storage.empty')}</p>
      ) : (
        <>
          <div className="storage-summary-grid">
            <div className="storage-summary-card">
              <span>{t('settings.storage.totalUsed')}</span>
              <strong>{formatStorageBytes(report.totalBytes)}</strong>
            </div>
            <div className="storage-summary-card storage-summary-card--reclaim">
              <span>{t('settings.storage.reclaimable')}</span>
              <strong>{formatStorageBytes(report.reclaimableBytes)}</strong>
            </div>
            <div className="storage-summary-card">
              <span>{t('settings.storage.protected')}</span>
              <strong>{formatStorageBytes(report.protectedBytes)}</strong>
            </div>
          </div>

          {report.totalBytes > 0 ? (
            <div className="storage-bar" aria-hidden="true">
              {report.agents
                .filter((a) => a.totalBytes > 0)
                .map((agent) => {
                  const pct = Math.max(2, Math.round((agent.totalBytes / report.totalBytes) * 100));
                  return (
                    <div
                      key={agent.agent}
                      className={`storage-bar__seg storage-bar__seg--${agent.agent}`}
                      style={{ flexBasis: `${pct}%`, flexGrow: agent.totalBytes }}
                      title={`${agent.agent}: ${formatStorageBytes(agent.totalBytes)}`}
                    />
                  );
                })}
            </div>
          ) : null}

          {selectedIds.length > 0 ? (
            <div className="storage-cleanup-bar">
              <span>
                {t('settings.storage.cleanupSelected', {
                  count: selectedIds.length,
                  size: formatStorageBytes(selectedBytes),
                })}
              </span>
              <div className="git-wt-row__actions">
                {!confirmOpen ? (
                  <button
                    type="button"
                    className="button button--accent button--small"
                    onClick={() => setConfirmOpen(true)}
                  >
                    <Trash2 size={12} aria-hidden="true" />
                    <span>{t('settings.storage.cleanupRun')}</span>
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="button button--accent button--small"
                      disabled={cleaning}
                      onClick={() => void handleCleanup()}
                    >
                      {cleaning ? <Spinner size={12} /> : <Trash2 size={12} aria-hidden="true" />}
                      <span>{t('settings.storage.cleanupConfirm')}</span>
                    </button>
                    <button
                      type="button"
                      className="button button--ghost button--small"
                      onClick={() => setConfirmOpen(false)}
                    >
                      {t('common.action.cancel')}
                    </button>
                  </>
                )}
              </div>
            </div>
          ) : null}

          <div className="storage-agent-list">
            {report.agents.map((bucket) => (
              <article
                key={bucket.agent}
                className="storage-agent-card"
                data-storage-agent={bucket.agent}
              >
                <div className="storage-agent-card__head">
                  <div className="storage-agent-card__title">
                    <span className={`provider-pill provider-pill--${bucket.agent === 'claude' ? 'claude-code' : bucket.agent}`}>
                      {bucket.agent}
                    </span>
                    <strong>{formatStorageBytes(bucket.totalBytes)}</strong>
                    <span
                      className={`storage-path-status storage-path-status--${
                        bucket.pathStatus ?? (bucket.exists ? 'observed' : 'not_found')
                      }`}
                    >
                      {t(
                        (bucket.pathStatus ?? (bucket.exists ? 'observed' : 'not_found')) === 'observed'
                          ? 'settings.storage.pathObserved'
                          : bucket.pathStatus === 'permission_denied'
                            ? 'settings.storage.pathPermissionDenied'
                            : 'settings.storage.pathNotFound',
                      )}
                    </span>
                    <span className="storage-agent-card__path">
                      {t('settings.storage.filesCount', { count: bucket.fileCount })}
                    </span>
                  </div>
                  <code className="storage-agent-card__path">
                    {(bucket.observedPaths ?? []).length > 0
                      ? (bucket.observedPaths ?? []).join(' · ')
                      : bucket.rootPath}
                  </code>
                </div>

                <div className="storage-agent-card__cats">
                  {bucket.categories.map((cat) => {
                    const checked = selectedIds.includes(cat.id);
                    return (
                      <div key={cat.id} className="storage-cat-row" data-storage-category={cat.id}>
                        <div className="storage-cat-row__left">
                          {cat.cleanable ? (
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={cat.bytes === 0}
                              aria-label={labelFor(cat.labelKey)}
                              onChange={() => toggleCategory(cat)}
                            />
                          ) : (
                            <Lock size={12} aria-hidden="true" />
                          )}
                          <span>{labelFor(cat.labelKey)}</span>
                        </div>
                        <div className="storage-cat-row__right">
                          {cat.cleanable ? (
                            <span className="storage-badge storage-badge--cleanable">
                              <Sparkles size={10} aria-hidden="true" />
                              <span>{t('settings.storage.badgeCleanable')}</span>
                            </span>
                          ) : (
                            <span className="storage-badge storage-badge--protected">
                              <Lock size={10} aria-hidden="true" />
                              <span>{t('settings.storage.badgeProtected')}</span>
                            </span>
                          )}
                          <strong>{formatStorageBytes(cat.bytes)}</strong>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </article>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
