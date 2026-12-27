import { useState } from 'react';
import { Check, Copy, ExternalLink, Smartphone } from 'lucide-react';
import { QrCodeSvg } from '../../components/QrCodeSvg';
import { desktopBridge } from '../../lib/desktop';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';

export const SOVREL_RELEASES_URL =
  'https://github.com/piqiuni/ai-agent-workspace/releases/latest';

function isLoopbackUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  return /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(trimmed);
}

function initialBrowserUrl(fallbackPort?: number | null): string {
  if (typeof window !== 'undefined' && window.location?.origin) {
    return window.location.origin;
  }
  return fallbackPort ? `http://127.0.0.1:${fallbackPort}` : '';
}

export interface MobileAppDownloadGuideCardProps {
  compact?: boolean;
  gatewayPort?: number | null;
  onOpenFullGuide?: () => void;
}

export function MobileAppDownloadGuideCard({
  compact = false,
  gatewayPort = 8060,
  onOpenFullGuide,
}: MobileAppDownloadGuideCardProps) {
  const { t } = useT();
  const [pwaUrl, setPwaUrl] = useState(() => initialBrowserUrl(gatewayPort));
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const copyValue = (key: string, value: string) => {
    if (!value) return;
    void desktopBridge.copyText(value).then(() => {
      setCopiedKey(key);
      if (typeof window !== 'undefined') {
        window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1600);
      }
    });
  };

  if (compact) {
    return (
      <div className="account-security-banner" data-testid="mobile-download-guide-compact">
        <Smartphone size={14} aria-hidden="true" />
        <span>{t('settings.pairing.compactGuideTitle')}</span>
        <button
          type="button"
          className="button button--small button--ghost"
          onClick={() => desktopBridge.openExternal(SOVREL_RELEASES_URL)}
        >
          <ExternalLink size={11} aria-hidden="true" />
          <span>{t('settings.pairing.wayAOpen')}</span>
        </button>
        {onOpenFullGuide ? (
          <button
            type="button"
            className="button button--small button--ghost"
            onClick={onOpenFullGuide}
          >
            <span>{t('settings.pairing.compactGuideOpen')}</span>
          </button>
        ) : null}
      </div>
    );
  }

  const trimmedPwaUrl = pwaUrl.trim();
  const loopbackWarn = isLoopbackUrl(trimmedPwaUrl);

  return (
    <div className="account-card" data-testid="mobile-app-download-guide">
      <div className="settings-section-head">
        <Smartphone size={14} aria-hidden="true" />
        <h4 className="settings-section-title">{t('settings.pairing.guideTitle')}</h4>
      </div>
      <p className="account-card-desc">{t('settings.pairing.guideDesc')}</p>

      <div className="accounts-grid">
        <article className="account-config-box" data-testid="mobile-guide-way-a">
          <h4>{t('settings.pairing.wayATitle')}</h4>
          <p className="account-card-desc">{t('settings.pairing.wayADesc')}</p>
          <div className="nodes-pairing-qr-wrap">
            <QrCodeSvg
              value={SOVREL_RELEASES_URL}
              size={112}
              label={t('settings.pairing.wayAQrLabel')}
            />
            <div className="account-actions-row">
              <button
                type="button"
                className="button button--small button--primary"
                onClick={() => desktopBridge.openExternal(SOVREL_RELEASES_URL)}
              >
                <ExternalLink size={11} aria-hidden="true" />
                <span>{t('settings.pairing.wayAOpen')}</span>
              </button>
              <button
                type="button"
                className="button button--small button--ghost"
                onClick={() => copyValue('release', SOVREL_RELEASES_URL)}
              >
                {copiedKey === 'release' ? (
                  <Check size={11} aria-hidden="true" />
                ) : (
                  <Copy size={11} aria-hidden="true" />
                )}
                <span>
                  {copiedKey === 'release'
                    ? t('common.action.copied')
                    : t('settings.pairing.wayACopy')}
                </span>
              </button>
            </div>
          </div>
        </article>

        <article className="account-config-box" data-testid="mobile-guide-way-b">
          <h4>{t('settings.pairing.wayBTitle')}</h4>
          <p className="account-card-desc">{t('settings.pairing.wayBDesc')}</p>
          <div className="nodes-pairing-url-row">
            <input
              type="url"
              className="settings-text-input"
              value={pwaUrl}
              aria-label={t('settings.pairing.wayBUrlLabel')}
              placeholder={t('settings.pairing.wayBUrlPlaceholder')}
              onChange={(event) => setPwaUrl(event.target.value)}
            />
            <button
              type="button"
              className="button button--small button--ghost"
              disabled={!trimmedPwaUrl}
              onClick={() => copyValue('pwa', trimmedPwaUrl)}
            >
              {copiedKey === 'pwa' ? (
                <Check size={11} aria-hidden="true" />
              ) : (
                <Copy size={11} aria-hidden="true" />
              )}
              <span>
                {copiedKey === 'pwa'
                  ? t('common.action.copied')
                  : t('settings.pairing.wayBUrlCopy')}
              </span>
            </button>
          </div>
          {loopbackWarn ? (
            <p className="account-warn-note" data-testid="mobile-guide-loopback-warning">
              {t('settings.pairing.wayBLoopbackWarn')}
            </p>
          ) : null}
          {trimmedPwaUrl ? (
            <div className="nodes-pairing-qr-wrap">
              <QrCodeSvg
                value={trimmedPwaUrl}
                size={112}
                label={t('settings.pairing.wayBQrLabel')}
              />
              <p className="account-card-desc">{t('settings.pairing.wayBPwaTip')}</p>
            </div>
          ) : null}
        </article>
      </div>

      <ol className="device-pairing-guidance" data-testid="mobile-guide-steps">
        <li>{t('settings.pairing.step1')}</li>
        <li>{t('settings.pairing.step2')}</li>
        <li>{t('settings.pairing.step3')}</li>
      </ol>
    </div>
  );
}
