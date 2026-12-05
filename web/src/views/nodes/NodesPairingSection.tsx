import { useCallback, useEffect, useState } from 'react';
import {
  Ban,
  Check,
  Copy,
  KeyRound,
  RefreshCw,
  ShieldCheck,
  Smartphone,
} from 'lucide-react';
import {
  api,
  ApiError,
  type DevicePairingDescriptor,
  type DevicePairingRequest,
  type DeviceRegistryResponse,
  type Host,
  type PairingScopeEntry,
  type User,
} from '../../lib/api';
import { desktopBridge } from '../../lib/desktop';
import {
  describeDevicePairingView,
  describePairingScope,
  deviceGrants,
  grantScopeEntry,
  normalizePairingScope,
  pairingScopeHasEntry,
  requestScopeLabel,
} from '../../lib/devicePairing';
import { formatRelative } from '../../lib/format';
import { PROVIDER_AUTH_LABELS } from '../../lib/providerAuth';
import { PROVIDER_IDS } from '../../../../server/src/contracts.js';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import { setPendingSettingsGroup } from '../settings/view';

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError && cause.message) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

export function NodesPairingSection({
  user,
  hosts,
  onOpenSettings,
}: {
  user: User;
  hosts: Host[];
  onOpenSettings: () => void;
}) {
  const { t } = useT();
  const isAdmin = user.role === 'admin';
  const [pairing, setPairing] = useState<DevicePairingDescriptor | null>(null);
  const [pairingCode, setPairingCode] = useState<string | null>(null);
  const [pairingCopied, setPairingCopied] = useState(false);
  const [pairingScope, setPairingScope] = useState<PairingScopeEntry[]>([]);
  const [pairingBusy, setPairingBusy] = useState(false);
  const [pairingError, setPairingError] = useState('');
  const [requests, setRequests] = useState<DevicePairingRequest[]>([]);
  const [registry, setRegistry] = useState<DeviceRegistryResponse | null>(null);
  const [registryBusy, setRegistryBusy] = useState(false);

  const loadPairing = useCallback(async () => {
    try {
      const descriptor = await api.devicePairing();
      setPairing(descriptor);
      setPairingError('');
    } catch (cause) {
      setPairingError(messageOf(cause, t('shell.nodes.pairing.error')));
    }
    if (!isAdmin) return;
    setRegistryBusy(true);
    try {
      const [requestsRes, devicesRes] = await Promise.all([
        api.devicePairingRequests(),
        api.devices(),
      ]);
      setRequests(requestsRes.requests);
      setRegistry(devicesRes);
    } catch (cause) {
      setPairingError(messageOf(cause, t('shell.nodes.pairing.error')));
    } finally {
      setRegistryBusy(false);
    }
  }, [isAdmin, t]);

  useEffect(() => {
    void loadPairing();
  }, [loadPairing]);

  const toggleScopeEntry = (entry: PairingScopeEntry) => {
    setPairingScope((current) => {
      if (pairingScopeHasEntry(current, entry)) {
        return current.filter(
          (item) => !(item.type === entry.type && item.id === entry.id),
        );
      }
      return normalizePairingScope([...current, entry]);
    });
  };

  const createPairingIntent = async () => {
    if (pairingBusy || pairingScope.length === 0) return;
    setPairingBusy(true);
    setPairingError('');
    try {
      const descriptor = await api.createDevicePairingIntent(pairingScope);
      setPairing(descriptor);
      setPairingCode(descriptor.pending?.code ?? null);
      setPairingCopied(false);
    } catch (cause) {
      setPairingError(messageOf(cause, t('shell.nodes.pairing.error')));
    } finally {
      setPairingBusy(false);
    }
  };

  const approveRequest = async (request: DevicePairingRequest) => {
    if (registryBusy) return;
    setRegistryBusy(true);
    setPairingError('');
    try {
      await api.approveDevicePairingRequest(request.id, request.requestedScope);
      await loadPairing();
    } catch (cause) {
      setPairingError(messageOf(cause, t('shell.nodes.pairing.error')));
    } finally {
      setRegistryBusy(false);
    }
  };

  const denyRequest = async (requestId: string) => {
    if (registryBusy) return;
    setRegistryBusy(true);
    setPairingError('');
    try {
      await api.denyDevicePairingRequest(requestId);
      await loadPairing();
    } catch (cause) {
      setPairingError(messageOf(cause, t('shell.nodes.pairing.error')));
    } finally {
      setRegistryBusy(false);
    }
  };

  const revokeDevice = async (deviceId: string) => {
    if (registryBusy) return;
    setRegistryBusy(true);
    setPairingError('');
    try {
      await api.revokeDevice(deviceId);
      await loadPairing();
    } catch (cause) {
      setPairingError(messageOf(cause, t('shell.nodes.pairing.error')));
    } finally {
      setRegistryBusy(false);
    }
  };

  const pairingView = pairing
    ? describeDevicePairingView(pairing, Date.now(), t)
    : null;
  const devices = registry?.devices ?? [];

  return (
    <section
      className="canvas-card"
      aria-label={t('shell.nodes.section.pairing')}
    >
      <header className="canvas-card__head">
        <div className="canvas-card__title-group">
          <Smartphone size={14} aria-hidden="true" />
          <h2 className="canvas-card__title">
            {t('shell.nodes.section.pairing')}
          </h2>
        </div>
        <div className="canvas-card__actions">
          <button
            type="button"
            className="button button--small button--ghost"
            onClick={() => void loadPairing()}
          >
            <RefreshCw size={12} aria-hidden="true" />
            <span>{t('common.action.refresh')}</span>
          </button>
          <button
            type="button"
            className="button button--small button--ghost"
            data-testid="nodes-open-security-settings"
            onClick={() => {
              setPendingSettingsGroup('security');
              onOpenSettings();
            }}
          >
            <ShieldCheck size={12} aria-hidden="true" />
            <span>{t('shell.nodes.pairing.manageInSettings')}</span>
          </button>
        </div>
      </header>

      <p className="canvas-note" data-testid="nodes-pairing-intro">
        {t('shell.nodes.pairing.intro')}
      </p>

      {pairingError ? <div className="field-error">{pairingError}</div> : null}

      <div className="nodes-pairing-grid">
        <div className="nodes-pairing-box">
          <h3 className="nodes-pairing-box__title">
            {t('shell.nodes.pairing.status')}
          </h3>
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

          <div className="nodes-scope-checks">
            {hosts.map((host) => (
              <label className="nodes-scope-check" key={`host:${host.id}`}>
                <input
                  type="checkbox"
                  checked={pairingScopeHasEntry(pairingScope, {
                    type: 'host',
                    id: host.id,
                  })}
                  onChange={() =>
                    toggleScopeEntry({ type: 'host', id: host.id })
                  }
                />
                <span>{host.name}</span>
              </label>
            ))}
            {PROVIDER_IDS.map((provider) => (
              <label
                className="nodes-scope-check"
                key={`provider:${provider}`}
              >
                <input
                  type="checkbox"
                  checked={pairingScopeHasEntry(pairingScope, {
                    type: 'provider',
                    id: provider,
                  })}
                  onChange={() =>
                    toggleScopeEntry({ type: 'provider', id: provider })
                  }
                />
                <span>{PROVIDER_AUTH_LABELS[provider]}</span>
              </label>
            ))}
          </div>

          <div className="canvas-card__actions">
            <button
              type="button"
              className="button button--small"
              disabled={pairingBusy || pairingScope.length === 0}
              onClick={() => void createPairingIntent()}
            >
              {pairingBusy ? (
                <Spinner size={11} />
              ) : (
                <KeyRound size={11} aria-hidden="true" />
              )}
              <span>{t('common.action.createPairingIntent')}</span>
            </button>
          </div>

          {pairingCode ? (
            <div className="canvas-row">
              <code className="canvas-code">{pairingCode}</code>
              <button
                type="button"
                className="button button--small button--ghost"
                onClick={() => {
                  void desktopBridge.copyText(pairingCode).then(() => {
                    setPairingCopied(true);
                  });
                }}
              >
                <Copy size={11} aria-hidden="true" />
                <span>
                  {pairingCopied
                    ? t('common.action.copied')
                    : t('common.action.copy')}
                </span>
              </button>
            </div>
          ) : null}
        </div>

        <div className="nodes-pairing-box">
          <h3 className="nodes-pairing-box__title">
            {t('shell.nodes.pairing.pendingRequests', {
              count: requests.length,
            })}
          </h3>
          {!isAdmin ? (
            <p className="canvas-note">{t('shell.nodes.pairing.adminHint')}</p>
          ) : requests.length === 0 ? (
            <p className="canvas-note">{t('shell.nodes.pairing.noRequests')}</p>
          ) : (
            <div className="canvas-list">
              {requests.map((request) => (
                <div className="canvas-row" key={request.id}>
                  <div className="canvas-row__main">
                    <div className="canvas-row__head">
                      <code className="canvas-code">
                        {request.keyFingerprint}
                      </code>
                      <span className="canvas-chip">{request.status}</span>
                    </div>
                    <p className="canvas-row__meta">
                      {requestScopeLabel(request, hosts)} ·{' '}
                      {formatRelative(request.submittedAt)}
                    </p>
                  </div>
                  <div className="canvas-row__actions">
                    <button
                      type="button"
                      className="button button--small"
                      disabled={registryBusy}
                      onClick={() => void approveRequest(request)}
                    >
                      <Check size={11} aria-hidden="true" />
                      <span>{t('settings.security.deviceApprove')}</span>
                    </button>
                    <button
                      type="button"
                      className="button button--small button--ghost"
                      disabled={registryBusy}
                      onClick={() => void denyRequest(request.id)}
                    >
                      <Ban size={11} aria-hidden="true" />
                      <span>{t('settings.security.deviceDeny')}</span>
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          <h3 className="nodes-pairing-box__title">
            {t('shell.nodes.pairing.pairedDevices', {
              count: devices.length,
            })}
          </h3>
          {!isAdmin ? null : devices.length === 0 ? (
            <p className="canvas-note">{t('shell.nodes.pairing.noDevices')}</p>
          ) : (
            <div className="canvas-list">
              {devices.map((device) => {
                const activeScope = normalizePairingScope(
                  deviceGrants(device.grants)
                    .filter((grant) => !grant.revokedAt)
                    .map(grantScopeEntry)
                    .filter(
                      (entry): entry is NonNullable<typeof entry> =>
                        entry !== null,
                    ),
                );
                return (
                  <div className="canvas-row" key={device.id}>
                    <div className="canvas-row__main">
                      <div className="canvas-row__head">
                        <span className="canvas-row__title">
                          {device.displayLabel || device.id}
                        </span>
                        <span className="canvas-chip">{device.status}</span>
                      </div>
                      <p className="canvas-row__meta">
                        {describePairingScope(activeScope, hosts) ||
                          t('settings.security.deviceGrantsEmpty')}
                      </p>
                    </div>
                    <button
                      type="button"
                      className="button button--small button--ghost"
                      disabled={registryBusy || device.status === 'revoked'}
                      onClick={() => void revokeDevice(device.id)}
                    >
                      <Ban size={11} aria-hidden="true" />
                      <span>{t('settings.security.deviceRevoke')}</span>
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
