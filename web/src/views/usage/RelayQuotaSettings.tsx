import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  KeyRound,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Save,
  Server,
  Trash2,
  X,
} from 'lucide-react';
import {
  api,
  ApiError,
  type RelayQuotaAvailableAccount,
  type RelayQuotaListResponse,
  type RelayQuotaMonitorConfig,
  type RelayQuotaSnapshot,
} from '../../lib/api';
import { formatRelative } from '../../lib/format';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import '../../i18n/usageCatalogs';
import type { MessageKey } from '../../i18n/types';

export interface RelayQuotaSettingsProps {
  initialData?: RelayQuotaListResponse | null;
  autoLoad?: boolean;
}

interface RelayDraft {
  id?: string;
  name: string;
  baseUrl: string;
  refreshIntervalSec: number;
  enabled: boolean;
  providerAccountId: string;
  apiKey: string;
  secretConfigured: boolean;
}

function emptyDraft(): RelayDraft {
  return {
    name: '',
    baseUrl: '',
    refreshIntervalSec: 300,
    enabled: true,
    providerAccountId: '',
    apiKey: '',
    secretConfigured: false,
  };
}

function draftOf(monitor: RelayQuotaMonitorConfig): RelayDraft {
  return {
    id: monitor.id,
    name: monitor.name,
    baseUrl: monitor.baseUrl,
    refreshIntervalSec: monitor.refreshIntervalSec,
    enabled: monitor.enabled,
    providerAccountId: monitor.providerAccountId ?? '',
    apiKey: '',
    secretConfigured: monitor.secretConfigured,
  };
}

function errorText(error: unknown, fallback: string): string {
  if (error instanceof ApiError && error.message) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

function formatMoney(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return value.toFixed(value >= 100 ? 0 : 2);
}

function statusKey(snapshot: RelayQuotaSnapshot): string {
  if (snapshot.stale) return 'usage.relay.status.stale';
  switch (snapshot.status) {
    case 'ok':
      return 'usage.relay.status.ok';
    case 'no_key':
      return 'usage.relay.status.noKey';
    case 'timeout':
      return 'usage.relay.status.timeout';
    case 'tls_error':
      return 'usage.relay.status.tls';
    case 'invalid_json':
      return 'usage.relay.status.invalidJson';
    case 'http_error':
      return 'usage.relay.status.http';
    case 'unsupported':
      return 'usage.relay.status.unsupported';
    default:
      return 'usage.relay.status.unknown';
  }
}

export function RelayQuotaSettings({
  initialData = null,
  autoLoad = true,
}: RelayQuotaSettingsProps) {
  const { t } = useT();
  const [data, setData] = useState<RelayQuotaListResponse | null>(initialData);
  const [loading, setLoading] = useState(Boolean(autoLoad && !initialData));
  const [busyId, setBusyId] = useState<string | null>(null);
  const [draft, setDraft] = useState<RelayDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const load = async () => {
    setLoading(true);
    setError('');
    try {
      setData(await api.relayQuotas());
    } catch (cause) {
      setError(errorText(cause, t('usage.relay.error.load')));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!autoLoad || initialData) return;
    void load();
  }, [autoLoad, initialData]);

  const snapshotOf = (id: string): RelayQuotaSnapshot | null =>
    data?.snapshots.find((entry) => entry.configId === id) ?? null;

  const refresh = async (id: string) => {
    setBusyId(id);
    setError('');
    setNotice('');
    try {
      const next = await api.refreshRelayQuota(id);
      setData(next);
      const snapshot = next.snapshots.find((entry) => entry.configId === id);
      if (snapshot?.status === 'ok') {
        setNotice(
          t('usage.relay.refreshed', {
            remaining: formatMoney(snapshot.remaining),
            currency: snapshot.currency ?? 'USD',
          }),
        );
      } else if (snapshot?.error) {
        setError(snapshot.error);
      }
    } catch (cause) {
      setError(errorText(cause, t('usage.relay.error.refresh')));
    } finally {
      setBusyId(null);
    }
  };

  const toggle = async (monitor: RelayQuotaMonitorConfig) => {
    setBusyId(monitor.id);
    setError('');
    try {
      const next = await api.updateRelayQuota({
        id: monitor.id,
        name: monitor.name,
        adapter: monitor.adapter,
        baseUrl: monitor.baseUrl,
        refreshIntervalSec: monitor.refreshIntervalSec,
        enabled: !monitor.enabled,
        providerAccountId: monitor.providerAccountId ?? null,
      });
      setData(next);
      setNotice(
        t(monitor.enabled ? 'usage.relay.paused' : 'usage.relay.resumed', {
          name: monitor.name,
        }),
      );
    } catch (cause) {
      setError(errorText(cause, t('usage.relay.error.save')));
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (monitor: RelayQuotaMonitorConfig) => {
    setBusyId(monitor.id);
    setError('');
    try {
      setData(await api.deleteRelayQuota(monitor.id));
      setNotice(t('usage.relay.deleted', { name: monitor.name }));
      if (draft?.id === monitor.id) setDraft(null);
    } catch (cause) {
      setError(errorText(cause, t('usage.relay.error.delete')));
    } finally {
      setBusyId(null);
    }
  };

  const linkAccount = async (account: RelayQuotaAvailableAccount) => {
    setBusyId(account.id);
    setError('');
    setNotice('');
    try {
      const next = await api.updateRelayQuota({
        name: account.name,
        adapter: 'sub2api',
        baseUrl: account.baseUrl,
        refreshIntervalSec: 300,
        enabled: true,
        providerAccountId: account.id,
      });
      setData(next);
      setNotice(t('usage.relay.linked', { name: account.name }));
    } catch (cause) {
      setError(errorText(cause, t('usage.relay.error.save')));
    } finally {
      setBusyId(null);
    }
  };

  const save = async () => {
    if (!draft) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const next = await api.updateRelayQuota({
        id: draft.id,
        name: draft.name.trim(),
        adapter: 'sub2api',
        baseUrl: draft.baseUrl.trim(),
        refreshIntervalSec: draft.refreshIntervalSec,
        enabled: draft.enabled,
        providerAccountId: draft.providerAccountId || null,
        ...(!draft.providerAccountId && draft.apiKey.trim()
          ? { apiKey: draft.apiKey.trim() }
          : {}),
      });
      setData(next);
      setDraft(null);
      setNotice(t('usage.relay.saved'));
    } catch (cause) {
      setError(errorText(cause, t('usage.relay.error.save')));
    } finally {
      setSaving(false);
    }
  };

  const monitors = data?.monitors ?? [];
  const availableAccounts = data?.availableAccounts ?? [];
  const linkedAccountIds = new Set(
    monitors.map((monitor) => monitor.providerAccountId).filter(Boolean),
  );
  const unlinkedAccounts = availableAccounts.filter(
    (account) => !linkedAccountIds.has(account.id),
  );

  return (
    <section className="usage-settings-block" data-testid="relay-quota-settings">
      <div className="usage-relay-head">
        <div>
          <h3 className="usage-settings-block__title">{t('usage.relay.title')}</h3>
          <p className="usage-relay-subtitle">{t('usage.relay.subtitle')}</p>
        </div>
        <button
          type="button"
          className="button button--small button--ghost"
          disabled={loading}
          onClick={() => void load()}
        >
          {loading ? <Spinner size={12} /> : <RefreshCw size={12} aria-hidden="true" />}
          <span>{t('usage.action.refresh')}</span>
        </button>
      </div>

      {error ? <div className="usage-banner usage-banner--danger">{error}</div> : null}
      {notice ? <div className="usage-banner usage-banner--ok">{notice}</div> : null}

      {unlinkedAccounts.length > 0 ? (
        <div className="usage-relay-list" data-relay-available-accounts="true">
          <p className="usage-relay-subtitle">{t('usage.relay.availableTitle')}</p>
          {unlinkedAccounts.map((account) => (
            <div key={account.id} className="usage-relay-card" data-available-account={account.id}>
              <div className="usage-relay-card__head">
                <div className="usage-relay-card__title">
                  <span className="canvas-chip">{account.adapter}</span>
                  <strong>{account.name}</strong>
                  <span className="usage-relay-card__url">{account.baseUrl}</span>
                  <span className="usage-relay-secret">{account.maskedApiKey}</span>
                </div>
                <button
                  type="button"
                  className="button button--small button--accent"
                  disabled={busyId === account.id}
                  data-link-account-btn={account.id}
                  onClick={() => void linkAccount(account)}
                >
                  {busyId === account.id ? <Spinner size={12} /> : <Plus size={12} aria-hidden="true" />}
                  <span>{t('usage.relay.linkAccount')}</span>
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {monitors.length === 0 && !draft ? (
        <div className="usage-relay-empty">
          <Server size={16} aria-hidden="true" />
          <p>{t('usage.relay.empty')}</p>
          <button
            type="button"
            className="button button--small button--accent"
            onClick={() => setDraft(emptyDraft())}
          >
            <Plus size={12} aria-hidden="true" />
            <span>{t('usage.relay.add')}</span>
          </button>
        </div>
      ) : null}

      {monitors.length > 0 ? (
        <div className="usage-relay-list">
          {monitors.map((monitor) => {
            const snapshot = snapshotOf(monitor.id);
            const busy = busyId === monitor.id;
            return (
              <article
                key={monitor.id}
                className={`usage-relay-card${monitor.enabled ? '' : ' is-paused'}`}
                data-relay-monitor={monitor.id}
              >
                <header className="usage-relay-card__head">
                  <div className="usage-relay-card__title">
                    <span className="provider-pill provider-pill--sub2api">
                      {monitor.adapter}
                    </span>
                    <strong>{monitor.name}</strong>
                    <span className="usage-relay-card__url">{monitor.baseUrl}</span>
                  </div>
                  <div className="usage-relay-card__actions">
                    <button
                      type="button"
                      className="button button--icon button--ghost"
                      aria-label={t('usage.relay.refreshOne')}
                      title={t('usage.relay.refreshOne')}
                      disabled={busy || !monitor.enabled || !monitor.secretConfigured}
                      onClick={() => void refresh(monitor.id)}
                    >
                      {busy ? <Spinner size={12} /> : <RefreshCw size={12} />}
                    </button>
                    <button
                      type="button"
                      className="button button--icon button--ghost"
                      aria-label={t('usage.relay.edit')}
                      title={t('usage.relay.edit')}
                      onClick={() => setDraft(draftOf(monitor))}
                    >
                      <Pencil size={12} />
                    </button>
                    <button
                      type="button"
                      className="button button--icon button--ghost"
                      aria-label={t(monitor.enabled ? 'usage.relay.pause' : 'usage.relay.resume')}
                      title={t(monitor.enabled ? 'usage.relay.pause' : 'usage.relay.resume')}
                      disabled={busy}
                      onClick={() => void toggle(monitor)}
                    >
                      {monitor.enabled ? <X size={12} /> : <Play size={12} />}
                    </button>
                    <button
                      type="button"
                      className="button button--icon button--ghost"
                      aria-label={t('usage.relay.delete')}
                      title={t('usage.relay.delete')}
                      disabled={busy}
                      onClick={() => void remove(monitor)}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </header>

                <div className="usage-relay-card__meta">
                  {monitor.providerAccountId ? (
                    <span
                      className="canvas-chip"
                      data-relay-linked-account={monitor.providerAccountId}
                    >
                      {t('usage.relay.linkedBadge')}
                    </span>
                  ) : null}
                  <span className="usage-relay-secret">
                    <KeyRound size={11} aria-hidden="true" />
                    {monitor.secretConfigured
                      ? monitor.maskedSecret ?? t('usage.relay.secretConfigured')
                      : monitor.providerAccountId
                        ? t('usage.relay.accountMissing')
                        : t('usage.relay.secretMissing')}
                  </span>
                  <span>
                    {t('usage.relay.refreshEvery', {
                      sec: monitor.refreshIntervalSec,
                    })}
                  </span>
                  {!monitor.enabled ? (
                    <span className="canvas-chip">{t('usage.relay.pausedChip')}</span>
                  ) : null}
                </div>

                <div className="usage-relay-card__values">
                  <div>
                    <span>{t('usage.relay.remaining')}</span>
                    <strong>{formatMoney(snapshot?.remaining ?? null)}</strong>
                  </div>
                  <div>
                    <span>{t('usage.relay.used')}</span>
                    <strong>{formatMoney(snapshot?.used ?? null)}</strong>
                  </div>
                  <div>
                    <span>{t('usage.relay.limit')}</span>
                    <strong>{formatMoney(snapshot?.limit ?? null)}</strong>
                  </div>
                  <div>
                    <span>{t('usage.relay.resetAt')}</span>
                    <strong>
                      {snapshot?.resetAt
                        ? new Date(snapshot.resetAt).toLocaleString()
                        : '—'}
                    </strong>
                  </div>
                </div>

                <footer className="usage-relay-card__foot">
                  <span
                    className={`canvas-chip${snapshot?.status === 'ok' && !snapshot.stale ? ' canvas-chip--ok' : ''}${
                      snapshot?.errorCode ? ' canvas-chip--warn' : ''
                    }`}
                  >
                    {snapshot
                      ? t(statusKey(snapshot) as MessageKey)
                      : t('usage.relay.status.unknown')}
                  </span>
                  {snapshot?.account ? <span>{snapshot.account}</span> : null}
                  <span>
                    {snapshot?.sampledAt
                      ? t('usage.relay.sampled', {
                          time: formatRelative(snapshot.sampledAt) || '—',
                        })
                      : t('usage.relay.notSampled')}
                  </span>
                  {snapshot?.errorCode ? (
                    <span className="usage-relay-card__error">
                      <AlertTriangle size={11} aria-hidden="true" />
                      {snapshot.error}
                    </span>
                  ) : null}
                </footer>
              </article>
            );
          })}
        </div>
      ) : null}

      {monitors.length > 0 && !draft ? (
        <button
          type="button"
          className="button button--small button--ghost usage-relay-add"
          onClick={() => setDraft(emptyDraft())}
        >
          <Plus size={12} aria-hidden="true" />
          <span>{t('usage.relay.add')}</span>
        </button>
      ) : null}

      {draft ? (
        <form
          className="usage-relay-form"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <header className="usage-relay-form__head">
            <h4>{t(draft.id ? 'usage.relay.editTitle' : 'usage.relay.addTitle')}</h4>
            <button
              type="button"
              className="button button--icon button--ghost"
              aria-label={t('common.action.cancel')}
              onClick={() => setDraft(null)}
            >
              <X size={12} />
            </button>
          </header>
          <div className="usage-relay-form__grid">
            <label>
              <span>{t('usage.relay.name')}</span>
              <input
                className="usage-input"
                required
                maxLength={80}
                value={draft.name}
                placeholder={t('usage.relay.namePlaceholder')}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </label>
            <label>
              <span>{t('usage.relay.adapter')}</span>
              <select className="usage-select" value="sub2api" disabled>
                <option value="sub2api">{t('usage.relay.adapterSub2api')}</option>
              </select>
            </label>
            <label>
              <span>{t('usage.relay.baseUrl')}</span>
              <input
                className="usage-input"
                required
                type="url"
                value={draft.baseUrl}
                placeholder={t('usage.relay.baseUrlPlaceholder')}
                onChange={(e) => setDraft({ ...draft, baseUrl: e.target.value })}
              />
            </label>
            <label>
              <span>{t('usage.relay.providerAccount')}</span>
              <select
                className="usage-select"
                data-relay-provider-account-select="true"
                value={draft.providerAccountId}
                onChange={(e) => {
                  const accountId = e.target.value;
                  if (!accountId) {
                    setDraft({ ...draft, providerAccountId: '' });
                    return;
                  }
                  const account = availableAccounts.find((item) => item.id === accountId);
                  setDraft({
                    ...draft,
                    providerAccountId: accountId,
                    name: draft.name.trim() ? draft.name : (account?.name ?? ''),
                    baseUrl: draft.baseUrl.trim() ? draft.baseUrl : (account?.baseUrl ?? ''),
                    apiKey: '',
                  });
                }}
              >
                <option value="">{t('usage.relay.providerAccountManual')}</option>
                {availableAccounts.map((account) => (
                  <option key={account.id} value={account.id}>
                    {account.name} ({account.maskedApiKey})
                  </option>
                ))}
              </select>
            </label>
            {draft.providerAccountId ? null : (
              <label>
                <span>{t('usage.relay.apiKey')}</span>
                <input
                  className="usage-input"
                  type="password"
                  autoComplete="new-password"
                  value={draft.apiKey}
                  placeholder={
                    draft.secretConfigured
                      ? t('usage.relay.apiKeyKeep')
                      : t('usage.relay.apiKeyPlaceholder')
                  }
                  onChange={(e) => setDraft({ ...draft, apiKey: e.target.value })}
                />
              </label>
            )}
            <label>
              <span>{t('usage.relay.interval')}</span>
              <input
                className="usage-input"
                type="number"
                min={30}
                max={3600}
                step={30}
                value={draft.refreshIntervalSec}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    refreshIntervalSec: Math.max(
                      30,
                      Math.min(3600, Number(e.target.value) || 300),
                    ),
                  })
                }
              />
            </label>
            <label className="usage-relay-form__check">
              <input
                type="checkbox"
                checked={draft.enabled}
                onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })}
              />
              <span>{t('usage.relay.enabled')}</span>
            </label>
          </div>
          <p className="usage-relay-form__hint">{t('usage.relay.secretHint')}</p>
          <div className="usage-relay-form__actions">
            <button
              type="submit"
              className="button button--small button--primary"
              disabled={saving || !draft.name.trim() || !draft.baseUrl.trim()}
            >
              {saving ? <Spinner size={12} /> : <Save size={12} aria-hidden="true" />}
              <span>{t('usage.relay.save')}</span>
            </button>
            <button
              type="button"
              className="button button--small button--ghost"
              onClick={() => setDraft(null)}
            >
              {t('common.action.cancel')}
            </button>
          </div>
        </form>
      ) : null}
    </section>
  );
}
