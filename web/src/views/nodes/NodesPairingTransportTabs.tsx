import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckSquare,
  Copy,
  Globe,
  KeyRound,
  RotateCcw,
  ShieldCheck,
  Wifi,
} from 'lucide-react';
import type {
  DevicePairingDescriptor,
  Host,
  PairingScopeEntry,
  RemoteEntryDescriptor,
} from '../../lib/api';
import { desktopBridge } from '../../lib/desktop';
import {
  describeDevicePairingView,
  pairingScopeHasEntry,
} from '../../lib/devicePairing';
import { PROVIDER_AUTH_LABELS } from '../../lib/providerAuth';
import { PROVIDER_IDS } from '../../../../server/src/contracts.js';
import { QrCodeSvg } from '../../components/QrCodeSvg';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';

export type PairingTransportTab = 'lan' | 'https' | 'e2ee';

export interface NodesPairingTransportTabsProps {
  hosts: Host[];
  pairing: DevicePairingDescriptor | null;
  remoteEntry: RemoteEntryDescriptor | null;
  pairingCode: string | null;
  pairingScope: PairingScopeEntry[];
  pairingBusy: boolean;
  onToggleScope: (entry: PairingScopeEntry) => void;
  onSelectAllScope: () => void;
  onCreateIntent: () => void;
  onCancelIntent: () => void;
}

function isLoopbackOrigin(origin: string): boolean {
  try {
    const { hostname } = new URL(origin);
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]';
  } catch {
    return /^https?:\/\/(127\.0\.0\.1|localhost|\[?::1\]?)(:\d+)?(\/|$)/i.test(origin.trim());
  }
}

function defaultOrigin(remoteEntry: RemoteEntryDescriptor | null): string {
  const suggestedLan = remoteEntry?.gateway?.suggestedLanOrigin?.trim() || '';
  if (typeof window !== 'undefined' && window.location?.origin) {
    if (isLoopbackOrigin(window.location.origin) && suggestedLan) {
      return suggestedLan;
    }
    return window.location.origin;
  }
  if (suggestedLan) return suggestedLan;
  const port = remoteEntry?.gateway?.port ?? 8060;
  return `http://127.0.0.1:${port}`;
}

export function NodesPairingTransportTabs({
  hosts,
  pairing,
  remoteEntry,
  pairingCode,
  pairingScope,
  pairingBusy,
  onToggleScope,
  onSelectAllScope,
  onCreateIntent,
  onCancelIntent,
}: NodesPairingTransportTabsProps) {
  const { t } = useT();
  const [activeTab, setActiveTab] = useState<PairingTransportTab>('lan');
  const [lanUrl, setLanUrl] = useState(() => defaultOrigin(remoteEntry));
  const lanEditedRef = useRef(false);
  useEffect(() => {
    const suggested = remoteEntry?.gateway?.suggestedLanOrigin?.trim();
    if (!lanEditedRef.current && suggested && isLoopbackOrigin(lanUrl)) {
      setLanUrl(suggested);
    }
  }, [remoteEntry?.gateway?.suggestedLanOrigin, lanUrl]);
  const [httpsUrl, setHttpsUrl] = useState(() => {
    const fallback = defaultOrigin(remoteEntry);
    return fallback.startsWith('https://') ? fallback : '';
  });
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const pairingView = pairing
    ? describeDevicePairingView(pairing, Date.now(), t)
    : null;

  const pairingQrPayload = useMemo(() => {
    if (!pairingCode) return '';
    return JSON.stringify({
      v: 1,
      origin: (httpsUrl.trim() || lanUrl.trim() || defaultOrigin(remoteEntry)).slice(0, 96),
      code: pairingCode,
      expiresAt: pairing?.pending?.expiresAt ?? null,
    });
  }, [httpsUrl, lanUrl, pairing?.pending?.expiresAt, pairingCode, remoteEntry]);

  const copyValue = (key: string, value: string) => {
    if (!value) return;
    void desktopBridge.copyText(value).then(() => {
      setCopiedKey(key);
    });
  };

  const trimmedLan = lanUrl.trim();
  const trimmedHttps = httpsUrl.trim();
  const hasPendingIntent = Boolean(pairing?.pending);
  const deploymentMode = remoteEntry?.boundary?.deploymentMode ?? 'unknown';

  return (
    <div className="nodes-pairing-box" data-testid="nodes-pairing-transports">
      <div
        className="nodes-pairing-tabs"
        role="tablist"
        aria-label={t('shell.nodes.pairing.transportLabel')}
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'lan'}
          data-pairing-tab="lan"
          className={`button button--small ${activeTab === 'lan' ? 'button--accent' : 'button--ghost'}`}
          onClick={() => setActiveTab('lan')}
        >
          <Wifi size={12} aria-hidden="true" />
          <span>{t('shell.nodes.pairing.tabLan')}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'https'}
          data-pairing-tab="https"
          className={`button button--small ${activeTab === 'https' ? 'button--accent' : 'button--ghost'}`}
          onClick={() => setActiveTab('https')}
        >
          <Globe size={12} aria-hidden="true" />
          <span>{t('shell.nodes.pairing.tabHttps')}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'e2ee'}
          data-pairing-tab="e2ee"
          className={`button button--small ${activeTab === 'e2ee' ? 'button--accent' : 'button--ghost'}`}
          onClick={() => setActiveTab('e2ee')}
        >
          <ShieldCheck size={12} aria-hidden="true" />
          <span>{t('shell.nodes.pairing.tabE2ee')}</span>
        </button>
      </div>

      {activeTab === 'lan' ? (
        <div className="nodes-pairing-panel" data-pairing-panel="lan">
          <p className="canvas-note">{t('shell.nodes.pairing.lanDesc')}</p>
          <div className="nodes-pairing-url-row">
            <input
              type="url"
              className="input"
              aria-label={t('shell.nodes.pairing.lanUrlLabel')}
              value={lanUrl}
              placeholder={`http://192.168.1.10:${remoteEntry?.gateway?.port ?? 8060}`}
              onChange={(event) => {
                lanEditedRef.current = true;
                setLanUrl(event.target.value);
              }}
            />
            <button
              type="button"
              className="button button--small button--ghost"
              disabled={!trimmedLan}
              onClick={() => copyValue('lan', trimmedLan)}
            >
              <Copy size={11} aria-hidden="true" />
              <span>{copiedKey === 'lan' ? t('common.action.copied') : t('common.action.copy')}</span>
            </button>
          </div>
          {trimmedLan && isLoopbackOrigin(trimmedLan) ? (
            <p className="canvas-note nodes-pairing-warn" data-testid="nodes-pairing-loopback-warn">
              {t('shell.nodes.pairing.loopbackWarn')}
            </p>
          ) : null}
          {trimmedLan ? (
            <div className="nodes-pairing-qr-wrap">
              <QrCodeSvg
                value={trimmedLan}
                size={140}
                label={t('shell.nodes.pairing.lanQrLabel')}
              />
              <ol className="nodes-pairing-steps">
                <li>{t('shell.nodes.pairing.lanStep1')}</li>
                <li>{t('shell.nodes.pairing.lanStep2')}</li>
                <li>{t('shell.nodes.pairing.lanStep3')}</li>
              </ol>
            </div>
          ) : null}
        </div>
      ) : null}

      {activeTab === 'https' ? (
        <div className="nodes-pairing-panel" data-pairing-panel="https">
          <div className="canvas-row__head">
            <span className="canvas-note">{t('shell.nodes.pairing.httpsModeLabel')}</span>
            <span className={`canvas-chip${deploymentMode === 'https-proxy' || deploymentMode === 'tunnel' ? ' canvas-chip--ok' : ' canvas-chip--warn'}`}>
              {deploymentMode}
            </span>
          </div>
          <p className="canvas-note">{t('shell.nodes.pairing.httpsDesc')}</p>
          <div className="nodes-pairing-url-row">
            <input
              type="url"
              className="input"
              aria-label={t('shell.nodes.pairing.httpsUrlLabel')}
              value={httpsUrl}
              placeholder={t('shell.nodes.pairing.httpsUrlPlaceholder')}
              onChange={(event) => setHttpsUrl(event.target.value)}
            />
            <button
              type="button"
              className="button button--small button--ghost"
              disabled={!trimmedHttps}
              onClick={() => copyValue('https', trimmedHttps)}
            >
              <Copy size={11} aria-hidden="true" />
              <span>{copiedKey === 'https' ? t('common.action.copied') : t('common.action.copy')}</span>
            </button>
          </div>
          {trimmedHttps ? (
            <div className="nodes-pairing-qr-wrap">
              <QrCodeSvg
                value={trimmedHttps}
                size={140}
                label={t('shell.nodes.pairing.httpsQrLabel')}
              />
              <p className="canvas-note">{t('shell.nodes.pairing.httpsChecklist')}</p>
            </div>
          ) : (
            <p className="canvas-note">{t('shell.nodes.pairing.httpsEmptyHint')}</p>
          )}
        </div>
      ) : null}

      {activeTab === 'e2ee' ? (
        <div className="nodes-pairing-panel" data-pairing-panel="e2ee">
          {pairingView ? (
            <div className="canvas-list">
              {pairingView.rows.map((row) => (
                <div className="canvas-row" key={row.label}>
                  <span className="canvas-note">{row.label}</span>
                  <span
                    className={`canvas-row__aside${
                      row.tone === 'warn' ? ' canvas-chip canvas-chip--warn' : ''
                    }`}
                  >
                    {row.value}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <p className="canvas-note">{t('settings.security.loadingPairing')}</p>
          )}

          <div className="nodes-pairing-scope-bar">
            <span className="canvas-note">{t('shell.nodes.pairing.scopeHint')}</span>
            <button
              type="button"
              className="button button--small button--ghost"
              onClick={onSelectAllScope}
            >
              <CheckSquare size={11} aria-hidden="true" />
              <span>{t('shell.nodes.pairing.selectCommonScope')}</span>
            </button>
          </div>

          <div className="nodes-scope-checks">
            {hosts.map((host) => (
              <label className="nodes-scope-check" key={`host:${host.id}`}>
                <input
                  type="checkbox"
                  checked={pairingScopeHasEntry(pairingScope, {
                    type: 'host',
                    id: host.id,
                  })}
                  onChange={() => onToggleScope({ type: 'host', id: host.id })}
                />
                <span>{host.name}</span>
              </label>
            ))}
            {PROVIDER_IDS.map((provider) => (
              <label className="nodes-scope-check" key={`provider:${provider}`}>
                <input
                  type="checkbox"
                  checked={pairingScopeHasEntry(pairingScope, {
                    type: 'provider',
                    id: provider,
                  })}
                  onChange={() => onToggleScope({ type: 'provider', id: provider })}
                />
                <span>{PROVIDER_AUTH_LABELS[provider]}</span>
              </label>
            ))}
          </div>

          <div className="canvas-card__actions">
            <button
              type="button"
              className="button button--small button--accent"
              disabled={pairingBusy || pairingScope.length === 0}
              onClick={onCreateIntent}
            >
              {pairingBusy ? <Spinner size={11} /> : <KeyRound size={11} aria-hidden="true" />}
              <span>{t('common.action.createPairingIntent')}</span>
            </button>
            {hasPendingIntent ? (
              <button
                type="button"
                className="button button--small button--ghost"
                disabled={pairingBusy}
                data-testid="nodes-pairing-cancel-intent"
                onClick={onCancelIntent}
              >
                <RotateCcw size={11} aria-hidden="true" />
                <span>{t('shell.nodes.pairing.cancelAndRegenerate')}</span>
              </button>
            ) : null}
          </div>

          {pairingCode ? (
            <div className="nodes-pairing-qr-wrap" data-testid="nodes-pairing-qr-result">
              <QrCodeSvg
                value={pairingQrPayload}
                size={140}
                label={t('shell.nodes.pairing.e2eeQrLabel')}
              />
              <div className="nodes-pairing-code-box">
                <code className="canvas-code nodes-pairing-code" title={pairingCode}>
                  {pairingCode}
                </code>
                <button
                  type="button"
                  className="button button--small button--ghost"
                  onClick={() => copyValue('code', pairingCode)}
                >
                  <Copy size={11} aria-hidden="true" />
                  <span>{copiedKey === 'code' ? t('common.action.copied') : t('common.action.copy')}</span>
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
