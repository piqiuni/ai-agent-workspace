import { useEffect, useState } from 'react';
import '../i18n/dialogCatalogs';
import { ExternalLink, Globe, Plus, Trash2, X } from 'lucide-react';
import { api, ApiError, type Host, type ServiceInfo } from '../lib/api';
import { desktopBridge } from '../lib/desktop';
import { describeServicePreview } from '../lib/servicePreview';
import { IconButton, Spinner } from '../components/ui';
import { useT } from '../i18n/store';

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
  const [previewFor, setPreviewFor] = useState<ServiceInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = async (id: string) => {
    if (!id) {
      setServices([]);
      return;
    }
    setLoading(true);
    setError('');
    try {
      const result = await api.services(id);
      setServices(result.services);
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
    } catch (cause) {
      setError(messageOf(cause, t('dialog.services.error.open')));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (service: ServiceInfo) => {
    setBusy(true);
    setError('');
    try {
      await api.deleteService(service.hostId, service.id);
      setServices((current) => current.filter((entry) => entry.id !== service.id));
      setPreviewFor((current) => current?.id === service.id ? null : current);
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
            <span className="field-hint">localhost:{port || '…'}</span>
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
              services.map((service) => (
                <div className="service-row" key={service.id}>
                  <Globe size={12} aria-hidden="true" />
                  <div className="service-copy">
                    <span className="service-label">{service.label}</span>
                    <span className="service-meta">localhost:{service.port}</span>
                  </div>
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
              ))
            )}
          </div>

          {previewFor ? (
            <PreviewConfirm
              service={previewFor}
              host={hosts.find((entry) => entry.id === previewFor.hostId) ?? null}
              onCancel={() => setPreviewFor(null)}
              onOpen={(url) => {
                desktopBridge.openExternal(url);
                setPreviewFor(null);
              }}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}

function PreviewConfirm({
  service,
  host,
  onCancel,
  onOpen,
}: {
  service: ServiceInfo;
  host: Host | null;
  onCancel: () => void;
  onOpen: (url: string) => void;
}) {
  const { t } = useT();
  const preview = describeServicePreview(service, host);
  const url = preview.previewUrl
    ? new URL(preview.previewUrl, window.location.origin).toString()
    : '';
  return (
    <section className="service-preview-confirm">
      <div className="service-preview-head">
        <span className={`chip ${preview.mode === 'hostname' ? 'chip--ok' : 'chip--warn'}`}>
          {preview.mode === 'hostname'
            ? t('dialog.services.hosted')
            : t('dialog.services.hubPath')}
        </span>
        <span className="service-preview-title">{service.label}</span>
        <span className="service-preview-url" title={preview.displayUrl}>
          {preview.displayUrl || t('dialog.services.previewUnavailable')}
        </span>
      </div>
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
      <div className="service-preview-actions">
        <button type="button" className="button button--small button--ghost" onClick={onCancel}>
          {t('common.action.cancel')}
        </button>
        <button
          type="button"
          className="button button--small button--accent"
          disabled={!preview.navigable}
          onClick={() => onOpen(url)}
        >
          <ExternalLink size={12} aria-hidden="true" />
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
