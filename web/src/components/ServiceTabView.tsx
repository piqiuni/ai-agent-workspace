import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, ExternalLink, Globe, RefreshCw, X } from 'lucide-react';
import {
  api,
  ApiError,
  type Host,
  type ServiceInfo,
  type ServiceStatusProbe,
} from '../lib/api';
import { desktopBridge } from '../lib/desktop';
import {
  describeServicePreview,
  resolveExternalPreviewTarget,
} from '../lib/servicePreview';
import type { ServicePortPreset } from '../lib/servicePresets';
import { ServicePresetsBar } from './ServicePresetsBar';
import { IconButton, Spinner } from './ui';
import { notifyServicesCatalogChanged } from '../views/console/useServicesCatalog';
import { useT } from '../i18n/store';
import '../i18n/dialogCatalogs';

function safeOrigin(): string {
  return typeof window !== 'undefined' && window.location?.origin
    ? window.location.origin
    : 'http://127.0.0.1';
}

/**
 * A service tab probes `/api/services/:sid/status` before mounting the iframe,
 * rendering clear restart/preset guidance instead of a raw refused-connection
 * page whenever no local process is listening yet.
 */
export function ServiceTabView({
  service,
  host,
  onClose,
  initialStatus,
  existingServices = [],
  onSwitchService,
}: {
  service: ServiceInfo;
  host: Host | null;
  onClose: () => void;
  initialStatus?: ServiceStatusProbe | null;
  existingServices?: readonly ServiceInfo[];
  onSwitchService?: (service: ServiceInfo) => void;
}) {
  const { t } = useT();
  const [activeService, setActiveService] = useState<ServiceInfo>(service);
  const [status, setStatus] = useState<ServiceStatusProbe | null>(() =>
    initialStatus !== undefined ? initialStatus : (service.status ?? null),
  );
  const [checking, setChecking] = useState(false);
  const [switchingPort, setSwitchingPort] = useState<number | null>(null);
  const [switchError, setSwitchError] = useState('');

  useEffect(() => {
    setActiveService(service);
    setStatus(initialStatus !== undefined ? initialStatus : (service.status ?? null));
    setSwitchError('');
  }, [service, initialStatus]);

  const origin = safeOrigin();
  const preview = describeServicePreview(activeService, host);
  const frameUrl = preview.previewUrl
    ? new URL(preview.previewUrl, origin).toString()
    : '';
  const externalTarget = resolveExternalPreviewTarget(
    activeService,
    host,
    origin,
    desktopBridge.hasNativeShell,
  );
  const directLocalUrl =
    host?.kind === 'local'
      ? (activeService.directUrl ?? `http://127.0.0.1:${activeService.port}/`)
      : '';
  const hostName = host?.name ?? activeService.hostId;

  const recheckPort = useCallback(async (target: ServiceInfo = activeService) => {
    setChecking(true);
    try {
      const res = await api.serviceStatus(target.hostId, target.id);
      setStatus(res.status);
    } catch (cause) {
      const detail =
        cause instanceof ApiError || cause instanceof Error ? cause.message : '';
      setStatus({
        serviceId: target.id,
        hostId: target.hostId,
        reachable: false,
        state: 'unreachable',
        port: target.port,
        latencyMs: null,
        detail:
          detail ||
          t('dialog.services.statusUnreachable', { port: target.port }),
        checkedAt: Date.now(),
      });
    } finally {
      setChecking(false);
    }
  }, [activeService, t]);

  useEffect(() => {
    if (initialStatus !== undefined || !preview.navigable) return;
    void recheckPort(activeService);
  }, [activeService.id, initialStatus, preview.navigable, recheckPort]);

  const handleSwitchPreset = async (
    preset: ServicePortPreset,
    existing: ServiceInfo | null,
  ) => {
    setSwitchError('');
    if (existing) {
      setActiveService(existing);
      setStatus(existing.status ?? null);
      onSwitchService?.(existing);
      void recheckPort(existing);
      return;
    }
    setSwitchingPort(preset.port);
    try {
      const res = await api.createService(
        activeService.hostId,
        preset.port,
        preset.defaultLabel,
      );
      setActiveService(res.service);
      setStatus(null);
      notifyServicesCatalogChanged();
      onSwitchService?.(res.service);
      void recheckPort(res.service);
    } catch (cause) {
      setSwitchError(
        cause instanceof ApiError || cause instanceof Error
          ? cause.message
          : t('dialog.services.error.open'),
      );
    } finally {
      setSwitchingPort(null);
    }
  };

  const canOpenExternal = Boolean(
    preview.navigable && externalTarget.url && status?.reachable,
  );

  return (
    <section className="service-tab-view" aria-label={t('console.service.preview')}>
      <header className="service-tab-head">
        <Globe size={14} aria-hidden="true" />
        <span className="service-tab-title">{activeService.label}</span>
        <span className={`chip ${preview.mode === 'hostname' ? 'chip--ok' : 'chip--warn'}`}>
          {preview.mode === 'hostname'
            ? t('console.service.hosted')
            : t('console.service.hubPath')}
        </span>
        <span className="service-tab-url" title={preview.displayUrl}>
          {preview.displayUrl || t('console.service.previewUnavailable')}
        </span>
        <button
          type="button"
          className="button button--small button--ghost"
          disabled={!canOpenExternal}
          onClick={() => void desktopBridge.openExternal(externalTarget.url)}
        >
          <ExternalLink size={12} aria-hidden="true" />
          {t('console.service.open')}
        </button>
        <IconButton icon={X} label={t('console.service.closeTab')} onClick={onClose} />
      </header>
      {preview.warnings.length > 0 ? (
        <div className="service-tab-notice" role="note">
          {preview.warnings[0]}
        </div>
      ) : null}
      {!preview.navigable ? (
        <div className="service-tab-guidance" data-testid="service-tab-guidance">
          <div className="service-tab-guidance__head">
            <AlertTriangle size={16} aria-hidden="true" />
            <strong>{t('console.service.previewUnavailable')}</strong>
          </div>
          <p className="service-tab-guidance__copy">
            {t('console.service.notPreviewable')} {preview.warnings.join(' ')}
          </p>
        </div>
      ) : status === null ? (
        <div className="service-tab-checking" data-testid="service-tab-checking">
          <Spinner size={14} />
          <span>
            {t('console.service.checking', {
              host: hostName,
              port: activeService.port,
            })}
          </span>
        </div>
      ) : !status.reachable ? (
        <div className="service-tab-guidance" data-testid="service-tab-guidance">
          <div className="service-tab-guidance__head">
            <AlertTriangle size={16} aria-hidden="true" />
            <strong>
              {t('console.service.notListeningTitle', {
                port: activeService.port,
              })}
            </strong>
          </div>
          <p className="service-tab-guidance__copy">
            {status.state === 'host-offline'
              ? t('console.service.hostOfflineGuidance', {
                  host: hostName,
                  port: activeService.port,
                })
              : t('console.service.notListeningGuidance', {
                  host: hostName,
                  port: activeService.port,
                })}
          </p>
          {status.detail ? (
            <code className="service-tab-guidance__detail">{status.detail}</code>
          ) : null}
          {switchError ? <div className="field-error">{switchError}</div> : null}
          <div className="service-tab-guidance__actions">
            <button
              type="button"
              className="button button--small button--accent"
              data-testid="service-tab-recheck"
              disabled={checking}
              onClick={() => void recheckPort()}
            >
              {checking ? <Spinner size={11} /> : <RefreshCw size={12} aria-hidden="true" />}
              <span>{t('console.service.recheckPort')}</span>
            </button>
          </div>
          <ServicePresetsBar
            compact
            title={t('console.service.switchPresetTitle')}
            existingServices={existingServices}
            hostId={activeService.hostId}
            activePort={activeService.port}
            busyPort={switchingPort}
            onSelectPreset={(preset, existing) => {
              void handleSwitchPreset(preset, existing);
            }}
          />
        </div>
      ) : (
        <>
          <div className="service-tab-links">
            <span className="service-tab-link-pill">
              <span className="service-tab-link-pill__label">{t('console.service.proxyLink')}</span>
              <code>{preview.displayUrl}</code>
            </span>
            {directLocalUrl ? (
              <span className="service-tab-link-pill">
                <span className="service-tab-link-pill__label">{t('console.service.directLink')}</span>
                <code>{directLocalUrl}</code>
              </span>
            ) : null}
          </div>
          <iframe
            className="service-tab-frame"
            src={frameUrl}
            title={t('console.service.preview')}
          />
        </>
      )}
    </section>
  );
}
