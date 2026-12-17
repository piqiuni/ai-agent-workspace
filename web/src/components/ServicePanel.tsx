import { ExternalLink, Globe, X } from 'lucide-react';
import type { Host, ServiceInfo } from '../lib/api';
import { desktopBridge } from '../lib/desktop';
import {
  describeServicePreview,
  resolveExternalPreviewTarget,
} from '../lib/servicePreview';
import { IconButton } from './ui';
import { useT } from '../i18n/store';
import '../i18n/settingsCatalogs';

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
  const { t } = useT();
  const safeServices = Array.isArray(services) ? services : [];
  const safeHosts = Array.isArray(hosts) ? hosts : [];
  return (
    <aside className="artifact-panel service-panel" aria-label={t('settings.section.webServices')}>
      <header className="artifact-head">
        <div className="artifact-title">
          <Globe size={13} aria-hidden="true" />
          <span>{t('console.service.preview')}</span>
        </div>
        <IconButton icon={X} label={t('console.service.closePreview')} onClick={onClose} />
      </header>
      <div className="artifact-scroll service-panel__scroll">
        {safeServices.length === 0 ? (
          <div className="empty-state">
            <span>{t('console.service.empty')}</span>
          </div>
        ) : (
          safeServices.map((service) => {
            const host = safeHosts.find((entry) => entry.id === service.hostId) ?? null;
            const preview = describeServicePreview(service, host);
            const externalTarget = resolveExternalPreviewTarget(
              service,
              host,
              window.location.origin,
              desktopBridge.hasNativeShell,
            );
            const url = externalTarget.url;
            return (
              <section className="service-panel__row" key={service.id} data-current={activeServiceId === service.id}>
                <button
                  type="button"
                  className="service-panel__main"
                  aria-current={activeServiceId === service.id ? 'page' : undefined}
                  onClick={() => onOpenService(service)}
                  title={t('console.service.openAsTab', { name: service.label })}
                >
                  <Globe size={16} aria-hidden="true" />
                  <span className="service-panel__label">{service.label}</span>
                  <span className="service-panel__meta" title={host?.name ?? service.hostId}>{host?.name ?? service.hostId}</span>
                  <span className="service-panel__port">:{service.port}</span>
                </button>
                <button
                  type="button"
                  className="icon-button service-panel__external"
                  aria-label={`${t('common.contextMenu.openInBrowser')} · ${service.label}`}
                  title={t(preview.navigable ? 'common.contextMenu.openInBrowser' : 'console.service.previewUnavailable')}
                  disabled={!preview.navigable}
                  onClick={() => desktopBridge.openExternal(url)}
                >
                  <ExternalLink size={15} aria-hidden="true" />
                </button>
              </section>
            );
          })
        )}
      </div>
    </aside>
  );
}
