import { useEffect, useState } from 'react';
import { ExternalLink, Globe, Plus, Trash2, X } from 'lucide-react';
import { api, ApiError, type Host, type ServiceInfo } from '../lib/api';
import { desktopBridge } from '../lib/desktop';
import { IconButton, Spinner } from '../components/ui';

export function ServicesDialog({
  hosts,
  initialHostId,
  onClose,
}: {
  hosts: Host[];
  initialHostId: string | null;
  onClose: () => void;
}) {
  const enabled = hosts.filter((host) => host.enabled !== false);
  const [hostId, setHostId] = useState(
    () => initialHostId ?? enabled[0]?.id ?? "",
  );
  const [port, setPort] = useState('3000');
  const [label, setLabel] = useState('');
  const [services, setServices] = useState<ServiceInfo[]>([]);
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
      setError(messageOf(cause, 'Could not load services'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load(hostId);
  }, [hostId]);

  const open = (service: ServiceInfo) => {
    const url = service.publicUrl ?? new URL(service.url, window.location.origin).toString();
    desktopBridge.openExternal(url);
  };

  const create = async () => {
    const numericPort = Number(port);
    if (!hostId || !Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535) {
      setError('Port must be between 1 and 65535');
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
      setLabel('');
      open(result.service);
    } catch (cause) {
      setError(messageOf(cause, 'Could not open the service'));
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
    } catch (cause) {
      setError(messageOf(cause, 'Could not remove the service'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="dialog-layer" role="presentation">
      <div className="dialog services-dialog" role="dialog" aria-modal="true" aria-label="Web services">
        <header className="dialog-head">
          <Globe size={14} aria-hidden="true" />
          <h2>Web services</h2>
          <div className="dialog-head-meta" />
          <IconButton icon={X} label="Close web services" onClick={onClose} />
        </header>

        <div className="dialog-body">
          <div className="form-row">
            <label className="field-label" htmlFor="service-host">Host</label>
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
              placeholder="Port"
              aria-label="Service port"
              onChange={(event) => setPort(event.target.value)}
            />
            <input
              value={label}
              placeholder="Label"
              aria-label="Service label"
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
              Open
            </button>
          </div>

          {error ? <div className="field-error">{error}</div> : null}

          <div className="service-list">
            {loading ? (
              <div className="settings-loading">Loading services</div>
            ) : services.length === 0 ? (
              <div className="settings-loading">No mapped services</div>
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
                    Open
                  </button>
                  <IconButton
                    icon={Trash2}
                    label={`Remove ${service.label}`}
                    variant="danger"
                    onClick={() => void remove(service)}
                  />
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}
