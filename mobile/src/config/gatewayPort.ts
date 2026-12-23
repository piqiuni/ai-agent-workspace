export interface MobileRuntimeConfig {
  readonly gatewayHttpPort: number | undefined;
  readonly gatewayHttpOrigin: string | undefined;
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
    gatewayHttpOrigin: parseConfiguredGatewayHttpOrigin(record.gatewayHttpOrigin),
  });
}

export function parseConfiguredGatewayHttpOrigin(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.trim() !== value || value.length > 300) {
    throw new RangeError('gatewayHttpOrigin must be an https URL or loopback http origin');
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new RangeError('gatewayHttpOrigin must be an https URL or loopback http origin');
  }
  const loopback =
    url.hostname === '127.0.0.1' || url.hostname === '::1' || url.hostname === '[::1]';
  if (
    !url.hostname ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== '/' && url.pathname !== '')
  ) {
    throw new RangeError('gatewayHttpOrigin must be an https URL or loopback http origin');
  }
  return url.origin;
}

export function parseDemoPreviewEnabled(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return false;
  if (typeof value !== 'boolean') {
    throw new RangeError('demoPreviewEnabled must be a boolean');
  }
  return value;
}
