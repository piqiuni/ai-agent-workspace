import { useMemo, useState } from 'react';
import { Globe, Plus, RefreshCw } from 'lucide-react';
import {
  api,
  ApiError,
  type Host,
  type ServiceInfo,
  type ServiceStatusProbe,
} from '../../lib/api';
import { ServicePresetsBar } from '../../components/ServicePresetsBar';
import type { ServicePortPreset } from '../../lib/servicePresets';
import { Spinner } from '../../components/ui';
import { notifyServicesCatalogChanged } from '../console/useServicesCatalog';
import { useT } from '../../i18n/store';

export interface NodesWebServicesCardProps {
  hosts: Host[];
  services: ServiceInfo[];
  onOpenServiceTab: (service: ServiceInfo) => void;
  onOpenServices: () => void;
  onRefreshServices?: () => void;
}

function errorMessage(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError && cause.message) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

export function NodesWebServicesCard({
  hosts,
  services,
  onOpenServiceTab,
  onOpenServices,
  onRefreshServices,
}: NodesWebServicesCardProps) {
  const { t } = useT();
  const enabledHosts = useMemo(
    () => hosts.filter((host) => host.enabled !== false),
    [hosts],
  );
  const [selectedHostId, setSelectedHostId] = useState<string>('');
  const [createdServices, setCreatedServices] = useState<ServiceInfo[]>([]);
  const [statuses, setStatuses] = useState<Record<string, ServiceStatusProbe>>({});
  const [probingIds, setProbingIds] = useState<Record<string, boolean>>({});
  const [busyPort, setBusyPort] = useState<number | null>(null);
  const [feedback, setFeedback] = useState('');

  const effectiveHostId =
    selectedHostId && enabledHosts.some((host) => host.id === selectedHostId)
      ? selectedHostId
      : (enabledHosts[0]?.id ?? '');

  const displayServices = useMemo(() => {
    const merged = new Map<string, ServiceInfo>();
    for (const svc of services) merged.set(svc.id, svc);
    for (const svc of createdServices) merged.set(svc.id, svc);
    return Array.from(merged.values());
  }, [services, createdServices]);

  const hostById = useMemo(
    () => new Map(hosts.map((host) => [host.id, host])),
    [hosts],
  );

  const probeOne = async (service: ServiceInfo): Promise<ServiceStatusProbe | null> => {
    setProbingIds((prev) => ({ ...prev, [service.id]: true }));
    try {
      const res = await api.serviceStatus(service.hostId, service.id);
      setStatuses((prev) => ({ ...prev, [service.id]: res.status }));
      return res.status;
    } catch {
      return null;
    } finally {
      setProbingIds((prev) => {
        const next = { ...prev };
        delete next[service.id];
        return next;
      });
    }
  };

  const handleSelectPreset = async (
    preset: ServicePortPreset,
    existing: ServiceInfo | null,
  ) => {
    if (!effectiveHostId) {
      onOpenServices();
      return;
    }
    if (existing) {
      await probeOne(existing);
      onOpenServiceTab(existing);
      return;
    }
    setBusyPort(preset.port);
    setFeedback(t('shell.nodes.services.presetCreating', { port: preset.port }));
    try {
      const res = await api.createService(effectiveHostId, preset.port, preset.defaultLabel);
      setCreatedServices((prev) => [
        res.service,
        ...prev.filter((item) => item.id !== res.service.id),
      ]);
      notifyServicesCatalogChanged();
      onRefreshServices?.();
      await probeOne(res.service);
      setFeedback(t('shell.nodes.services.presetCreated', { port: preset.port }));
    } catch (cause) {
      setFeedback(errorMessage(cause, t('dialog.services.error.open')));
    } finally {
      setBusyPort(null);
    }
  };

  return (
    <section
      className="canvas-card"
      aria-label={t('shell.nodes.section.services')}
    >
      <header className="canvas-card__head">
        <div className="canvas-card__title-group">
          <Globe size={14} aria-hidden="true" />
          <h2 className="canvas-card__title">
            {t('shell.nodes.section.services')}
          </h2>
        </div>
        <div className="canvas-card__actions">
          <span className="canvas-chip">
            {t('shell.nodes.services.count', { count: displayServices.length })}
          </span>
          <button
            type="button"
            className="button button--small"
            onClick={onOpenServices}
          >
            <Plus size={12} aria-hidden="true" />
            <span>{t('shell.nodes.services.manage')}</span>
          </button>
        </div>
      </header>

      <p className="canvas-note" data-testid="nodes-web-services-intro">
        {t('shell.nodes.services.intro')}
      </p>

      <div className="nodes-services-presets-wrap">
        {enabledHosts.length > 1 ? (
          <div className="nodes-services-host-pick">
            <label htmlFor="nodes-services-host-select">
              {t('shell.nodes.services.presetHostLabel')}
            </label>
            <select
              id="nodes-services-host-select"
              value={effectiveHostId}
              onChange={(event) => setSelectedHostId(event.target.value)}
            >
              {enabledHosts.map((host) => (
                <option key={host.id} value={host.id}>
                  {host.name}
                </option>
              ))}
            </select>
          </div>
        ) : null}
        <ServicePresetsBar
          compact
          existingServices={displayServices}
          hostId={effectiveHostId || null}
          busyPort={busyPort}
          onSelectPreset={(preset, existing) => {
            void handleSelectPreset(preset, existing);
          }}
        />
        {feedback ? (
          <p className="canvas-note" role="status">
            {feedback}
          </p>
        ) : null}
      </div>

      {displayServices.length === 0 ? (
        <p className="canvas-note">{t('shell.nodes.services.empty')}</p>
      ) : (
        <div className="canvas-list">
          {displayServices.map((service) => {
            const host = hostById.get(service.hostId) ?? null;
            const probe = statuses[service.id] ?? service.status ?? null;
            const probing = Boolean(probingIds[service.id]);
            const directHint =
              host?.kind === 'local'
                ? ` · ${service.directUrl ?? `http://127.0.0.1:${service.port}/`}`
                : '';
            return (
              <article className="canvas-row" key={service.id}>
                <div className="canvas-row__main">
                  <div className="canvas-row__head">
                    <span className="canvas-row__title">{service.label}</span>
                    <code className="canvas-code">:{service.port}</code>
                    {probing ? (
                      <span className="canvas-chip">
                        <Spinner size={10} />
                        <span>{t('dialog.services.statusChecking')}</span>
                      </span>
                    ) : probe ? (
                      <span
                        className={
                          probe.reachable
                            ? 'canvas-chip canvas-chip--ok'
                            : probe.state === 'host-offline'
                              ? 'canvas-chip canvas-chip--danger'
                              : 'canvas-chip canvas-chip--warn'
                        }
                        title={probe.detail}
                      >
                        {probe.reachable
                          ? t('dialog.services.statusListeningShort')
                          : probe.state === 'host-offline'
                            ? t('dialog.services.statusHostOfflineShort')
                            : t('dialog.services.statusUnreachableShort')}
                      </span>
                    ) : null}
                  </div>
                  <p className="canvas-row__meta">
                    {(host?.name ?? service.hostId)} ·{' '}
                    {(service.publicUrl ?? service.url) + directHint}
                  </p>
                </div>
                <div className="canvas-row__actions">
                  <button
                    type="button"
                    className="button button--small button--ghost"
                    disabled={probing}
                    onClick={() => void probeOne(service)}
                  >
                    <RefreshCw size={12} aria-hidden="true" />
                    <span>{t('dialog.services.recheckPort')}</span>
                  </button>
                  <button
                    type="button"
                    className="button button--small"
                    onClick={() => onOpenServiceTab(service)}
                  >
                    <Globe size={12} aria-hidden="true" />
                    <span>{t('shell.nodes.services.openTab')}</span>
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
