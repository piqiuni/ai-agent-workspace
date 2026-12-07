import { useEffect, useState } from 'react';
import { Activity, Play } from 'lucide-react';
import type { AgyQuotaGroupId, AutoSwitchView } from '../../lib/api';
import { formatRelative } from '../../lib/format';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';

export interface AutoSwitchPolicyCardProps {
  autoSwitch: AutoSwitchView;
  busy: boolean;
  onSavePolicy: (patch: {
    enabled?: boolean;
    thresholdPercent?: number;
    watchGroups?: AgyQuotaGroupId[];
    restartOnlyRunning?: boolean;
    webhookUrl?: string | null;
    clearWebhook?: boolean;
  }) => void;
  onCheckNow: () => void;
}

export function AutoSwitchPolicyCard({
  autoSwitch,
  busy,
  onSavePolicy,
  onCheckNow,
}: AutoSwitchPolicyCardProps) {
  const { t } = useT();
  const { config, status } = autoSwitch;
  const [threshold, setThreshold] = useState(config.thresholdPercent);
  const [watchGroups, setWatchGroups] = useState<AgyQuotaGroupId[]>(config.watchGroups);
  const [restartOnlyRunning, setRestartOnlyRunning] = useState(config.restartOnlyRunning);
  const [webhookInput, setWebhookInput] = useState('');

  useEffect(() => {
    setThreshold(config.thresholdPercent);
    setWatchGroups(config.watchGroups);
    setRestartOnlyRunning(config.restartOnlyRunning);
  }, [config.thresholdPercent, config.watchGroups, config.restartOnlyRunning]);

  const tierLabel =
    status.currentTier === 'critical'
      ? t('settings.accounts.tierCritical')
      : status.currentTier === 'low'
        ? t('settings.accounts.tierLow')
        : status.currentTier === 'normal'
          ? t('settings.accounts.tierNormal')
          : t('settings.accounts.tierStopped');

  const toggleGroup = (group: AgyQuotaGroupId) => {
    setWatchGroups((prev) => {
      const has = prev.includes(group);
      const next = has ? prev.filter((item) => item !== group) : [...prev, group];
      return next.length > 0 ? next : [group];
    });
  };

  return (
    <section className="settings-section" data-testid="auto-switch-policy-card">
      <div className="settings-section-head">
        <div className="accounts-head-left">
          <Activity size={14} aria-hidden="true" />
          <h3 className="settings-section-title">{t('settings.accounts.autoSwitchTitle')}</h3>
        </div>
        <div className="accounts-head-actions">
          <span className="chip">
            {t('settings.accounts.tierCurrent', {
              tier: tierLabel,
              seconds: status.nextIntervalSec,
            })}
          </span>
          <button
            type="button"
            className="button button--small button--ghost"
            disabled={busy}
            data-testid="auto-switch-check-now"
            onClick={onCheckNow}
          >
            <Play size={11} aria-hidden="true" />
            <span>{t('settings.accounts.checkNow')}</span>
          </button>
        </div>
      </div>

      <div className="appearance-card accounts-policy-card">
        <div className="settings-pref-row">
          <span className="settings-pref-label">{t('settings.accounts.autoSwitchEnabled')}</span>
          <button
            type="button"
            className={`toggle${config.enabled ? ' is-on' : ''}`}
            data-testid="auto-switch-enabled-toggle"
            aria-pressed={config.enabled}
            disabled={busy}
            onClick={() => onSavePolicy({ enabled: !config.enabled })}
          >
            <span className="toggle-knob" aria-hidden="true" />
          </button>
        </div>

        <div className="settings-pref-row">
          <label className="settings-pref-label" htmlFor="auto-switch-threshold">
            {t('settings.accounts.thresholdLabel')}
          </label>
          <div className="appearance-slider-wrap">
            <input
              id="auto-switch-threshold"
              type="range"
              min={5}
              max={60}
              step={5}
              value={threshold}
              onChange={(e) => setThreshold(Number(e.target.value))}
            />
            <span className="settings-pref-state">{`${threshold}%`}</span>
          </div>
        </div>

        <div className="settings-pref-row">
          <span className="settings-pref-label">{t('settings.accounts.watchGroupsLabel')}</span>
          <div className="accounts-group-checks">
            <label className="accounts-inline-check">
              <input
                type="checkbox"
                checked={watchGroups.includes('gemini')}
                onChange={() => toggleGroup('gemini')}
              />
              <span>{t('settings.accounts.groupGemini')}</span>
            </label>
            <label className="accounts-inline-check">
              <input
                type="checkbox"
                checked={watchGroups.includes('claude-gpt')}
                onChange={() => toggleGroup('claude-gpt')}
              />
              <span>{t('settings.accounts.groupClaudeGpt')}</span>
            </label>
          </div>
        </div>

        <label className="accounts-inline-check">
          <input
            type="checkbox"
            checked={restartOnlyRunning}
            onChange={(e) => setRestartOnlyRunning(e.target.checked)}
          />
          <span>{t('settings.accounts.restartOnlyLabel')}</span>
        </label>

        <p className="accounts-note">
          {t('settings.accounts.tierIntervals', {
            normal: config.normalIntervalSec,
            low: config.lowIntervalSec,
            critical: config.criticalIntervalSec,
          })}
        </p>

        <div className="accounts-webhook-row">
          <span className="chip">
            {config.webhookConfigured
              ? t('settings.accounts.webhookConfigured')
              : t('settings.accounts.webhookUnset')}
          </span>
          <input
            type="url"
            className="settings-text-input"
            value={webhookInput}
            placeholder={t('settings.accounts.webhookPlaceholder')}
            onChange={(e) => setWebhookInput(e.target.value)}
          />
          {config.webhookConfigured ? (
            <button
              type="button"
              className="button button--small button--ghost"
              disabled={busy}
              onClick={() => onSavePolicy({ clearWebhook: true })}
            >
              {t('settings.accounts.clearWebhook')}
            </button>
          ) : null}
          <button
            type="button"
            className="button button--small button--primary"
            disabled={busy}
            data-testid="auto-switch-save-btn"
            onClick={() => {
              onSavePolicy({
                thresholdPercent: threshold,
                watchGroups,
                restartOnlyRunning,
                ...(webhookInput.trim() ? { webhookUrl: webhookInput.trim() } : {}),
              });
              setWebhookInput('');
            }}
          >
            {t('settings.accounts.savePolicy')}
          </button>
        </div>

        <div className="accounts-logs">
          <span className="accounts-logs__title">{t('settings.accounts.logsTitle')}</span>
          {status.logs.length === 0 ? (
            <span className="accounts-note">{t('settings.accounts.logsEmpty')}</span>
          ) : (
            <ul className="accounts-logs__list">
              {status.logs.slice(0, 6).map((entry, idx) => (
                <li key={`${entry.timestamp}:${idx}`} className="accounts-logs__item">
                  <span className="chip">{entry.action}</span>
                  <span>
                    {entry.fromEmail && entry.toEmail
                      ? `${entry.fromEmail} → ${entry.toEmail}`
                      : entry.reason}
                  </span>
                  <span className="account-card__meta">{formatRelative(entry.timestamp)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}
