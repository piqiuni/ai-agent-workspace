import { ExternalLink, Globe, X } from 'lucide-react';
import type { Host, ServiceInfo } from '../lib/api';
import { desktopBridge } from '../lib/desktop';
import { describeServicePreview } from '../lib/servicePreview';
import { IconButton } from './ui';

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
  const preview = describeServicePreview(service, host);
  const url = preview.previewUrl
    ? new URL(preview.previewUrl, window.location.origin).toString()
    : '';

  return (
    <section className="service-tab-view" aria-label={`${service.label} preview`}>
      <header className="service-tab-head">
        <Globe size={14} aria-hidden="true" />
        <span className="service-tab-title">{service.label}</span>
        <span className={`chip ${preview.mode === 'hostname' ? 'chip--ok' : 'chip--warn'}`}>
          {preview.mode === 'hostname' ? 'Hosted' : 'Hub path'}
        </span>
        <span className="service-tab-url" title={preview.displayUrl}>
          {preview.displayUrl || 'Preview unavailable'}
        </span>
        <button
          type="button"
          className="button button--small button--ghost"
          disabled={!preview.navigable}
          onClick={() => desktopBridge.openExternal(url)}
        >
          <ExternalLink size={12} aria-hidden="true" />
          Open
        </button>
        <IconButton icon={X} label="Close service tab" onClick={onClose} />
      </header>
      {preview.warnings.length > 0 ? (
        <div className="service-tab-notice" role="note">
          {preview.warnings[0]}
        </div>
      ) : null}
      {preview.navigable && url ? (
        <iframe className="service-tab-frame" src={url} title={`${service.label} preview`} />
      ) : (
        <div className="service-tab-empty">
          This service cannot be previewed. {preview.warnings.join(' ')}
        </div>
      )}
    </section>
  );
}
