import { gatewayIdentityKey, type GatewayIdentity } from '../work/gatewayIdentity';
import { projectRunsSnapshot } from './projection';
import {
  INITIAL_RUNS_STATE,
  type RunsGatewaySnapshot,
  type RunsState,
} from './types';
import { parseRunsSnapshot } from './validation';

export const RUNS_CACHE_NAMESPACE = 'runs.snapshot';
export const RUNS_CACHE_KEY = 'runs:v1';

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
