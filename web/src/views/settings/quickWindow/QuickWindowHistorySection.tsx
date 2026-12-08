import * as React from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ExternalLink, FolderInput, History, Search, Trash2 } from 'lucide-react';
import {
  api,
  ApiError,
  type Host,
  type LogicalProject,
  type ProviderId,
  type QuickWindowHistoryItem,
} from '../../../lib/api';
import { quickWindowDesktop } from '../../../lib/quickWindowDesktop';
import { Spinner } from '../../../components/ui';
import { useT } from '../../../i18n/store';
import '../../../i18n/quickWindowCatalogs';

const PROVIDER_LABELS: Record<ProviderId, string> = {
  codex: 'Codex',
  agy: 'AGY',
  'claude-code': 'Claude',
};

export interface QuickWindowHistorySectionProps {
  hosts?: Host[];
  logicalProjects?: LogicalProject[];
  initialHistory?: QuickWindowHistoryItem[];
  autoLoad?: boolean;
}

interface PromoteTargetOption {
  key: string;
  label: string;
  projectId: string | null;
  workspaceId: string | null;
}

function messageOf(error: unknown, fallback: string): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

export function QuickWindowHistorySection({
  hosts = [],
  logicalProjects = [],
  initialHistory,
  autoLoad = true,
}: QuickWindowHistorySectionProps) {
  const { t } = useT();
  const [items, setItems] = useState<QuickWindowHistoryItem[]>(initialHistory ?? []);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [pruning, setPruning] = useState(false);
  const [promoteTargets, setPromoteTargets] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const hostNames = useMemo(() => new Map(hosts.map((host) => [host.id, host.name])), [hosts]);

  const targetOptions = useMemo<PromoteTargetOption[]>(() => {
    const list: PromoteTargetOption[] = [];
    for (const project of logicalProjects) {
      for (const ws of project.workspaces) {
        const hostName = hostNames.get(ws.hostId) ?? ws.hostId;
        list.push({
          key: `${project.id}::${ws.id}`,
          label: `${project.name} · ${ws.cwd} (${hostName})`,
          projectId: project.id,
          workspaceId: ws.id,
        });
      }
      if (project.workspaces.length === 0) {
        list.push({
          key: `${project.id}::`,
          label: project.name,
          projectId: project.id,
          workspaceId: null,
        });
      }
    }
    return list;
  }, [hostNames, logicalProjects]);

  const loadHistory = useCallback(
    async (searchText: string) => {
      setLoading(true);
      setError('');
      try {
        const res = await api.quickWindowHistory(searchText, 100);
        setItems(res.items);
      } catch (cause) {
        setError(messageOf(cause, t('settings.quickWindow.error.load')));
      } finally {
        setLoading(false);
      }
    },
    [t],
  );

  useEffect(() => {
    if (!autoLoad || initialHistory) return;
    void loadHistory(query);
  }, [autoLoad, initialHistory, loadHistory, query]);

  const handlePromote = async (item: QuickWindowHistoryItem) => {
    const selectedKey = promoteTargets[item.identityKey] ?? targetOptions[0]?.key ?? '';
    const option = targetOptions.find((entry) => entry.key === selectedKey) ?? null;
    setBusyKey(item.identityKey);
    setError('');
    setNotice('');
    try {
      await api.promoteQuickWindowHistory(item.identityKey, {
        projectId: option?.projectId ?? null,
        workspaceId: option?.workspaceId ?? null,
      });
      setItems((prev) => prev.filter((entry) => entry.identityKey !== item.identityKey));
      setNotice(t('settings.quickWindow.history.promotedNotice'));
    } catch (cause) {
      setError(messageOf(cause, t('settings.quickWindow.error.save')));
    } finally {
      setBusyKey(null);
    }
  };

  const handleDelete = async (identityKey: string) => {
    setBusyKey(identityKey);
    setError('');
    setNotice('');
    try {
      await api.deleteQuickWindowHistory(identityKey);
      setItems((prev) => prev.filter((entry) => entry.identityKey !== identityKey));
    } catch (cause) {
      setError(messageOf(cause, t('settings.quickWindow.error.save')));
    } finally {
      setBusyKey(null);
    }
  };

  const handlePrune = async (olderThanDays?: number) => {
    setPruning(true);
    setError('');
    setNotice('');
    try {
      const res = await api.pruneQuickWindowHistory(olderThanDays);
      setNotice(t('settings.quickWindow.history.prunedNotice', { count: res.deletedCount }));
      await loadHistory(query);
    } catch (cause) {
      setError(messageOf(cause, t('settings.quickWindow.error.save')));
    } finally {
      setPruning(false);
    }
  };

  return (
    <section
      className="settings-section qw-settings-card"
      data-settings-section="quick-window-history"
    >
      <div className="settings-section-head">
        <History size={14} aria-hidden="true" />
        <h3 className="settings-section-title">{t('settings.quickWindow.section.history')}</h3>
        <span className="settings-section-count">
          {t('settings.quickWindow.history.count', { count: items.length })}
        </span>
      </div>

      <div className="qw-history-toolbar">
        <label className="qw-history-search">
          <Search size={13} aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            aria-label={t('settings.quickWindow.history.searchPlaceholder')}
            placeholder={t('settings.quickWindow.history.searchPlaceholder')}
          />
        </label>
        <div className="qw-history-bulk">
          <button
            type="button"
            className="button button--small button--ghost"
            disabled={pruning || items.length === 0}
            onClick={() => void handlePrune(7)}
          >
            {t('settings.quickWindow.history.prune7d')}
          </button>
          <button
            type="button"
            className="button button--small button--danger"
            disabled={pruning || items.length === 0}
            onClick={() => void handlePrune(undefined)}
          >
            <Trash2 size={12} aria-hidden="true" />
            {t('settings.quickWindow.history.clearAll')}
          </button>
        </div>
      </div>

      {error ? (
        <div className="git-wt-error" role="alert">
          {error}
        </div>
      ) : null}
      {notice ? (
        <div className="git-wt-notice" role="status">
          {notice}
        </div>
      ) : null}

      {loading ? (
        <div className="settings-loading">
          <Spinner size={14} />
        </div>
      ) : items.length === 0 ? (
        <div className="qw-history-empty">{t('settings.quickWindow.history.empty')}</div>
      ) : (
        <div className="qw-history-list">
          {items.map((item) => {
            const busy = busyKey === item.identityKey;
            const selectedKey = promoteTargets[item.identityKey] ?? targetOptions[0]?.key ?? '';
            return (
              <div className="qw-history-item" key={item.identityKey}>
                <div className="qw-history-item__main">
                  <div className="qw-history-item__title-row">
                    <strong>{item.title || t('dialog.quick.untitled')}</strong>
                    <span className="qw-history-item__meta">
                      {item.hostName || hostNames.get(item.hostId) || item.hostId} ·{' '}
                      {PROVIDER_LABELS[item.provider]}
                    </span>
                  </div>
                  {item.preview ? (
                    <p className="qw-history-item__preview">{item.preview}</p>
                  ) : null}
                </div>
                <div className="qw-history-item__actions">
                  {targetOptions.length > 0 ? (
                    <select
                      className="qw-history-item__select"
                      aria-label={t('settings.quickWindow.history.promoteTarget')}
                      value={selectedKey}
                      onChange={(event) =>
                        setPromoteTargets((prev) => ({
                          ...prev,
                          [item.identityKey]: event.target.value,
                        }))
                      }
                    >
                      {targetOptions.map((opt) => (
                        <option key={opt.key} value={opt.key}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  ) : null}
                  <button
                    type="button"
                    className="button button--small button--ghost"
                    disabled={busy}
                    onClick={() => void handlePromote(item)}
                  >
                    <FolderInput size={12} aria-hidden="true" />
                    {busy
                      ? t('settings.quickWindow.history.promoting')
                      : t('settings.quickWindow.history.promoteBtn')}
                  </button>
                  <button
                    type="button"
                    className="button button--small button--ghost"
                    onClick={() => void quickWindowDesktop.openInMainWindow(item.hostId, item.sessionId)}
                  >
                    <ExternalLink size={12} aria-hidden="true" />
                    {t('settings.quickWindow.history.openMain')}
                  </button>
                  <button
                    type="button"
                    className="button button--small button--danger"
                    disabled={busy}
                    onClick={() => void handleDelete(item.identityKey)}
                  >
                    <Trash2 size={12} aria-hidden="true" />
                    {t('settings.quickWindow.history.deleteBtn')}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
