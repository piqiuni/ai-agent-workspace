import type { Host, ServiceInfo } from './api';

export type ServicePreviewMode = 'hostname' | 'path-prefix';

export interface ServicePreviewView {
  mode: ServicePreviewMode;
  previewUrl: string;
  displayUrl: string;
  navigable: boolean;
  wsSupported: boolean;
  viteBase: string | null;
  warnings: string[];
}

function parsePreviewUrl(service: ServiceInfo): URL | null {
  try {
    const parsed = new URL(service.publicUrl ?? service.url, "http://hub.local");
    if (service.publicUrl && parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (
      service.publicUrl &&
      parsed.hostname.split(".")[0]?.toLowerCase() !== service.hostLabel?.toLowerCase()
    ) {
      return null;
    }
    if (!service.publicUrl && !parsed.pathname.startsWith(`/svc/${service.id}/`)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Read-only preview policy. A hosted service subdomain has its own origin and
 * cookie scope; a path-prefix service shares the Hub origin and cannot carry
 * application cookies.
 */
export function describeServicePreview(
  service: ServiceInfo,
  host: Host | null,
): ServicePreviewView {
  const mode = service.publicUrl ? 'hostname' : 'path-prefix';
  const parsed = parsePreviewUrl(service);
  const navigable = parsed !== null && host?.enabled !== false;
  const wsSupported =
    host?.enabled !== false && (host?.kind === 'local' || host?.kind === 'agent');
  const warnings: string[] = [];

  if (mode === 'path-prefix') {
    warnings.push(
      'Shares the Hub origin: same-origin storage and Hub APIs are not isolated, and application cookies are not forwarded.',
    );
  } else {
    warnings.push(
      'Uses a dedicated service subdomain; only host-scoped application cookies are forwarded.',
    );
  }
  if (!wsSupported) {
    warnings.push('WebSocket/HMR preview is available on local and agent Hosts only.');
  }
  if (host?.enabled === false) {
    warnings.push('This Host is disabled; preview will fail until it is enabled.');
  }

  const display = parsed ? new URL(parsed.toString()) : null;
  if (display) display.searchParams.delete('token');
  return {
    mode,
    previewUrl:
      navigable && parsed
        ? mode === 'path-prefix'
          ? `${parsed.pathname}${parsed.search}`
          : parsed.toString()
        : '',
    displayUrl: display
      ? mode === 'path-prefix'
        ? `${display.pathname}${display.search}`
        : display.toString()
      : '',
    navigable,
    wsSupported,
    viteBase: mode === 'path-prefix' && navigable && wsSupported ? service.url : null,
    warnings,
  };
}
