import { useEffect, useState } from 'react';
import { Bell, Send, ShieldAlert } from 'lucide-react';
import { Spinner } from '../../components/ui';
import { desktopBridge, type NotificationCapabilities, type NotificationSettings } from '../../lib/desktop';
import {
  loadNotificationSettings,
  loadNotificationSettingsFromShell,
  notificationCapabilities,
  persistNotificationSettings,
  requestBrowserNotificationPermission,
  sendTestNotification,
} from '../../lib/notifications';
import { useT } from '../../i18n/store';
import type { Translator } from '../../i18n/store';
import '../../i18n/settingsCatalogs';

async function boundedTest(): Promise<{ ok: boolean; error: string | null }> {
  return Promise.race([
    sendTestNotification(),
    new Promise<{ ok: boolean; error: string | null }>((resolve) => {
      window.setTimeout(
        () => resolve({ ok: false, error: 'notification_test_timeout' }),
        5_000,
      );
    }),
  ]);
}

function statusLabel(
  capabilities: NotificationCapabilities | null,
  t: Translator['t'],
): string {
  if (!capabilities) return t('settings.notifications.statusChecking');
  if (capabilities.desktopSupported) {
    return capabilities.permission === 'granted'
      ? t('settings.notifications.statusDesktopReady')
      : t('settings.notifications.statusUnavailable');
  }
  if (capabilities.permission === 'unsupported') {
    return t('settings.notifications.statusUnsupported');
  }
  if (capabilities.permission === 'granted') {
    return t('settings.notifications.statusBrowserReady');
  }
  if (capabilities.permission === 'denied') {
    return t('settings.notifications.statusDenied');
  }
  return t('settings.notifications.statusPermissionNeeded');
}

export function NotificationSettingsPanel() {
  const { t } = useT();
  const [settings, setSettings] = useState<NotificationSettings>(
    loadNotificationSettings(),
  );
  const [capabilities, setCapabilities] = useState<NotificationCapabilities | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');

  const refreshCapabilities = async () => {
    setCapabilities(await notificationCapabilities());
  };

  useEffect(() => {
    let closed = false;
    void loadNotificationSettingsFromShell().then((loaded) => {
      if (!closed) setSettings(loaded);
    });
    void refreshCapabilities();
    return () => {
      closed = true;
    };
  }, []);

  const update = async (patch: Partial<NotificationSettings>, notice = '') => {
    const next = { ...settings, ...patch };
    setSettings(next);
    setFeedback(notice);
    const result = await persistNotificationSettings(next);
    setSettings(result.settings);
    if (result.error) {
      setFeedback(t('settings.notifications.saveFailed'));
    }
    await refreshCapabilities();
  };

  const toggle = async (key: keyof NotificationSettings) => {
    const next = !settings[key];
    if (key === 'enabled' && next && !desktopBridge.hasNativeShell) {
      const permission = await requestBrowserNotificationPermission();
      if (permission !== 'granted') {
        await update({ enabled: next }, t('settings.notifications.permissionDenied'));
        return;
      }
    }
    await update({ [key]: next });
  };

  const requestPermission = async () => {
    const permission = await requestBrowserNotificationPermission();
    if (permission !== 'granted') {
      setFeedback(t('settings.notifications.permissionDenied'));
    } else {
      setFeedback('');
    }
    await refreshCapabilities();
  };

  const test = async () => {
    if (busy) return;
    setBusy(true);
    setFeedback('');
    try {
      const result = await boundedTest();
      if (result.ok) {
        setFeedback(t('settings.notifications.testSent'));
      } else {
        const reason = result.error?.trim();
        setFeedback(
          reason
            ? t('settings.notifications.testFailedWithReason', { reason })
            : t('settings.notifications.testFailed'),
        );
      }
    } finally {
      setBusy(false);
      await refreshCapabilities();
    }
  };

  const permissionNeeded =
    capabilities !== null && !desktopBridge.hasNativeShell &&
    capabilities?.permission !== 'granted' &&
    capabilities?.permission !== 'unsupported';

  return (
    <section className="settings-section" data-settings-section="notifications">
      <div className="settings-section-head">
        <Bell size={14} aria-hidden="true" />
        <h3 className="settings-section-title">
          {t('settings.notifications.heading')}
        </h3>
      </div>

      <div className="appearance-card appearance-card--compact">
        <div className="settings-pref-row">
          <div className="settings-row-copy">
            <span className="settings-pref-label">{t('settings.notifications.osNotifications')}</span>
            <span className="settings-pref-note" role="status">{statusLabel(capabilities, t)}</span>
          </div>
          <button
            type="button"
            className={`toggle${settings.enabled ? ' is-on' : ''}`}
            aria-pressed={settings.enabled}
            aria-label={t('settings.notifications.toggleOs')}
            title={t('settings.notifications.toggleOs')}
            disabled={capabilities?.permission === 'unsupported'}
            onClick={() => void toggle('enabled')}
          >
            <span className="toggle-knob" aria-hidden="true" />
          </button>
        </div>

        {permissionNeeded ? (
          <div className="settings-pref-row">
            <span className="settings-pref-label">
              {t('settings.notifications.permission')}
            </span>
            <button
              type="button"
              className="button button--small"
              onClick={() => void requestPermission()}
            >
              <ShieldAlert size={12} aria-hidden="true" />
              {t('settings.notifications.requestPermission')}
            </button>
          </div>
        ) : null}

        <div className="settings-pref-row">
          <span className="settings-pref-label">
            {t('settings.notifications.approvals')}
          </span>
          <button
            type="button"
            className={`toggle${settings.approvals ? ' is-on' : ''}`}
            aria-pressed={settings.approvals}
            aria-label={t('settings.notifications.approvals')}
            onClick={() => void toggle('approvals')}
          >
            <span className="toggle-knob" aria-hidden="true" />
          </button>
        </div>

        <div className="settings-pref-row">
          <span className="settings-pref-label">
            {t('settings.notifications.failures')}
          </span>
          <button
            type="button"
            className={`toggle${settings.failures ? ' is-on' : ''}`}
            aria-pressed={settings.failures}
            aria-label={t('settings.notifications.failures')}
            onClick={() => void toggle('failures')}
          >
            <span className="toggle-knob" aria-hidden="true" />
          </button>
        </div>

        <div className="settings-pref-row">
          <span className="settings-pref-label">
            {t('settings.notifications.completions')}
          </span>
          <button
            type="button"
            className={`toggle${settings.completions ? ' is-on' : ''}`}
            aria-pressed={settings.completions}
            aria-label={t('settings.notifications.completions')}
            onClick={() => void toggle('completions')}
          >
            <span className="toggle-knob" aria-hidden="true" />
          </button>
        </div>

        <div className="settings-pref-row">
          <span className="settings-pref-label">
            {t('settings.notifications.showHostName')}
          </span>
          <button
            type="button"
            className={`toggle${settings.showHostName ? ' is-on' : ''}`}
            aria-pressed={settings.showHostName}
            aria-label={t('settings.notifications.showHostName')}
            onClick={() => void toggle('showHostName')}
          >
            <span className="toggle-knob" aria-hidden="true" />
          </button>
        </div>

        <div className="settings-pref-row">
          <span className="settings-pref-label">
            {t('settings.notifications.test')}
          </span>
          <button
            type="button"
            className="button button--small button--ghost"
            disabled={busy || capabilities?.permission === 'unsupported'}
            onClick={() => void test()}
          >
            {busy ? <Spinner /> : <Send size={12} aria-hidden="true" />}
            {t('settings.notifications.sendTest')}
          </button>
        </div>

        {feedback ? (
          <p className="settings-pref-note" role="status">
            {feedback}
          </p>
        ) : null}
        {capabilities?.focusAssistHint ? (
          <p className="settings-pref-note">
            {t('settings.notifications.focusAssist')}
          </p>
        ) : null}
        {capabilities?.lastError ? (
          <p className="settings-pref-note settings-pref-note--warn">
            {`${t('settings.notifications.lastError')} (${capabilities.lastError})`}
          </p>
        ) : null}
        <p className="settings-pref-note">
          {t('settings.notifications.trayIndependent')}
        </p>
      </div>
    </section>
  );
}
