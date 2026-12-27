import { useCallback, useEffect, useState } from 'react';
import { RefreshCw, ShieldCheck, Smartphone } from 'lucide-react';
import {
  api,
  ApiError,
  type DevicePairingDescriptor,
  type DevicePairingRequest,
  type DeviceRegistryResponse,
  type Host,
  type PairingScopeEntry,
  type RemoteEntryDescriptor,
  type User,
} from '../../lib/api';
import { normalizePairingScope, pairingScopeHasEntry } from '../../lib/devicePairing';
import { PROVIDER_IDS } from '../../../../server/src/contracts.js';
import { useT } from '../../i18n/store';
import { setPendingSettingsGroup } from '../settings/view';
import { MobileAppDownloadGuideCard } from '../settings/MobileAppDownloadGuideCard';
import { NodesDeviceSlotsList } from './NodesDeviceSlotsList';
import { NodesPairingTransportTabs } from './NodesPairingTransportTabs';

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
  const [remoteEntry, setRemoteEntry] = useState<RemoteEntryDescriptor | null>(null);
  const [pairingCode, setPairingCode] = useState<string | null>(null);
  const [pairingScope, setPairingScope] = useState<PairingScopeEntry[]>([]);
  const [pairingBusy, setPairingBusy] = useState(false);
  const [pairingError, setPairingError] = useState('');
  const [requests, setRequests] = useState<DevicePairingRequest[]>([]);
  const [registry, setRegistry] = useState<DeviceRegistryResponse | null>(null);
  const [registryBusy, setRegistryBusy] = useState(false);

  const loadPairing = useCallback(async () => {
    try {
      const [descriptor, entry] = await Promise.all([
        api.devicePairing(),
        api.remoteEntry().catch(() => null),
      ]);
      setPairing(descriptor);
      setRemoteEntry(entry?.boundary && entry?.gateway ? entry : null);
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

  const selectAllCommonScope = () => {
    const entries: PairingScopeEntry[] = [
      ...hosts.filter((h) => h.enabled !== false).map((h) => ({ type: 'host' as const, id: h.id })),
      ...PROVIDER_IDS.map((id) => ({ type: 'provider' as const, id })),
    ];
    setPairingScope(normalizePairingScope(entries));
  };

  const createPairingIntent = async () => {
    if (pairingBusy || pairingScope.length === 0) return;
    setPairingBusy(true);
    setPairingError('');
    try {
      const descriptor = await api.createDevicePairingIntent(pairingScope);
      setPairing(descriptor);
      setPairingCode(descriptor.pending?.code ?? null);
    } catch (cause) {
      setPairingError(messageOf(cause, t('shell.nodes.pairing.error')));
    } finally {
      setPairingBusy(false);
    }
  };

  const cancelPairingIntent = async () => {
    if (pairingBusy) return;
    setPairingBusy(true);
    setPairingError('');
    try {
      const descriptor = await api.cancelDevicePairingIntent();
      setPairing(descriptor);
      setPairingCode(null);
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

  return (
    <section
      className="canvas-card nodes-pairing-card"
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
              setPendingSettingsGroup('devices');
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

      <MobileAppDownloadGuideCard
        compact
        gatewayPort={remoteEntry?.gateway?.port ?? 8060}
        onOpenFullGuide={() => {
          setPendingSettingsGroup('devices');
          onOpenSettings();
        }}
      />

      {pairingError ? <div className="field-error">{pairingError}</div> : null}

      <div className="nodes-pairing-grid">
        <NodesPairingTransportTabs
          hosts={hosts}
          pairing={pairing}
          remoteEntry={remoteEntry}
          pairingCode={pairingCode}
          pairingScope={pairingScope}
          pairingBusy={pairingBusy}
          onToggleScope={toggleScopeEntry}
          onSelectAllScope={selectAllCommonScope}
          onCreateIntent={() => void createPairingIntent()}
          onCancelIntent={() => void cancelPairingIntent()}
        />

        <NodesDeviceSlotsList
          isAdmin={isAdmin}
          hosts={hosts}
          requests={requests}
          devices={registry?.devices ?? []}
          registryBusy={registryBusy}
          onApprove={(req) => void approveRequest(req)}
          onDeny={(id) => void denyRequest(id)}
          onRevoke={(id) => void revokeDevice(id)}
        />
      </div>
    </section>
  );
}
