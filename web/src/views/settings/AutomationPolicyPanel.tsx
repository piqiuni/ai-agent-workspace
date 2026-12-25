import * as React from 'react';
import { useEffect, useState } from 'react';
import { Monitor, RefreshCw, ShieldAlert } from 'lucide-react';
import {
  api,
  ApiError,
  type AutomationActionKind,
  type AutomationPolicy,
  type AutomationStatusResponse,
  type DesktopBridgeMode,
} from '../../lib/api';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import '../../i18n/automationBridgeCatalogs';
import type { MessageKey } from '../../i18n/types';

export const DEFAULT_AUTOMATION_POLICY_UI: AutomationPolicy = {
  readOnlyEnabled: true,
  allowScreenshots: true,
  actionsEnabled: false,
  requireApproval: true,
  cdpEndpoint: 'http://127.0.0.1:9222',
  desktopBridgeMode: 'read-only',
  allowedUrlHosts: [],
  allowedActionKinds: [],
  updatedAt: 0,
};

const ACTION_KIND_OPTIONS: ReadonlyArray<{ id: AutomationActionKind; labelKey: MessageKey }> = [
  { id: 'navigate', labelKey: 'settings.automation.action.navigate' },
  { id: 'click', labelKey: 'settings.automation.action.click' },
  { id: 'type', labelKey: 'settings.automation.action.type' },
  { id: 'press_key', labelKey: 'settings.automation.action.press_key' },
  { id: 'scroll', labelKey: 'settings.automation.action.scroll' },
  { id: 'focus_window', labelKey: 'settings.automation.action.focus_window' },
];

export interface AutomationPolicyPanelProps {
  initialPolicy?: AutomationPolicy;
  initialStatus?: AutomationStatusResponse | null;
  autoLoad?: boolean;
}

function parseHostList(raw: string): string[] {
  return raw
    .split(/[\r\n,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function errorMessageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

export function AutomationPolicyPanel({
  initialPolicy,
  initialStatus = null,
  autoLoad = true,
}: AutomationPolicyPanelProps) {
  const { t } = useT();
  const [policy, setPolicy] = useState<AutomationPolicy>(
    initialPolicy ?? DEFAULT_AUTOMATION_POLICY_UI,
  );
  const [hostsText, setHostsText] = useState((initialPolicy?.allowedUrlHosts ?? []).join('\n'));
  const [status, setStatus] = useState<AutomationStatusResponse | null>(initialStatus);
  const [saving, setSaving] = useState(false);
  const [checking, setChecking] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (!autoLoad || initialPolicy) return;
    let active = true;
    void api
      .getAutomationPolicy()
      .then((res) => {
        if (!active) return;
        setPolicy(res.policy);
        setHostsText(res.policy.allowedUrlHosts.join('\n'));
      })
      .catch((cause) => {
        if (active) setError(errorMessageOf(cause, t('settings.automation.error.load')));
      });
    return () => {
      active = false;
    };
  }, [autoLoad, initialPolicy]);

  const handleRefreshStatus = async () => {
    setChecking(true);
    setError('');
    try {
      const next = await api.getAutomationStatus();
      setStatus(next);
    } catch (cause) {
      setError(errorMessageOf(cause, t('settings.automation.error.load')));
    } finally {
      setChecking(false);
    }
  };

  const toggleActionKind = (kind: AutomationActionKind) => {
    setPolicy((prev) => {
      const exists = prev.allowedActionKinds.includes(kind);
      return {
        ...prev,
        allowedActionKinds: exists
          ? prev.allowedActionKinds.filter((item) => item !== kind)
          : [...prev.allowedActionKinds, kind],
      };
    });
  };

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const res = await api.updateAutomationPolicy({
        readOnlyEnabled: policy.readOnlyEnabled,
        allowScreenshots: policy.allowScreenshots,
        actionsEnabled: policy.actionsEnabled,
        requireApproval: policy.requireApproval,
        cdpEndpoint: policy.cdpEndpoint.trim(),
        desktopBridgeMode: policy.desktopBridgeMode,
        allowedUrlHosts: parseHostList(hostsText),
        allowedActionKinds: policy.allowedActionKinds,
      });
      setPolicy(res.policy);
      setHostsText(res.policy.allowedUrlHosts.join('\n'));
      setNotice(t('settings.automation.savedNotice'));
    } catch (cause) {
      setError(errorMessageOf(cause, t('settings.automation.error.save')));
    } finally {
      setSaving(false);
    }
  };

  const desktopStatusLabel = !status
    ? t('settings.automation.statusUnavailable')
    : status.desktop.backend === 'disabled'
      ? t('settings.automation.statusDisabled')
      : status.desktop.available
        ? t('settings.automation.statusAvailable')
        : t('settings.automation.statusFallback');

  return (
    <section className="settings-section" data-settings-section="automation-policy">
      <div className="settings-section-head">
        <Monitor size={14} aria-hidden="true" />
        <h3 className="settings-section-title">{t('settings.automation.heading')}</h3>
        {!policy.actionsEnabled ? (
          <span className="settings-section-count">{t('settings.automation.badgeFailClosed')}</span>
        ) : null}
      </div>

      <form className="automation-settings-card" onSubmit={(event) => void handleSave(event)}>
        <p className="automation-settings-note" role="note" data-automation-fail-closed="true">
          <ShieldAlert size={12} aria-hidden="true" /> {t('settings.automation.privacyNote')}
        </p>

        <div className="settings-pref-row">
          <span className="settings-pref-label">{t('settings.automation.readOnlyLabel')}</span>
          <span className="settings-pref-state">
            {policy.readOnlyEnabled ? t('settings.general.on') : t('settings.general.off')}
          </span>
          <button
            type="button"
            className={`toggle${policy.readOnlyEnabled ? ' is-on' : ''}`}
            aria-pressed={policy.readOnlyEnabled}
            aria-label={t('settings.automation.readOnlyToggle')}
            onClick={() => setPolicy((prev) => ({ ...prev, readOnlyEnabled: !prev.readOnlyEnabled }))}
          >
            <span className="toggle-knob" aria-hidden="true" />
          </button>
        </div>

        <div className="settings-pref-row">
          <span className="settings-pref-label">{t('settings.automation.screenshotsLabel')}</span>
          <span className="settings-pref-state">
            {policy.allowScreenshots ? t('settings.general.on') : t('settings.general.off')}
          </span>
          <button
            type="button"
            className={`toggle${policy.allowScreenshots ? ' is-on' : ''}`}
            aria-pressed={policy.allowScreenshots}
            aria-label={t('settings.automation.screenshotsToggle')}
            onClick={() => setPolicy((prev) => ({ ...prev, allowScreenshots: !prev.allowScreenshots }))}
          >
            <span className="toggle-knob" aria-hidden="true" />
          </button>
        </div>

        <div className="settings-pref-row">
          <span className="settings-pref-label">{t('settings.automation.actionsLabel')}</span>
          <span className="settings-pref-state">
            {policy.actionsEnabled ? t('settings.general.on') : t('settings.general.off')}
          </span>
          <button
            type="button"
            className={`toggle${policy.actionsEnabled ? ' is-on' : ''}`}
            aria-pressed={policy.actionsEnabled}
            aria-label={t('settings.automation.actionsToggle')}
            data-automation-actions-toggle="true"
            onClick={() => setPolicy((prev) => ({ ...prev, actionsEnabled: !prev.actionsEnabled }))}
          >
            <span className="toggle-knob" aria-hidden="true" />
          </button>
        </div>

        <div className="settings-pref-row">
          <span className="settings-pref-label">{t('settings.automation.requireApprovalLabel')}</span>
          <span className="settings-pref-state">
            {policy.requireApproval ? t('settings.general.on') : t('settings.general.off')}
          </span>
          <button
            type="button"
            className={`toggle${policy.requireApproval ? ' is-on' : ''}`}
            aria-pressed={policy.requireApproval}
            aria-label={t('settings.automation.requireApprovalToggle')}
            onClick={() => setPolicy((prev) => ({ ...prev, requireApproval: !prev.requireApproval }))}
          >
            <span className="toggle-knob" aria-hidden="true" />
          </button>
        </div>

        <div className="automation-settings-grid">
          <label className="automation-settings-field">
            <span>{t('settings.automation.cdpEndpointLabel')}</span>
            <input
              type="text"
              value={policy.cdpEndpoint}
              placeholder={t('settings.automation.cdpEndpointPlaceholder')}
              onChange={(event) => setPolicy((prev) => ({ ...prev, cdpEndpoint: event.target.value }))}
            />
          </label>

          <label className="automation-settings-field">
            <span>{t('settings.automation.desktopModeLabel')}</span>
            <select
              value={policy.desktopBridgeMode}
              onChange={(event) =>
                setPolicy((prev) => ({
                  ...prev,
                  desktopBridgeMode: event.target.value as DesktopBridgeMode,
                }))
              }
            >
              <option value="disabled">{t('settings.automation.desktopModeDisabled')}</option>
              <option value="read-only">{t('settings.automation.desktopModeReadOnly')}</option>
              <option value="approval-gated">{t('settings.automation.desktopModeApprovalGated')}</option>
            </select>
          </label>
        </div>

        <label className="automation-settings-field">
          <span>{t('settings.automation.allowedHostsLabel')}</span>
          <textarea
            rows={2}
            value={hostsText}
            placeholder={t('settings.automation.allowedHostsPlaceholder')}
            onChange={(event) => setHostsText(event.target.value)}
          />
        </label>

        <div className="automation-settings-field">
          <span>{t('settings.automation.allowedActionsLabel')}</span>
          <div className="automation-settings-actions-grid">
            {ACTION_KIND_OPTIONS.map((option) => (
              <label key={option.id} className="automation-settings-check">
                <input
                  type="checkbox"
                  checked={policy.allowedActionKinds.includes(option.id)}
                  onChange={() => toggleActionKind(option.id)}
                />
                <span>{t(option.labelKey)}</span>
              </label>
            ))}
          </div>
        </div>

        {status ? (
          <div className="automation-settings-status">
            <span>
              {t('settings.automation.statusCdp')}:{' '}
              <strong>
                {status.cdp.available
                  ? `${t('settings.automation.statusAvailable')} (${status.cdp.tabCount})`
                  : t('settings.automation.statusUnavailable')}
              </strong>
            </span>
            <span>
              {t('settings.automation.statusDesktop')}: <strong>{desktopStatusLabel}</strong>
            </span>
          </div>
        ) : null}

        {error ? <div className="composer-error">{error}</div> : null}
        {notice ? <div className="settings-note">{notice}</div> : null}

        <div className="automation-settings-footer">
          <button
            type="button"
            className="button button--small button--ghost"
            disabled={checking}
            onClick={() => void handleRefreshStatus()}
          >
            {checking ? <Spinner size={12} /> : <RefreshCw size={12} aria-hidden="true" />}
            {t('settings.automation.refreshStatus')}
          </button>
          <button type="submit" className="button button--small button--accent" disabled={saving}>
            {saving ? <Spinner size={12} /> : null}
            {t('settings.automation.save')}
          </button>
        </div>
      </form>
    </section>
  );
}
