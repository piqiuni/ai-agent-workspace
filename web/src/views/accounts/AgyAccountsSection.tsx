import { AlertTriangle, CheckCircle2, RefreshCw, ShieldAlert, Trash2, Users } from 'lucide-react';
import type { AgyAccountsOverview, AgyAccountSummary } from '../../lib/api';
import { formatRelative } from '../../lib/format';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';

function meterTone(remaining: number | null): string {
  if (remaining === null) return '';
  if (remaining <= 10) return ' is-critical';
  if (remaining <= 25) return ' is-warn';
  return '';
}

function groupTitle(key: 'gemini' | 'claude-gpt', t: ReturnType<typeof useT>['t']): string {
  return key === 'claude-gpt'
    ? t('settings.accounts.groupClaudeGpt')
    : t('settings.accounts.groupGemini');
}

function bucketTitle(window: string, t: ReturnType<typeof useT>['t']): string {
  const normalized = window.trim().toLowerCase();
  if (normalized === '5h') return t('settings.accounts.window5h');
  if (normalized === 'weekly' || normalized === '7d') {
    return t('settings.accounts.windowWeekly');
  }
  return window || t('settings.accounts.windowUnknown');
}

export interface AgyAccountsSectionProps {
  agy: AgyAccountsOverview;
  busy: boolean;
  restartRunning: boolean;
  onToggleRestartRunning: (next: boolean) => void;
  onSwitch: (account: AgyAccountSummary) => void;
  onRefresh: () => void;
  onSnapshotCurrent: () => void;
  onDelete: (account: AgyAccountSummary) => void;
}

export function AgyAccountsSection({
  agy,
  busy,
  restartRunning,
  onToggleRestartRunning,
  onSwitch,
  onRefresh,
  onSnapshotCurrent,
  onDelete,
}: AgyAccountsSectionProps) {
  const { t } = useT();

  return (
    <section
      className="settings-section"
      data-settings-section="provider-accounts"
      data-testid="agy-accounts-section"
    >
      <div className="settings-section-head">
        <div className="accounts-head-left">
          <Users size={14} aria-hidden="true" />
          <h3 className="settings-section-title">{t('settings.accounts.agyHeading')}</h3>
        </div>
        <div className="accounts-head-actions">
          <button
            type="button"
            className="button button--small button--ghost"
            disabled={busy}
            data-testid="agy-snapshot-btn"
            onClick={onSnapshotCurrent}
          >
            <span>{t('settings.accounts.snapshotCurrentAgy')}</span>
          </button>
          <button
            type="button"
            className="button button--small button--ghost"
            disabled={busy}
            data-testid="agy-refresh-quotas-btn"
            onClick={onRefresh}
          >
            {busy ? <Spinner size={11} /> : <RefreshCw size={11} aria-hidden="true" />}
            <span>{t('settings.accounts.refreshAll')}</span>
          </button>
        </div>
      </div>

      {agy.activeDrift ? (
        <div className="accounts-drift-banner" role="alert" data-testid="agy-drift-banner">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>
            {t('settings.accounts.driftWarning', {
              email: agy.authEmail ?? '—',
            })}
          </span>
        </div>
      ) : null}

      <label className="accounts-inline-check">
        <input
          type="checkbox"
          checked={restartRunning}
          onChange={(e) => onToggleRestartRunning(e.target.checked)}
        />
        <span>{t('settings.accounts.restartRunningOpt')}</span>
      </label>

      {!agy.available || agy.accounts.length === 0 ? (
        <p className="accounts-empty">{t('settings.accounts.agyEmpty')}</p>
      ) : (
        <div className="accounts-grid">
          {agy.accounts.map((acc) => (
            <article
              key={acc.id}
              className={`account-card${acc.isActive ? ' is-active' : ''}`}
              data-agy-account-card={acc.id}
            >
              <header className="account-card__head">
                <div className="account-card__identity">
                  <strong className="account-card__email" title={acc.email}>
                    {acc.email}
                  </strong>
                  {acc.name ? <span className="account-card__sub">{acc.name}</span> : null}
                </div>
                <div className="account-card__badges">
                  {acc.subscriptionTier ? (
                    <span className="chip">{t('settings.accounts.tierLabel', { tier: acc.subscriptionTier })}</span>
                  ) : null}
                  {acc.isActive ? (
                    <span className="chip chip--ok">
                      <CheckCircle2 size={10} aria-hidden="true" />
                      <span>{t('settings.accounts.activeBadge')}</span>
                    </span>
                  ) : null}
                  {acc.isForbidden ? (
                    <span className="chip chip--bad" title={acc.forbiddenReason ?? undefined}>
                      <ShieldAlert size={10} aria-hidden="true" />
                      <span>{t('settings.accounts.forbiddenBadge')}</span>
                    </span>
                  ) : null}
                  {acc.disabled ? (
                    <span className="chip chip--warn">{t('settings.accounts.disabledBadge')}</span>
                  ) : null}
                </div>
              </header>

              {acc.quotaGroups.length > 0 ? (
                <div className="account-quotas">
                  {acc.quotaGroups.map((group) => {
                    const buckets =
                      group.buckets.length > 0
                        ? group.buckets
                        : [
                            {
                              bucketId: `${group.groupKey}:summary`,
                              window: '',
                              remainingPercent: group.minRemainingPercent,
                              resetsAt: null,
                              observedAt: null,
                            },
                          ];
                    return (
                      <div key={group.groupKey} className="account-quota-group">
                        <div className="account-quota-group__title">
                          {groupTitle(group.groupKey, t)}
                        </div>
                        {buckets.map((bucket) => {
                          const pct = bucket.remainingPercent;
                          return (
                            <div
                              key={bucket.bucketId}
                              className="account-quota-row"
                              data-quota-bucket={bucket.bucketId}
                            >
                              <div className="account-quota-row__head">
                                <span className="account-quota-row__name">
                                  {bucketTitle(bucket.window, t)}
                                </span>
                                <span className="account-quota-row__pct">
                                  {pct !== null
                                    ? t('settings.accounts.remainingPct', { percent: pct })
                                    : '—'}
                                </span>
                              </div>
                              <div className="account-meter">
                                <div
                                  className={`account-meter__fill${meterTone(pct)}`}
                                  style={{ width: `${pct ?? 0}%` }}
                                />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    );
                  })}
                  {acc.quotaUpdatedAt ? (
                    <span className="account-quota-stamp">
                      {t('settings.accounts.quotaUpdatedAt', {
                        time: formatRelative(acc.quotaUpdatedAt),
                      })}
                    </span>
                  ) : null}
                </div>
              ) : null}

              <footer className="account-card__foot">
                <span className="account-card__meta">
                  {acc.lastUsedAt ? formatRelative(acc.lastUsedAt) : '—'}
                </span>
                <div className="account-card__actions">
                  {!acc.isActive ? (
                    <>
                      <button
                        type="button"
                        className="button button--small button--primary"
                        disabled={busy}
                        data-agy-switch-btn={acc.id}
                        onClick={() => onSwitch(acc)}
                      >
                        <span>
                          {busy
                            ? t('settings.accounts.switching')
                            : t('settings.accounts.switchTo')}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="button button--small button--ghost"
                        disabled={busy}
                        aria-label={t('settings.accounts.remove')}
                        onClick={() => onDelete(acc)}
                      >
                        <Trash2 size={11} aria-hidden="true" />
                      </button>
                    </>
                  ) : null}
                </div>
              </footer>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
