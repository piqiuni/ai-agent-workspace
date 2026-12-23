import {
  GatewaySourceError,
  type GatewaySource,
  type GatewaySourceConnection,
  type GatewaySourceInvalidation,
  type GatewaySourceInvalidationReason,
} from './gatewaySource';

export function gatewaySourceInvalidationForTransition(
  previous: GatewaySourceConnection,
  source: GatewaySource,
): GatewaySourceInvalidation | null {
  if (source.mode === 'real-ready') {
    if (
      source.connection.gatewayId !== previous.gatewayId ||
      source.connection.deviceId !== previous.deviceId
    ) {
      return invalidationEvent(previous, 'switched', new GatewaySourceError({
        code: 'not-ready',
        safeToRetrySameOperation: false,
        protocolCode: 'gateway_switched',
      }));
    }
    if (source.connection.connectionId !== previous.connectionId) {
      return invalidationEvent(previous, 'replaced', new GatewaySourceError({
        code: 'transport-unavailable',
        safeToRetrySameOperation: true,
        protocolCode: 'connection_replaced',
      }));
    }
    return null;
  }
  if (source.mode === 'demo') {
    return invalidationEvent(previous, 'switched', new GatewaySourceError({
      code: 'not-ready',
      safeToRetrySameOperation: false,
      protocolCode: 'demo_selected',
    }));
  }
  if (
    (source.gateway && source.gateway.id !== previous.gatewayId) ||
    (source.deviceId && source.deviceId !== previous.deviceId)
  ) {
    return invalidationEvent(
      previous,
      'switched',
      source.error ?? new GatewaySourceError({ code: 'not-ready' }),
    );
  }
  const reason: GatewaySourceInvalidationReason =
    source.reason === 'revoked'
      ? 'revoked'
      : source.reason === 'auth-rejected'
        ? 'auth-rejected'
        : source.reason === 'incompatible'
          ? 'incompatible'
          : source.reason === 'offline'
            ? 'offline'
            : source.error?.code === 'transport-unavailable'
              ? 'transport-unavailable'
              : 'disconnected';
  const error =
    source.error ??
    new GatewaySourceError({
      code:
        reason === 'revoked'
          ? 'revoked'
          : reason === 'offline'
            ? 'offline'
            : 'transport-unavailable',
      safeToRetrySameOperation: reason === 'offline',
    });
  return invalidationEvent(previous, reason, error);
}

function invalidationEvent(
  previousConnection: GatewaySourceConnection,
  reason: GatewaySourceInvalidationReason,
  error: GatewaySourceError,
): GatewaySourceInvalidation {
  return Object.freeze({ reason, error, previousConnection });
}
