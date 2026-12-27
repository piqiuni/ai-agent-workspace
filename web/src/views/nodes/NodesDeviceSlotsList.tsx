import { useState } from 'react';
import { Ban, Check, Smartphone } from 'lucide-react';
import type { DevicePairingRequest, DeviceRecord, Host } from '../../lib/api';
import {
  describePairingScope,
  deviceGrants,
  grantScopeEntry,
  normalizePairingScope,
  requestScopeLabel,
} from '../../lib/devicePairing';
import { formatRelative, shortId } from '../../lib/format';
import { useT } from '../../i18n/store';

export const MOBILE_DEVICE_SLOT_CAPACITY = 16;

export interface NodesDeviceSlotsListProps {
  isAdmin: boolean;
  hosts: Host[];
  requests: DevicePairingRequest[];
  devices: DeviceRecord[];
  registryBusy: boolean;
  onApprove: (request: DevicePairingRequest) => void;
  onDeny: (requestId: string) => void;
  onRevoke: (deviceId: string) => void;
}

export function NodesDeviceSlotsList({
  isAdmin,
  hosts,
  requests,
  devices,
  registryBusy,
  onApprove,
  onDeny,
  onRevoke,
}: NodesDeviceSlotsListProps) {
  const { t } = useT();
  const [filter, setFilter] = useState<'all' | 'active' | 'revoked'>('all');

  const activeCount = devices.filter((device) => device.status !== 'revoked').length;
  const visibleDevices = devices.filter((device) => {
    if (filter === 'active') return device.status !== 'revoked';
    if (filter === 'revoked') return device.status === 'revoked';
    return true;
  });

  return (
    <div className="nodes-pairing-box" data-testid="nodes-device-slots-box">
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
                  <code className="canvas-code nodes-chip-truncate" title={request.keyFingerprint}>
                    {shortId(request.keyFingerprint, 12)}
                  </code>
                  <span className="canvas-chip nodes-chip-truncate">{request.status}</span>
                </div>
                <p className="canvas-row__meta">
                  {requestScopeLabel(request, hosts)} · {formatRelative(request.submittedAt)}
                </p>
              </div>
              <div className="canvas-row__actions">
                <button
                  type="button"
                  className="button button--small"
                  disabled={registryBusy}
                  onClick={() => onApprove(request)}
                >
                  <Check size={11} aria-hidden="true" />
                  <span>{t('settings.security.deviceApprove')}</span>
                </button>
                <button
                  type="button"
                  className="button button--small button--ghost"
                  disabled={registryBusy}
                  onClick={() => onDeny(request.id)}
                >
                  <Ban size={11} aria-hidden="true" />
                  <span>{t('settings.security.deviceDeny')}</span>
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="nodes-pairing-slots-head">
        <h3 className="nodes-pairing-box__title">
          <Smartphone size={12} aria-hidden="true" />{' '}
          {t('shell.nodes.pairing.slotsTitle', {
            active: activeCount,
            capacity: MOBILE_DEVICE_SLOT_CAPACITY,
          })}
        </h3>
        {isAdmin && devices.length > 0 ? (
          <div className="nodes-pairing-slots-filter" role="group" aria-label={t('shell.nodes.pairing.slotFilterLabel')}>
            {(['all', 'active', 'revoked'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                className={`button button--small ${filter === mode ? 'button--accent' : 'button--ghost'}`}
                onClick={() => setFilter(mode)}
              >
                {t(`shell.nodes.pairing.slotFilter.${mode}`)}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {!isAdmin ? null : visibleDevices.length === 0 ? (
        <p className="canvas-note">{t('shell.nodes.pairing.noDevices')}</p>
      ) : (
        <div className="canvas-list" data-testid="nodes-device-slots-list">
          {visibleDevices.map((device, index) => {
            const activeScope = normalizePairingScope(
              deviceGrants(device.grants)
                .filter((grant) => !grant.revokedAt)
                .map(grantScopeEntry)
                .filter((entry): entry is NonNullable<typeof entry> => entry !== null),
            );
            const isRevoked = device.status === 'revoked';
            return (
              <div
                className="canvas-row"
                key={device.id}
                data-device-slot={index + 1}
                data-device-status={device.status}
              >
                <div className="canvas-row__main">
                  <div className="canvas-row__head">
                    <span className="canvas-chip">#{index + 1}</span>
                    <span
                      className="canvas-row__title nodes-chip-truncate"
                      title={device.displayLabel || device.id}
                    >
                      {device.displayLabel || shortId(device.id, 12)}
                    </span>
                    <span
                      className={`canvas-chip nodes-chip-truncate${isRevoked ? ' canvas-chip--warn' : ' canvas-chip--ok'}`}
                    >
                      {device.status}
                    </span>
                  </div>
                  <p className="canvas-row__meta">
                    {describePairingScope(activeScope, hosts) ||
                      t('settings.security.deviceGrantsEmpty')}
                  </p>
                </div>
                <button
                  type="button"
                  className="button button--small button--ghost"
                  disabled={registryBusy || isRevoked}
                  onClick={() => onRevoke(device.id)}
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
  );
}
