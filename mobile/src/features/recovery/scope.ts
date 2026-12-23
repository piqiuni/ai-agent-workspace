import { bytesToHex, ComposerSha256 } from '../composer/composerSha256';
import type {
  GatewaySource,
  GatewaySourceInvalidationReason,
  GatewaySourceNotReadyReason,
} from '../connect';
import type { GatewayIdentity } from '../work/gatewayIdentity';

const SAFE_SCOPE_PART = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,255}$/;
const HEX_DIGEST = /^[0-9a-f]{64}$/;

export interface OperationRecoveryScope {
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly userScope: string;
}

export interface AssistantRecoveryScope extends OperationRecoveryScope {
  readonly grantScope: string;
}

export interface RouteRecoveryScope extends AssistantRecoveryScope {
  readonly routeKind: 'relay' | 'ssh';
  readonly connectionEpoch: string;
}

function safePart(value: unknown): value is string {
  return typeof value === 'string' && SAFE_SCOPE_PART.test(value);
}

function validOperationScope(
  value: OperationRecoveryScope | null,
): OperationRecoveryScope | null {
  if (!value) return null;
  if (
    !safePart(value.gatewayId) ||
    !safePart(value.deviceId) ||
    !safePart(value.userScope)
  ) {
    return null;
  }
  return Object.freeze({ ...value });
}

export function sameOperationRecoveryScope(
  left: OperationRecoveryScope | null,
  right: OperationRecoveryScope | null,
): boolean {
  return (
    left !== null &&
    right !== null &&
    left.gatewayId === right.gatewayId &&
    left.deviceId === right.deviceId &&
    left.userScope === right.userScope
  );
}

export function operationRecoveryScopeFromGatewaySource(
  source: GatewaySource,
): OperationRecoveryScope | null {
  if (source.mode === 'demo') return null;
  if (source.mode === 'real-ready') {
    if (
      source.connection.gatewayId !== source.gateway.id ||
      source.connection.deviceId !== source.deviceId
    ) {
      return null;
    }
    return validOperationScope({
      gatewayId: source.connection.gatewayId,
      deviceId: source.connection.deviceId,
      userScope: source.connection.userScope ?? '',
    });
  }
  if (source.cacheScope.kind !== 'trusted-read-only') return null;
  if (
    (source.gateway && source.gateway.id !== source.cacheScope.gatewayId) ||
    (source.deviceId && source.deviceId !== source.cacheScope.deviceId)
  ) {
    return null;
  }
  return validOperationScope({
    gatewayId: source.cacheScope.gatewayId,
    deviceId: source.cacheScope.deviceId,
    userScope: source.cacheScope.userScope,
  });
}

export function assistantRecoveryScopeFromGatewaySource(
  source: GatewaySource,
): AssistantRecoveryScope | null {
  if (source.mode !== 'real-ready') return null;
  const base = operationRecoveryScopeFromGatewaySource(source);
  if (!base) return null;
  const grantScope = source.connection.capabilitySetDigest;
  if (!HEX_DIGEST.test(grantScope)) return null;
  return Object.freeze({ ...base, grantScope });
}

export function assistantRecoveryScopeFromIdentity(
  identity: GatewayIdentity | null,
): AssistantRecoveryScope | null {
  if (!identity || identity.mode !== 'real') return null;
  const base = validOperationScope({
    gatewayId: identity.gatewayId,
    deviceId: identity.deviceId ?? '',
    userScope: identity.userScope ?? '',
  });
  if (!base || !safePart(identity.capabilityDigest)) return null;
  return Object.freeze({ ...base, grantScope: identity.capabilityDigest });
}

export function routeRecoveryScopeFromGatewaySource(
  source: GatewaySource,
): RouteRecoveryScope | null {
  if (source.mode !== 'real-ready') return null;
  const assistant = assistantRecoveryScopeFromGatewaySource(source);
  if (!assistant) return null;
  if (
    !safePart(source.connection.connectionEpoch) ||
    (source.connection.routeKind !== 'relay' && source.connection.routeKind !== 'ssh')
  ) {
    return null;
  }
  return Object.freeze({
    ...assistant,
    routeKind: source.connection.routeKind,
    connectionEpoch: source.connection.connectionEpoch,
  });
}

export function operationRecoveryScopeKey(scope: OperationRecoveryScope): string {
  const valid = validOperationScope(scope);
  if (!valid) throw new TypeError('invalid_recovery_scope');
  return digestScope([
    valid.gatewayId,
    valid.deviceId,
    valid.userScope,
  ]);
}

export function assistantRecoveryScopeKey(scope: AssistantRecoveryScope): string {
  const base = validOperationScope(scope);
  if (!base || !safePart(scope.grantScope)) {
    throw new TypeError('invalid_recovery_scope');
  }
  return digestScope([
    base.gatewayId,
    base.deviceId,
    base.userScope,
    scope.grantScope,
  ]);
}

export function routeRecoveryScopeKey(scope: RouteRecoveryScope): string {
  const assistant = assistantRecoveryScopeKey(scope);
  if (!safePart(scope.connectionEpoch)) {
    throw new TypeError('invalid_recovery_scope');
  }
  return digestScope([
    assistant,
    scope.routeKind,
    scope.connectionEpoch,
  ]);
}

export function isTerminalRecoverySource(source: GatewaySource): boolean {
  if (source.mode !== 'real-not-ready') return false;
  return isTerminalNotReadyReason(source.reason);
}

export function isTerminalNotReadyReason(reason: GatewaySourceNotReadyReason): boolean {
  return reason === 'revoked' || reason === 'auth-rejected' || reason === 'incompatible';
}

export function clearsRecoveryCacheOnInvalidation(
  reason: GatewaySourceInvalidationReason,
): boolean {
  return (
    reason === 'revoked' ||
    reason === 'auth-rejected' ||
    reason === 'incompatible' ||
    reason === 'switched' ||
    reason === 'replaced'
  );
}

function digestScope(parts: readonly string[]): string {
  const canonical = JSON.stringify(parts);
  return bytesToHex(
    new ComposerSha256().update(new TextEncoder().encode(canonical)).digest(),
  );
}
