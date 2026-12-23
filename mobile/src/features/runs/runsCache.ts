import { gatewayIdentityKey, type GatewayIdentity } from '../work/gatewayIdentity';
import type { OfflineScope } from '../cache';
import { projectRunsSnapshot } from './projection';
import {
  INITIAL_RUNS_STATE,
  type RunsGatewaySnapshot,
  type RunsState,
} from './types';
import { parseRunsSnapshot } from './validation';

export const RUNS_CACHE_NAMESPACE = 'runs.snapshot';

export function runsCacheKey(
  scope: OfflineScope,
  deviceId: string | null,
): string {
  return `runs:v1:${trustDigest([
    scope.gatewayId,
    scope.userId,
    deviceId ?? '',
  ].join('\u0000'))}`;
}

export interface RunsCachePayload {
  readonly version: 1;
  readonly snapshot: RunsGatewaySnapshot;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function serializeRunsCache(snapshot: RunsGatewaySnapshot): RunsCachePayload {
  return Object.freeze({ version: 1 as const, snapshot });
}

export function runsCacheTombstone(): Readonly<{
  version: 1;
  revoked: true;
}> {
  return Object.freeze({ version: 1 as const, revoked: true as const });
}

export function parseRunsCacheValue(value: unknown): RunsGatewaySnapshot | null {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    !Object.prototype.hasOwnProperty.call(value, 'snapshot')
  ) {
    return null;
  }
  return parseRunsSnapshot(value.snapshot);
}

export function runsStateFromCachedSnapshot(
  snapshot: RunsGatewaySnapshot,
  identity: GatewayIdentity | null,
  cachedAt: number,
): RunsState {
  const projection = projectRunsSnapshot(snapshot);
  return Object.freeze({
    ...INITIAL_RUNS_STATE,
    phase: 'offline',
    projection,
    cursor: Object.freeze({
      epoch: snapshot.epoch,
      sequence: snapshot.sequence,
    }),
    identity,
    scopeKey: gatewayIdentityKey(identity),
    cached: true,
    cachedAt,
  });
}

function trustDigest(value: string): string {
  let left = 0x811c9dc5;
  let right = 0x9e3779b9;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    left = Math.imul(left ^ code, 0x01000193) >>> 0;
    right = Math.imul(right ^ (code + index), 0x85ebca6b) >>> 0;
  }
  return `${left.toString(16).padStart(8, '0')}${right.toString(16).padStart(8, '0')}`;
}
