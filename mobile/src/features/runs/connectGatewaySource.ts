import type { ScenarioId } from '../../domain/types';
import type {
  GatewaySourceCapability,
} from '../connect';
import type { ArtifactGatewayClient } from '../artifacts/types';
import {
  gatewayIdentityKey,
  parseGatewayIdentity,
  type GatewayIdentity,
} from '../work/gatewayIdentity';
import {
  createRealRunsArtifactGatewayClient,
  createRealRunsGatewayClient,
} from './realGatewayClient';
import type { RunsGatewayClient, RunsTaskItem } from './types';
import { demoRuntime } from '@sovrel-mobile-demo/runtime';

export type RunsGatewayNotReadyReason =
  | 'initializing'
  | 'connecting'
  | 'authenticating'
  | 'reconnecting'
  | 'pairing-pending'
  | 'offline'
  | 'suspended'
  | 'auth-rejected'
  | 'revoked'
  | 'incompatible'
  | 'no-gateway'
  | 'permission-denied'
  | 'unsupported'
  | 'unknown';

export type RunsGatewayInvalidationReason =
  | 'disconnected'
  | 'revoked'
  | 'switched'
  | 'replaced'
  | 'offline'
  | 'auth-rejected'
  | 'incompatible';

export interface RunsGatewayInvalidation {
  readonly reason: RunsGatewayInvalidationReason;
  readonly previousIdentity: GatewayIdentity | null;
}

export interface ReadyRunsGatewaySource {
  readonly state: 'ready';
  readonly identity: GatewayIdentity;
  readonly runs: RunsGatewayClient;
  readonly artifactsForTask: ((task: RunsTaskItem) => ArtifactGatewayClient) | null;
  readonly fixtureControls: boolean;
  readonly capabilities: readonly GatewaySourceCapability[];
  subscribeInvalidation?(
    listener: (event: RunsGatewayInvalidation) => void,
  ): () => void;
}

export interface NotReadyRunsGatewaySource {
  readonly state: 'not-ready';
  readonly reason: RunsGatewayNotReadyReason;
  readonly errorCode: string;
  readonly previousIdentity: GatewayIdentity | null;
}

export type RunsGatewaySource = ReadyRunsGatewaySource | NotReadyRunsGatewaySource;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeCode(value: unknown, fallback: string): string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value)
    ? value
    : fallback;
}

function mapNotReady(
  source: Record<string, unknown>,
): NotReadyRunsGatewaySource {
  const errorCode = safeCode(
    isRecord(source.error) ? source.error.code : undefined,
    'not-ready',
  );
  if (errorCode === 'revoked') return notReady('revoked', errorCode);
  if (errorCode === 'auth-rejected') return notReady('auth-rejected', errorCode);
  if (errorCode === 'incompatible') return notReady('incompatible', errorCode);
  if (errorCode === 'permission-denied') {
    return notReady('permission-denied', errorCode);
  }
  if (
    errorCode === 'unsupported-capability' ||
    errorCode === 'unsupported-method'
  ) {
    return notReady('unsupported', errorCode);
  }
  if (errorCode === 'offline' || errorCode === 'transport-unavailable') {
    return notReady('offline', errorCode);
  }
  if (errorCode === 'suspended') return notReady('suspended', errorCode);
  const reason = source.reason;
  if (
    reason === 'initializing' ||
    reason === 'connecting' ||
    reason === 'authenticating' ||
    reason === 'reconnecting' ||
    reason === 'pairing-pending'
  ) {
    return notReady(reason, errorCode);
  }
  if (reason === 'offline') return notReady('offline', errorCode);
  if (reason === 'suspended') return notReady('suspended', errorCode);
  if (reason === 'no-gateway') return notReady('no-gateway', errorCode);
  if (reason === 'revoked' || reason === 'auth-rejected' || reason === 'incompatible') {
    return notReady(reason, errorCode);
  }
  return notReady('unknown', errorCode);
}

function notReady(
  reason: RunsGatewayNotReadyReason,
  errorCode: string,
): NotReadyRunsGatewaySource {
  return Object.freeze({
    state: 'not-ready',
    reason,
    errorCode,
    previousIdentity: null,
  });
}

function mapInvalidationReason(
  value: unknown,
): RunsGatewayInvalidationReason | null {
  if (
    value === 'disconnected' ||
    value === 'revoked' ||
    value === 'switched' ||
    value === 'replaced' ||
    value === 'offline' ||
    value === 'auth-rejected' ||
    value === 'incompatible'
  ) {
    return value;
  }
  if (value === 'transport-unavailable') return 'offline';
  return null;
}

function previousIdentity(value: unknown): GatewayIdentity | null {
  if (!isRecord(value)) return null;
  return parseGatewayIdentity({
    mode: 'real',
    gatewayId: value.gatewayId,
    connectionEpoch: value.connectionEpoch,
    capabilityDigest: value.capabilitySetDigest,
  });
}

function bindInvalidation(
  subscribe: unknown,
  upstream: unknown,
): ReadyRunsGatewaySource['subscribeInvalidation'] {
  if (typeof subscribe !== 'function') return undefined;
  return (listener) =>
    subscribe.call(upstream, (event: unknown) => {
      if (!isRecord(event)) return;
      const reason = mapInvalidationReason(event.reason);
      if (!reason) return;
      listener({
        reason,
        previousIdentity: previousIdentity(event.previousConnection),
      });
    }) as () => void;
}

function readyIdentity(
  source: Record<string, unknown>,
): GatewayIdentity | null {
  const connection = source.connection;
  if (
    !isRecord(connection) ||
    connection.protocolVersion !== 1 ||
    (connection.routeKind !== 'relay' && connection.routeKind !== 'ssh')
  ) {
    return null;
  }
  const identity = parseGatewayIdentity({
    mode: 'real',
    gatewayId: connection.gatewayId,
    connectionEpoch: connection.connectionEpoch,
    capabilityDigest: connection.capabilitySetDigest,
  });
  if (!identity || !gatewayIdentityKey(identity)) return null;
  return identity;
}

const REQUIRED_RUNS_METHODS = Object.freeze({
  'runs.follow': 'stream',
  'runs.snapshot': 'read',
} as const);
const OPTIONAL_RUNS_METHODS = Object.freeze({
  'runs.artifacts': 'read',
} as const);

function validateRunsCapability(
  capabilities: unknown,
):
  | {
      readonly ok: true;
      readonly capabilities: readonly GatewaySourceCapability[];
      readonly hasArtifacts: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: 'unsupported' | 'incompatible' | 'unknown';
      readonly errorCode: string;
    } {
  if (!Array.isArray(capabilities)) {
    return { ok: false, reason: 'unsupported', errorCode: 'unsupported-capability' };
  }
  const capability = capabilities.find(
    (entry): entry is Record<string, unknown> =>
      isRecord(entry) && entry.id === 'core.runs',
  );
  if (!capability) {
    return { ok: false, reason: 'unsupported', errorCode: 'unsupported-capability' };
  }
  if (capability.support === 'unknown') {
    return { ok: false, reason: 'unknown', errorCode: 'unknown-capability' };
  }
  if (capability.support !== 'supported') {
    return { ok: false, reason: 'unsupported', errorCode: 'unsupported-capability' };
  }
  if (capability.revision !== 1) {
    return { ok: false, reason: 'incompatible', errorCode: 'incompatible' };
  }
  if (!Array.isArray(capability.methods)) {
    return { ok: false, reason: 'unsupported', errorCode: 'unsupported-method' };
  }
  for (const [name, safety] of Object.entries(REQUIRED_RUNS_METHODS)) {
    const method = capability.methods.find(
      (entry): entry is Record<string, unknown> => isRecord(entry) && entry.name === name,
    );
    if (!method) {
      return { ok: false, reason: 'unsupported', errorCode: 'unsupported-method' };
    }
    if (method.revision !== 1 || method.safety !== safety) {
      return { ok: false, reason: 'incompatible', errorCode: 'incompatible' };
    }
  }
  let hasArtifacts = false;
  for (const [name, safety] of Object.entries(OPTIONAL_RUNS_METHODS)) {
    const method = capability.methods.find(
      (entry): entry is Record<string, unknown> => isRecord(entry) && entry.name === name,
    );
    if (!method) continue;
    if (method.revision !== 1 || method.safety !== safety) {
      return { ok: false, reason: 'incompatible', errorCode: 'incompatible' };
    }
    hasArtifacts = true;
  }
  return {
    ok: true,
    capabilities: capabilities as readonly GatewaySourceCapability[],
    hasArtifacts,
  };
}

export function createRunsGatewaySource(
  source: unknown,
  scenarioId: ScenarioId,
  createDemoSource: (scenario: ScenarioId) => {
    readonly identity: GatewayIdentity;
    readonly runs: RunsGatewayClient;
    readonly artifactsForTask: ((task: RunsTaskItem) => ArtifactGatewayClient) | null;
  } | null = demoRuntime.createRunsSource,
): RunsGatewaySource {
  if (!isRecord(source)) return notReady('unknown', 'not-ready');
  if (source.mode === 'demo') {
    const demo = createDemoSource(scenarioId);
    if (!demo) return notReady('unsupported', 'demo-disabled');
    return Object.freeze({
      state: 'ready',
      identity: demo.identity,
      runs: demo.runs,
      artifactsForTask: demo.artifactsForTask,
      fixtureControls: true,
      capabilities: Object.freeze([]),
    });
  }
  if (source.mode === 'real-ready') {
    const parsed = readyIdentity(source);
    if (
      !parsed ||
      typeof source.request !== 'function' ||
      typeof source.openStream !== 'function'
    ) {
      return Object.freeze({
        ...notReady('incompatible', 'incompatible'),
        previousIdentity: parsed ?? null,
      });
    }
    const negotiated = validateRunsCapability(source.capabilities);
    if (!negotiated.ok) {
      return Object.freeze({
        ...notReady(negotiated.reason, negotiated.errorCode),
        previousIdentity: parsed,
      });
    }
    return Object.freeze({
      state: 'ready',
      identity: parsed,
      runs: createRealRunsGatewayClient(source),
      artifactsForTask: negotiated.hasArtifacts
        ? (task: RunsTaskItem) =>
            createRealRunsArtifactGatewayClient(source, task.id)
        : null,
      fixtureControls: false,
      capabilities: negotiated.capabilities,
      subscribeInvalidation: bindInvalidation(source.subscribeInvalidation, source),
    });
  }
  if (source.mode === 'real-not-ready') return Object.freeze(mapNotReady(source));
  return notReady('unknown', 'not-ready');
}
