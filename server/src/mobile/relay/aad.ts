export function pendingAad(intentId: string, gatewayId: string, routeId: string): string {
  return `mobile-relay-pending-seed-v1\0${intentId}\0${gatewayId}\0${routeId}`;
}

export function credentialAad(deviceId: string, gatewayId: string, routeId: string): string {
  return `mobile-relay-seed-v1\0${deviceId}\0${gatewayId}\0${routeId}`;
}

export function gatewayAad(gatewayId: string, routeId: string): string {
  return `mobile-relay-gateway-seed-v1\0${gatewayId}\0${routeId}`;
}
