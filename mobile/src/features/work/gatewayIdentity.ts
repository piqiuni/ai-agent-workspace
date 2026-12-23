import type { StreamCursor } from '@sovrel/mobile-contracts';

export type GatewayMode = 'fixture' | 'real';

export interface GatewayIdentity {
  readonly mode: GatewayMode;
  readonly gatewayId: string;
  readonly connectionEpoch: string;
  readonly capabilityDigest: string;
  readonly deviceId?: string;
  readonly userScope?: string;
}

export type WorkCursor = StreamCursor;

export const FIXTURE_GATEWAY_IDENTITY: GatewayIdentity = Object.freeze({
  mode: 'fixture',
  gatewayId: 'gw:v1:preview',
  connectionEpoch: 'fixture-connection-v1',
  capabilityDigest: 'fixture-capabilities-v1',
});

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

function isSafeIdentityPart(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 256 &&
    !hasLoneSurrogate(value) &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

export function parseGatewayIdentity(value: unknown): GatewayIdentity | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).some(
      (key) =>
        key !== 'mode' &&
        key !== 'gatewayId' &&
        key !== 'connectionEpoch' &&
        key !== 'capabilityDigest' &&
        key !== 'deviceId' &&
        key !== 'userScope',
    ) ||
    (record.mode !== 'fixture' && record.mode !== 'real') ||
    !isSafeIdentityPart(record.gatewayId) ||
    !isSafeIdentityPart(record.connectionEpoch) ||
    !isSafeIdentityPart(record.capabilityDigest) ||
    (record.deviceId !== undefined && !isSafeIdentityPart(record.deviceId)) ||
    (record.userScope !== undefined && !isSafeIdentityPart(record.userScope))
  ) {
    return null;
  }
  return Object.freeze({
    mode: record.mode,
    gatewayId: record.gatewayId,
    connectionEpoch: record.connectionEpoch,
    capabilityDigest: record.capabilityDigest,
    ...(record.deviceId !== undefined ? { deviceId: record.deviceId } : {}),
    ...(record.userScope !== undefined ? { userScope: record.userScope } : {}),
  });
}

export function gatewayIdentityKey(identity: GatewayIdentity | null): string | null {
  if (!identity) return null;
  return JSON.stringify([
    identity.mode,
    identity.gatewayId,
    identity.connectionEpoch,
    identity.capabilityDigest,
    identity.deviceId ?? null,
    identity.userScope ?? null,
  ]);
}
