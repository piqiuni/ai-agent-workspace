import { useState } from 'react';
import { AlertTriangle, CheckCircle2, Pencil, RefreshCw, RotateCcw, ShieldAlert, Trash2, Users } from 'lucide-react';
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

const TIER_DISPLAY_MAP: Record<string, string> = {
  'g1-ultra-tier': 'Ultra 20x',
  'g1_ultra_tier': 'Ultra 20x',
  'ultra-20x': 'Ultra 20x',
  'ultra_20x': 'Ultra 20x',
  'ultra 20x': 'Ultra 20x',
  ultra: 'Ultra 20x',
  'google-ai-ultra': 'Ultra 20x',
  'google ai ultra': 'Ultra 20x',
  'google ai ultra 20x': 'Ultra 20x',
  'g1-pro-tier': 'PRO',
  'g1_pro_tier': 'PRO',
  pro: 'PRO',
  'google-ai-pro': 'PRO',
  'google ai pro': 'PRO',
  'g1-plus-tier': 'Plus',
  'g1_plus_tier': 'Plus',
  plus: 'Plus',
  'google-ai-plus': 'Plus',
  'google ai plus': 'Plus',
  'free-tier': 'Free',
  'free_tier': 'Free',
  free: 'Free',
};

const TIER_PRESETS = ['Ultra 20x', 'PRO', 'Plus', 'Free'] as const;

export function normalizeAgyTierLabel(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/\s+/g, ' ');
  if (!cleaned) return null;
  return TIER_DISPLAY_MAP[cleaned.toLowerCase()] ?? cleaned;
}

export interface AgyAccountsSectionProps {
  agy: AgyAccountsOverview;
  busy: boolean;
  restartRunning: boolean;
  onToggleRestartRunning: (next: boolean) => void;
  onSwitch: (account: AgyAccountSummary) => void;
  onRefresh: () => void;
  onSnapshotCurrent: () => void;
  onUpdateTier: (accountId: string, subscriptionTier: string | null) => void;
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
  onUpdateTier,
  onDelete,
}: AgyAccountsSectionProps) {
  const { t } = useT();
  const [editingTierId, setEditingTierId] = useState<string | null>(null);
  const [tierDraft, setTierDraft] = useState('');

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
          {agy.accounts.map((acc) => {
            const displayTier = normalizeAgyTierLabel(acc.subscriptionTier);
            const isEditingTier = editingTierId === acc.id;
            const tierListId = `agy-tier-presets-${acc.id}`;
            const saveTier = () => {
              onUpdateTier(acc.id, tierDraft.trim() || null);
              setEditingTierId(null);
            };
            return (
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
                  {displayTier ? (
                    <span
                      className="chip"
                      data-agy-tier-badge={acc.id}
                      data-agy-tier-manual={acc.subscriptionTierManual ? 'true' : 'false'}
                      title={
                        acc.subscriptionTierManual
                          ? t('settings.accounts.tierManualBadge')
                          : undefined
                      }
                    >
                      {t('settings.accounts.tierLabel', { tier: displayTier })}
                      {acc.subscriptionTierManual
                        ? ` · ${t('settings.accounts.tierManualBadge')}`
                        : ''}
                    </span>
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

              {isEditingTier ? (
                <div className="accounts-rename-row" data-agy-tier-editor={acc.id}>
                  <input
                    type="text"
                    className="settings-text-input"
                    list={tierListId}
                    value={tierDraft}
                    placeholder={t('settings.accounts.tierOverridePlaceholder')}
                    aria-label={t('settings.accounts.tierOverridePlaceholder')}
                    onChange={(e) => setTierDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') saveTier();
                      if (e.key === 'Escape') setEditingTierId(null);
                    }}
                  />
                  <datalist id={tierListId}>
                    {TIER_PRESETS.map((preset) => (
                      <option key={preset} value={preset} />
                    ))}
                  </datalist>
                  <button
                    type="button"
                    className="button button--small button--primary"
                    disabled={busy}
                    data-agy-tier-save-btn={acc.id}
                    onClick={saveTier}
                  >
                    {t('settings.accounts.save')}
                  </button>
                  <button
                    type="button"
                    className="button button--small button--ghost"
                    onClick={() => setEditingTierId(null)}
                  >
                    {t('settings.accounts.cancel')}
                  </button>
                </div>
              ) : null}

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
                  <button
                    type="button"
                    className="button button--small button--ghost"
                    disabled={busy}
                    data-agy-edit-tier-btn={acc.id}
                    aria-label={t('settings.accounts.tierEdit')}
                    title={t('settings.accounts.tierEdit')}
                    onClick={() => {
                      setEditingTierId(acc.id);
                      setTierDraft(displayTier ?? '');
                    }}
                  >
                    <Pencil size={11} aria-hidden="true" />
                  </button>
                  {acc.subscriptionTierManual ? (
                    <button
                      type="button"
                      className="button button--small button--ghost"
                      disabled={busy}
                      data-agy-tier-reset-btn={acc.id}
                      aria-label={t('settings.accounts.tierResetAuto')}
                      title={t('settings.accounts.tierResetAuto')}
                      onClick={() => {
                        setEditingTierId(null);
                        onUpdateTier(acc.id, null);
                      }}
                    >
                      <RotateCcw size={11} aria-hidden="true" />
                    </button>
                  ) : null}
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
            );
          })}
        </div>
      )}
    </section>
  );
}
