import * as React from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { HardDrive, Lock, RefreshCw, Sparkles, Trash2 } from 'lucide-react';
import {
  api,
  ApiError,
  type DeviceStorageReport,
  type Host,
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

  useEffect(() => {
    if (!selectedHostId && eligibleHosts.length > 0) {
      setSelectedHostId(eligibleHosts[0]!.id);
    }
  }, [eligibleHosts, selectedHostId]);

  const loadStorage = useCallback(async (hostId: string, refresh = false) => {
    if (!hostId) return;
    setLoading(true);
    setError('');
    setNotice('');
    setConfirmOpen(false);
    try {
      const data = await api.hostStorage(hostId, refresh);
      setReport(data);
      setSelectedIds([]);
    } catch (cause) {
      setReport(null);
      setError(errMsg(cause, t('settings.storage.error.load')));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (!autoLoad || initialReport !== null || !selectedHostId) return;
    void loadStorage(selectedHostId, false);
  }, [autoLoad, initialReport, selectedHostId, loadStorage]);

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
          value={selectedHostId}
          onChange={(e) => {
            setSelectedHostId(e.target.value);
            void loadStorage(e.target.value, false);
          }}
        >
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
                    <span className="storage-agent-card__path">
                      {t('settings.storage.filesCount', { count: bucket.fileCount })}
                    </span>
                  </div>
                  <code className="storage-agent-card__path">{bucket.rootPath}</code>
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
