import type { DelegationPlanRecord, DelegationRuntimeExecution, Host } from './api';

export type DelegationRuntimeReadinessState = 'contract_only' | 'blocked';

export interface DelegationRuntimeReadiness {
  state: DelegationRuntimeReadinessState;
  adapterContract: 'native-structured-v1' | 'unsupported';
  providerEventStream: 'unverified';
  syntheticFixture: 'not_production';
  automaticDispatch: false;
  executionAuthority: 'none';
  reason: string;
  adapterVersion: string | null;
}

/** Contract evidence is not production Provider execution evidence. */
export function describeDelegationRuntimeReadiness(
  plan: DelegationPlanRecord,
  runtime: DelegationRuntimeExecution | null,
  host: Host | null,
): DelegationRuntimeReadiness {
  if (plan.targetProviderId !== 'codex') {
    return blocked('This Provider has no verified structured runtime adapter.');
  }
  if (!host) return blocked('Target Host is unavailable; runtime execution remains closed.');
  if (!host.enabled || host.status === 'disabled') {
    return blocked('Target Host is disabled; runtime execution remains closed.');
  }
  if (runtime?.adapterVersion && runtime.adapterVersion !== 'codex-native-v1') {
    return blocked('Runtime adapter version is not an approved native-structured contract.');
  }
  return {
    state: 'contract_only',
    adapterContract: 'native-structured-v1',
    providerEventStream: 'unverified',
    syntheticFixture: 'not_production',
    automaticDispatch: false,
    executionAuthority: 'none',
    reason: 'Contract-only: real Provider native event stream is not verified.',
    adapterVersion: runtime?.adapterVersion ?? 'codex-native-v1',
  };
}

function blocked(reason: string): DelegationRuntimeReadiness {
  return {
    state: 'blocked',
    adapterContract: 'unsupported',
    providerEventStream: 'unverified',
    syntheticFixture: 'not_production',
    automaticDispatch: false,
    executionAuthority: 'none',
    reason,
    adapterVersion: null,
  };
}
