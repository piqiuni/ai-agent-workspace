import { useEffect, useState } from 'react';
import {
  api,
  ApiError,
  type DevicePairingDescriptor,
  type DevicePairingRequest,
  type DeviceRegistryResponse,
  type PairingScopeEntry,
  type RemoteEntryDescriptor,
} from '../../../lib/api';
import { desktopBridge } from '../../../lib/desktop';
import {
  dedupePairingWarnings,
  describeDevicePairingView,
  isPairingScopeSubset,
  normalizePairingScope,
  pairingErrorCodeOf,
  pairingIntentError,
  togglePairingApprovalScope,
  togglePairingScopeEntry,
} from '../../../lib/devicePairing';
import type { Translator } from '../../../i18n/store';
import { messageOf } from './helpers';

export function useSettingsDevices({
  admin,
  t,
}: {
  admin: boolean;
  t: Translator['t'];
}) {
  const [remoteEntry, setRemoteEntry] = useState<RemoteEntryDescriptor | null>(null);
  const [remoteEntryError, setRemoteEntryError] = useState('');
  const [devicePairing, setDevicePairing] = useState<DevicePairingDescriptor | null>(null);
  const [devicePairingError, setDevicePairingError] = useState('');
  const [devicePairingErrorCode, setDevicePairingErrorCode] = useState('');
  const [pairingScope, setPairingScope] = useState<PairingScopeEntry[]>([]);
  const [pairingCode, setPairingCode] = useState('');
  const [pairingCopied, setPairingCopied] = useState(false);
  const [pairingBusy, setPairingBusy] = useState(false);
  const [devicePairingRequests, setDevicePairingRequests] = useState<DevicePairingRequest[]>([]);
  const [deviceRegistry, setDeviceRegistry] = useState<DeviceRegistryResponse | null>(null);
  const [deviceRegistryBusy, setDeviceRegistryBusy] = useState(false);
  const [deviceRegistryError, setDeviceRegistryError] = useState('');
  const [deviceApprovalScopes, setDeviceApprovalScopes] = useState<
    Record<string, PairingScopeEntry[]>
  >({});
  const [deviceApproveFor, setDeviceApproveFor] = useState<string | null>(null);
  const [deviceDenyFor, setDeviceDenyFor] = useState<string | null>(null);
  const [deviceRevokeFor, setDeviceRevokeFor] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void api
      .remoteEntry()
      .then((entry) => {
        if (active) setRemoteEntry(entry);
      })
      .catch((cause: unknown) => {
        if (active) {
          setRemoteEntryError(messageOf(cause, t('settings.error.loadRemoteEntry')));
        }
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    void api
      .devicePairing()
      .then((descriptor) => {
        if (active) setDevicePairing(descriptor);
      })
      .catch((cause: unknown) => {
        if (active) {
          setDevicePairingError(messageOf(cause, t('settings.error.loadDevicePairing')));
          setDevicePairingErrorCode(pairingErrorCodeOf(cause));
        }
      });
    return () => {
      active = false;
    };
  }, []);

  const loadDeviceRegistry = async () => {
    setDeviceRegistryBusy(true);
    setDeviceRegistryError('');
    try {
      const requests = await api.devicePairingRequests();
      const registry = await api.devices();
      setDevicePairingRequests(requests.requests);
      setDeviceRegistry(registry);
    } catch (cause) {
      setDeviceRegistryError(messageOf(cause, t('settings.error.loadDeviceRegistry')));
    } finally {
      setDeviceRegistryBusy(false);
    }
  };

  useEffect(() => {
    if (!admin) return;
    void loadDeviceRegistry();
  }, [admin]);

  const togglePairingScope = (entry: PairingScopeEntry) => {
    setPairingScope((current) => togglePairingScopeEntry(current, entry));
    setDevicePairingError('');
    setDevicePairingErrorCode('');
  };

  const createPairingIntent = async (requestedScope: readonly PairingScopeEntry[]) => {
    if (requestedScope.length === 0) {
      setDevicePairingError(t('settings.security.pairingScopeRequired'));
      setDevicePairingErrorCode('');
      return;
    }
    setPairingBusy(true);
    setDevicePairingError('');
    setDevicePairingErrorCode('');
    try {
      const descriptor = await api.createDevicePairingIntent(requestedScope);
      setDevicePairing(
        descriptor.pending
          ? {
              ...descriptor,
              pending: { ...descriptor.pending, code: '' },
            }
          : descriptor,
      );
      setPairingCode(descriptor.pending?.code ?? '');
      setPairingCopied(false);
    } catch (cause) {
      setDevicePairingError(
        cause instanceof ApiError
          ? pairingIntentError(cause.status, cause.message, t)
          : messageOf(cause, t('settings.error.createPairingIntent')),
      );
      setDevicePairingErrorCode(pairingErrorCodeOf(cause));
    } finally {
      setPairingBusy(false);
    }
  };

  const toggleDeviceApprovalScope = (requestId: string, entry: PairingScopeEntry) => {
    const request = devicePairingRequests.find((current) => current.id === requestId);
    if (!request) return;
    setDeviceApprovalScopes((current) => ({
      ...current,
      [requestId]: togglePairingApprovalScope(
        request.requestedScope,
        current[requestId] ?? [],
        entry,
      ),
    }));
    setDeviceRegistryError('');
  };

  const changeDevices = async (
    write: () => Promise<unknown>,
    errorMessage: string,
    done: () => void,
  ) => {
    setDeviceRegistryBusy(true);
    setDeviceRegistryError('');
    try {
      await write();
      done();
      await loadDeviceRegistry();
    } catch (cause) {
      setDeviceRegistryError(messageOf(cause, errorMessage));
    } finally {
      setDeviceRegistryBusy(false);
    }
  };

  const approveDeviceRequest = async (requestId: string) => {
    const request = devicePairingRequests.find((current) => current.id === requestId);
    const approvedScope = normalizePairingScope(deviceApprovalScopes[requestId] ?? []);
    if (
      !request ||
      approvedScope.length === 0 ||
      !isPairingScopeSubset(approvedScope, request.requestedScope)
    ) {
      setDeviceRegistryError(t('settings.security.deviceApprovalRequired'));
      setDeviceApproveFor(null);
      return;
    }
    await changeDevices(
      () => api.approveDevicePairingRequest(requestId, approvedScope),
      t('settings.error.approveDeviceRequest'),
      () => {
        setDeviceApproveFor(null);
        setDeviceApprovalScopes((current) => {
          const next = { ...current };
          delete next[requestId];
          return next;
        });
      },
    );
  };

  const denyDeviceRequest = async (requestId: string) =>
    changeDevices(
      () => api.denyDevicePairingRequest(requestId),
      t('settings.error.denyDeviceRequest'),
      () => setDeviceDenyFor(null),
    );

  const revokeDevice = async (deviceId: string) =>
    changeDevices(
      () => api.revokeDevice(deviceId),
      t('settings.error.revokeDevice'),
      () => setDeviceRevokeFor(null),
    );

  const copyPairingCode = async () => {
    if (!pairingCode) return;
    try {
      await desktopBridge.copyText(pairingCode);
      setPairingCopied(true);
      window.setTimeout(() => setPairingCopied(false), 1500);
    } catch {
      setPairingCopied(false);
    }
  };

  const pairingView = devicePairing ? describeDevicePairingView(devicePairing, Date.now(), t) : null;
  const pairingWarnings = pairingView
    ? dedupePairingWarnings(pairingView.warnings, t('settings.security.pairingNote'))
    : [];

  return {
    remoteEntry,
    remoteEntryError,
    devicePairing,
    devicePairingError,
    devicePairingErrorCode,
    pairingScope,
    pairingCode,
    pairingCopied,
    pairingBusy,
    pairingView,
    pairingWarnings,
    devicePairingRequests,
    deviceRegistry,
    deviceRegistryBusy,
    deviceRegistryError,
    deviceApprovalScopes,
    deviceApproveFor,
    deviceDenyFor,
    deviceRevokeFor,
    togglePairingScope,
    createPairingIntent,
    copyPairingCode,
    toggleDeviceApprovalScope,
    setDeviceApproveFor,
    setDeviceDenyFor,
    setDeviceRevokeFor,
    approveDeviceRequest,
    denyDeviceRequest,
    revokeDevice,
  };
}
