import { useEffect, useState } from 'react';
import '../i18n/dialogCatalogs';
import {
  Check,
  Copy,
  ExternalLink,
  Globe,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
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
import { ServicePresetsBar } from '../components/ServicePresetsBar';
import { IconButton, Spinner } from '../components/ui';
import { notifyServicesCatalogChanged } from './console/useServicesCatalog';
import { useT } from '../i18n/store';

function safeOrigin(): string {
  return typeof window !== 'undefined' && window.location?.origin
    ? window.location.origin
    : 'http://127.0.0.1';
}

export function ServicesDialog({
  hosts,
  initialHostId,
  onClose,
}: {
  hosts: Host[];
  initialHostId: string | null;
  onClose: () => void;
}) {
  const { t } = useT();
  const enabled = hosts.filter((host) => host.enabled !== false);
  const [hostId, setHostId] = useState(
    () => initialHostId ?? enabled[0]?.id ?? "",
  );
  const [port, setPort] = useState('3000');
  const [label, setLabel] = useState('');
  const [services, setServices] = useState<ServiceInfo[]>([]);
  const [statuses, setStatuses] = useState<Record<string, ServiceStatusProbe>>({});
  const [probingIds, setProbingIds] = useState<Record<string, boolean>>({});
  const [previewFor, setPreviewFor] = useState<ServiceInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [busyPresetPort, setBusyPresetPort] = useState<number | null>(null);
  const [error, setError] = useState('');

  const applyStatusesFromList = (list: ServiceInfo[]) => {
    setStatuses((current) => {
      const next = { ...current };
      for (const entry of list) {
        if (entry.status) next[entry.id] = entry.status;
      }
      return next;
    });
  };

  const probeService = async (service: ServiceInfo): Promise<ServiceStatusProbe | null> => {
    setProbingIds((current) => ({ ...current, [service.id]: true }));
    try {
      const result = await api.serviceStatus(service.hostId, service.id);
      setStatuses((current) => ({ ...current, [service.id]: result.status }));
      return result.status;
    } catch {
      return null;
    } finally {
      setProbingIds((current) => {
        const next = { ...current };
        delete next[service.id];
        return next;
      });
    }
  };

  const load = async (id: string) => {
    if (!id) {
      setServices([]);
      return;
    }
    setLoading(true);
    setError('');
    try {
      const result = await api.services(id, { probe: true });
      setServices(result.services);
      applyStatusesFromList(result.services);
    } catch (cause) {
      setError(messageOf(cause, t('dialog.services.error.load')));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load(hostId);
  }, [hostId]);

  const open = (service: ServiceInfo) => {
    setPreviewFor(service);
    void probeService(service);
  };

  const create = async () => {
    const numericPort = Number(port);
    if (!hostId || !Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535) {
      setError(t('dialog.services.error.port'));
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await api.createService(hostId, numericPort, label);
      setServices((current) => [
        result.service,
        ...current.filter((entry) => entry.id !== result.service.id),
      ]);
      setPreviewFor(result.service);
      setLabel('');
      notifyServicesCatalogChanged();
      void probeService(result.service);
    } catch (cause) {
      setError(messageOf(cause, t('dialog.services.error.open')));
    } finally {
      setBusy(false);
    }
  };

  const applyPreset = async (
    preset: ServicePortPreset,
    existing: ServiceInfo | null,
  ) => {
    setError('');
    if (existing) {
      setPort(String(preset.port));
      setLabel(preset.defaultLabel);
      open(existing);
      return;
    }
    if (!hostId) {
      setPort(String(preset.port));
      setLabel(preset.defaultLabel);
      return;
    }
    setBusyPresetPort(preset.port);
    setPort(String(preset.port));
    setLabel(preset.defaultLabel);
    try {
      const result = await api.createService(hostId, preset.port, preset.defaultLabel);
      setServices((current) => [
        result.service,
        ...current.filter((entry) => entry.id !== result.service.id),
      ]);
      setPreviewFor(result.service);
      notifyServicesCatalogChanged();
      void probeService(result.service);
    } catch (cause) {
      setError(messageOf(cause, t('dialog.services.error.open')));
    } finally {
      setBusyPresetPort(null);
    }
  };

  const remove = async (service: ServiceInfo) => {
    setBusy(true);
    setError('');
    try {
      await api.deleteService(service.hostId, service.id);
      setServices((current) => current.filter((entry) => entry.id !== service.id));
      notifyServicesCatalogChanged();
      setStatuses((current) => {
        const next = { ...current };
        delete next[service.id];
        return next;
      });
      setPreviewFor((current) => (current?.id === service.id ? null : current));
    } catch (cause) {
      setError(messageOf(cause, t('dialog.services.error.remove')));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="dialog-layer" role="presentation">
      <div
        className="dialog services-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t('dialog.services.title')}
      >
        <header className="dialog-head">
          <Globe size={14} aria-hidden="true" />
          <h2>{t('dialog.services.title')}</h2>
          <div className="dialog-head-meta" />
          {hostId ? (
            <IconButton
              icon={RefreshCw}
              label={t('dialog.services.recheckPort')}
              onClick={() => void load(hostId)}
            />
          ) : null}
          <IconButton icon={X} label={t('dialog.services.close')} onClick={onClose} />
        </header>

        <div className="dialog-body">
          <p className="dialog-hint">{t('dialog.services.description')}</p>
          <div className="form-row">
            <label className="field-label" htmlFor="service-host">
              {t('dialog.services.host')}
            </label>
            <select
              id="service-host"
              value={hostId}
              onChange={(event) => setHostId(event.target.value)}
            >
              {enabled.map((host) => (
                <option value={host.id} key={host.id}>
                  {host.name}
                </option>
              ))}
            </select>
          </div>

          <ServicePresetsBar
            existingServices={services}
            hostId={hostId || null}
            activePort={previewFor?.port ?? null}
            busyPort={busyPresetPort}
            disabled={busy}
            hint={t('dialog.services.presetsHint')}
            onSelectPreset={(preset, existing) => {
              void applyPreset(preset, existing);
            }}
          />

          <div className="form-grid">
            <input
              value={port}
              inputMode="numeric"
              placeholder={t('dialog.services.port')}
              aria-label={t('dialog.services.portField')}
              onChange={(event) => setPort(event.target.value)}
            />
            <input
              value={label}
              placeholder={t('dialog.services.label')}
              aria-label={t('dialog.services.labelField')}
              onChange={(event) => setLabel(event.target.value)}
            />
          </div>
          <div className="service-create">
            <span className="field-hint">127.0.0.1:{port || '…'}</span>
            <button
              type="button"
              className="button button--small button--accent"
              disabled={busy || !hostId}
              onClick={() => void create()}
            >
              {busy ? <Spinner size={11} /> : <Plus size={12} aria-hidden="true" />}
              {t('dialog.services.map')}
            </button>
          </div>

          {error ? <div className="field-error">{error}</div> : null}

          <div className="service-list">
            {loading ? (
              <div className="settings-loading">{t('dialog.services.loading')}</div>
            ) : services.length === 0 ? (
              <div className="settings-loading">{t('dialog.services.empty')}</div>
            ) : (
              services.map((service) => {
                const status = statuses[service.id] ?? service.status ?? null;
                const probing = Boolean(probingIds[service.id]);
                return (
                  <div className="service-row" key={service.id}>
                    <Globe size={12} aria-hidden="true" />
                    <div className="service-copy">
                      <span className="service-label">{service.label}</span>
                      <span className="service-meta">127.0.0.1:{service.port}</span>
                    </div>
                    <ServiceStatusChip status={status} probing={probing} />
                    <button
                      type="button"
                      className="button button--small button--ghost"
                      onClick={() => open(service)}
                    >
                      <ExternalLink size={12} aria-hidden="true" />
                      {t('dialog.services.preview')}
                    </button>
                    <IconButton
                      icon={Trash2}
                      label={t('dialog.services.remove', { name: service.label })}
                      variant="danger"
                      onClick={() => void remove(service)}
                    />
                  </div>
                );
              })
            )}
          </div>

          {previewFor ? (
            <PreviewConfirm
              service={previewFor}
              host={hosts.find((entry) => entry.id === previewFor.hostId) ?? null}
              status={statuses[previewFor.id] ?? previewFor.status ?? null}
              probing={Boolean(probingIds[previewFor.id])}
              onProbe={() => probeService(previewFor)}
              onCancel={() => setPreviewFor(null)}
              onOpen={(url) => {
                void desktopBridge.openExternal(url);
                setPreviewFor(null);
              }}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}

function ServiceStatusChip({
  status,
  probing,
}: {
  status: ServiceStatusProbe | null;
  probing: boolean;
}) {
  const { t } = useT();
  if (probing && !status) {
    return (
      <span className="chip service-row__status">
        <Spinner size={10} />
        {t('dialog.services.statusChecking')}
      </span>
    );
  }
  if (!status) return null;
  if (status.reachable) {
    return (
      <span className="chip chip--ok service-row__status" title={status.detail}>
        {t('dialog.services.statusListeningShort')}
      </span>
    );
  }
  if (status.state === 'host-offline') {
    return (
      <span className="chip chip--danger service-row__status" title={status.detail}>
        {t('dialog.services.statusHostOfflineShort')}
      </span>
    );
  }
  return (
    <span className="chip chip--warn service-row__status" title={status.detail}>
      {t('dialog.services.statusUnreachableShort')}
    </span>
  );
}

function PreviewConfirm({
  service,
  host,
  status,
  probing,
  onProbe,
  onCancel,
  onOpen,
}: {
  service: ServiceInfo;
  host: Host | null;
  status: ServiceStatusProbe | null;
  probing: boolean;
  onProbe: () => Promise<ServiceStatusProbe | null>;
  onCancel: () => void;
  onOpen: (url: string) => void;
}) {
  const { t } = useT();
  const [copied, setCopied] = useState(false);
  const [blockedNotice, setBlockedNotice] = useState('');
  const preview = describeServicePreview(service, host);
  const externalTarget = resolveExternalPreviewTarget(
    service,
    host,
    safeOrigin(),
    desktopBridge.hasNativeShell,
  );
  const url = externalTarget.url;
  const displayUrl = externalTarget.displayUrl || preview.displayUrl;

  useEffect(() => {
    setBlockedNotice('');
    setCopied(false);
  }, [service.id]);

  useEffect(() => {
    if (status?.reachable) {
      setBlockedNotice('');
    }
  }, [status?.reachable]);

  const handleCopy = async () => {
    if (!displayUrl) return;
    try {
      await desktopBridge.copyText(displayUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard unavailable */
    }
  };

  const handleOpenClick = async () => {
    if (!url) return;
    if (status?.reachable || status?.state === 'unsupported') {
      onOpen(url);
      return;
    }
    const fresh = await onProbe();
    if (!fresh || fresh.reachable || fresh.state === 'unsupported') {
      onOpen(url);
      return;
    }
    setBlockedNotice(
      fresh.state === 'host-offline'
        ? t('dialog.services.statusHostOffline')
        : t('dialog.services.blockedNotListening', { port: service.port }),
    );
  };

  const statusTone =
    probing && !status
      ? 'checking'
      : status?.reachable
        ? 'ok'
        : status?.state === 'host-offline'
          ? 'danger'
          : 'warn';

  const statusText =
    probing && !status
      ? t('dialog.services.statusChecking')
      : status?.reachable
        ? status.latencyMs !== null
          ? t('dialog.services.statusListeningDetail', {
              port: service.port,
              latency: status.latencyMs,
            })
          : t('dialog.services.statusListening')
        : status?.state === 'host-offline'
          ? t('dialog.services.statusHostOffline')
          : t('dialog.services.statusUnreachable', { port: service.port });

  return (
    <section className="service-preview-confirm">
      <div className="service-preview-head">
        <span
          className={`chip ${
            preview.mode === 'hostname' || externalTarget.isDirectLocal
              ? 'chip--ok'
              : 'chip--warn'
          }`}
        >
          {preview.mode === 'hostname'
            ? t('dialog.services.hosted')
            : externalTarget.isDirectLocal
              ? t('dialog.services.directLoopback')
              : t('dialog.services.hubPath')}
        </span>
        <span className="service-preview-title">{service.label}</span>
      </div>

      <div
        className={`service-status-banner service-status-banner--${statusTone}`}
        role="status"
      >
        <span className="service-status-banner__text">{statusText}</span>
        <button
          type="button"
          className="button button--small button--ghost"
          disabled={probing}
          onClick={() => void onProbe()}
        >
          {probing ? <Spinner size={11} /> : <RefreshCw size={11} aria-hidden="true" />}
          {t('dialog.services.recheckPort')}
        </button>
      </div>

      {displayUrl ? (
        <div className="service-url-box">
          <code className="service-preview-url" title={displayUrl}>
            {displayUrl}
          </code>
          <button
            type="button"
            className="button button--small button--ghost"
            onClick={() => void handleCopy()}
          >
            {copied ? (
              <Check size={12} aria-hidden="true" />
            ) : (
              <Copy size={12} aria-hidden="true" />
            )}
            {copied ? t('dialog.services.copiedUrl') : t('dialog.services.copyUrl')}
          </button>
        </div>
      ) : null}

      <ul className="service-preview-warnings">
        {preview.warnings.map((warning) => (
          <li key={warning}>{warning}</li>
        ))}
      </ul>
      {preview.viteBase ? (
        <div className="service-preview-hint">
          Vite HMR base: <code>{`--base=${preview.viteBase}`}</code>
        </div>
      ) : null}
      {blockedNotice ? (
        <div className="service-preview-feedback" role="alert">
          {blockedNotice}
        </div>
      ) : null}
      <div className="service-preview-actions">
        <button type="button" className="button button--small button--ghost" onClick={onCancel}>
          {t('common.action.cancel')}
        </button>
        {blockedNotice && preview.navigable && url ? (
          <button
            type="button"
            className="button button--small button--ghost"
            onClick={() => onOpen(url)}
          >
            {t('dialog.services.openAnyway')}
          </button>
        ) : null}
        <button
          type="button"
          className="button button--small button--accent"
          disabled={!preview.navigable || probing}
          onClick={() => void handleOpenClick()}
        >
          {probing ? <Spinner size={11} /> : <ExternalLink size={12} aria-hidden="true" />}
          {preview.navigable
            ? t('dialog.services.openPreview')
            : t('dialog.services.previewUnavailable')}
        </button>
      </div>
    </section>
  );
}

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}
