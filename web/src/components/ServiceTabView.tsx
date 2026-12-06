import { ExternalLink, Globe, X } from 'lucide-react';
import type { Host, ServiceInfo } from '../lib/api';
import { desktopBridge } from '../lib/desktop';
import {
  describeServicePreview,
  resolveExternalPreviewTarget,
} from '../lib/servicePreview';
import { IconButton } from './ui';
import { useT } from '../i18n/store';

/**
 * A service tab reuses the read-only preview policy rather than cloning
 * session state. It only owns the embedded frame and the Host-scoped warning
 * surface already computed for ServicesDialog.
 */
export function ServiceTabView({
  service,
  host,
  onClose,
}: {
  service: ServiceInfo;
  host: Host | null;
  onClose: () => void;
}) {
  const { t } = useT();
  const preview = describeServicePreview(service, host);
  const frameUrl = preview.previewUrl
    ? new URL(preview.previewUrl, window.location.origin).toString()
    : '';
  const externalTarget = resolveExternalPreviewTarget(
    service,
    host,
    window.location.origin,
    desktopBridge.hasNativeShell,
  );

  return (
    <section className="service-tab-view" aria-label={t('console.service.preview')}>
      <header className="service-tab-head">
        <Globe size={14} aria-hidden="true" />
        <span className="service-tab-title">{service.label}</span>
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
          disabled={!preview.navigable || !externalTarget.url}
          onClick={() => desktopBridge.openExternal(externalTarget.url)}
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
      {preview.navigable && frameUrl ? (
        <iframe
          className="service-tab-frame"
          src={frameUrl}
          title={t('console.service.preview')}
        />
      ) : (
        <div className="service-tab-empty">
          {t('console.service.notPreviewable')} {preview.warnings.join(' ')}
        </div>
      )}
    </section>
  );
}
