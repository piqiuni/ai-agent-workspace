import { ExternalLink, Globe, X } from 'lucide-react';
import type { Host, ServiceInfo } from '../lib/api';
import { desktopBridge } from '../lib/desktop';
import { describeServicePreview } from '../lib/servicePreview';
import { IconButton } from './ui';

export function ServicePanel({
  services,
  hosts,
  activeServiceId,
  onOpenService,
  onClose,
}: {
  services: ServiceInfo[];
  hosts: Host[];
  activeServiceId: string | null;
  onOpenService: (service: ServiceInfo) => void;
  onClose: () => void;
}) {
  return (
    <aside className="artifact-panel service-panel" aria-label="Web services">
      <header className="artifact-head">
        <div className="artifact-title">
          <Globe size={13} aria-hidden="true" />
          <span>Preview</span>
        </div>
        <IconButton icon={X} label="Close preview" onClick={onClose} />
      </header>
      <div className="artifact-scroll service-panel__scroll">
        {services.length === 0 ? (
          <div className="empty-state">
            <span>No mapped services</span>
          </div>
        ) : (
          services.map((service) => {
            const host = hosts.find((entry) => entry.id === service.hostId) ?? null;
            const preview = describeServicePreview(service, host);
            const url = preview.previewUrl
              ? new URL(preview.previewUrl, window.location.origin).toString()
              : '';
            return (
              <section className="service-panel__row" key={service.id}>
                <button
                  type="button"
                  className="service-panel__main"
                  onClick={() => onOpenService(service)}
                  title={`Open ${service.label} as a tab`}
                >
                  <Globe size={13} aria-hidden="true" />
                  <span className="service-panel__label">{service.label}</span>
                  <span className="service-panel__meta">
                    {host?.name ?? service.hostId} · localhost:{service.port}
                  </span>
                  {activeServiceId === service.id ? (
                    <span className="chip chip--ok">Open</span>
                  ) : null}
                </button>
                <button
                  type="button"
                  className="button button--small button--ghost"
                  disabled={!preview.navigable}
                  onClick={() => desktopBridge.openExternal(url)}
                >
                  <ExternalLink size={12} aria-hidden="true" />
                  Open
                </button>
              </section>
            );
          })
        )}
      </div>
    </aside>
  );
}
