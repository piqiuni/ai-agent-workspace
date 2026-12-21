export interface MobileRuntimeConfig {
  readonly gatewayHttpPort: number | undefined;
}

export function parseConfiguredGatewayHttpPort(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const port =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^[0-9]+$/.test(value)
        ? Number(value)
        : Number.NaN;
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new RangeError('gatewayHttpPort must be an integer in 1-65535');
  }
  return port;
}

export function createMobileRuntimeConfig(extra: unknown): MobileRuntimeConfig {
  const record =
    typeof extra === 'object' && extra !== null && !Array.isArray(extra)
      ? extra as Record<string, unknown>
      : {};
  return Object.freeze({
    gatewayHttpPort: parseConfiguredGatewayHttpPort(record.gatewayHttpPort),
  });
}
