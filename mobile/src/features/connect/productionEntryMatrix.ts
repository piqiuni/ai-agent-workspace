export type ProductionEntryId =
  | 'connect'
  | 'work'
  | 'session'
  | 'composer'
  | 'inbox'
  | 'runs'
  | 'artifacts'
  | 'direct-assistant'
  | 'more'
  | 'usage'
  | 'templates'
  | 'settings'
  | 'compose'
  | 'services'
  | 'diagnostics';

export type ProductionEntryBackend = 'gateway' | 'device-local' | 'unavailable';

export interface ProductionEntryMatrixRow {
  readonly id: ProductionEntryId;
  readonly route: string;
  readonly productionBackend: ProductionEntryBackend;
  readonly developmentDemo: 'explicit-build-only' | 'not-applicable';
  readonly trackingIssue: string | null;
  readonly pendingOutsideScope?: boolean;
}

export const MOBILE_PRODUCTION_ENTRY_MATRIX: readonly ProductionEntryMatrixRow[] =
  Object.freeze([
    {
      id: 'connect',
      route: 'app/connect.tsx',
      productionBackend: 'gateway',
      developmentDemo: 'not-applicable',
      trackingIssue: null,
    },
    {
      id: 'work',
      route: 'app/(tabs)/index.tsx',
      productionBackend: 'gateway',
      developmentDemo: 'explicit-build-only',
      trackingIssue: null,
    },
    {
      id: 'session',
      route: 'app/session/[sessionId].tsx',
      productionBackend: 'gateway',
      developmentDemo: 'explicit-build-only',
      trackingIssue: null,
    },
    {
      id: 'composer',
      route: 'app/session/[sessionId].tsx',
      productionBackend: 'gateway',
      developmentDemo: 'explicit-build-only',
      trackingIssue: null,
    },
    {
      id: 'inbox',
      route: 'app/(tabs)/inbox.tsx',
      productionBackend: 'gateway',
      developmentDemo: 'explicit-build-only',
      trackingIssue: null,
    },
    {
      id: 'runs',
      route: 'app/(tabs)/runs.tsx',
      productionBackend: 'gateway',
      developmentDemo: 'explicit-build-only',
      trackingIssue: null,
    },
    {
      id: 'artifacts',
      route: 'src/features/runs/RunDetailModal.tsx',
      productionBackend: 'gateway',
      developmentDemo: 'explicit-build-only',
      trackingIssue: null,
    },
    {
      id: 'direct-assistant',
      route: 'app/assistant.tsx',
      productionBackend: 'gateway',
      developmentDemo: 'explicit-build-only',
      trackingIssue: null,
    },
    {
      id: 'more',
      route: 'app/(tabs)/more.tsx',
      productionBackend: 'gateway',
      developmentDemo: 'explicit-build-only',
      trackingIssue: null,
    },
    {
      id: 'usage',
      route: 'app/usage.tsx',
      productionBackend: 'unavailable',
      developmentDemo: 'explicit-build-only',
      trackingIssue: '#414',
    },
    {
      id: 'templates',
      route: 'app/templates.tsx',
      productionBackend: 'unavailable',
      developmentDemo: 'explicit-build-only',
      trackingIssue: '#414',
    },
    {
      id: 'settings',
      route: 'app/settings.tsx',
      productionBackend: 'device-local',
      developmentDemo: 'explicit-build-only',
      trackingIssue: null,
    },
    {
      id: 'compose',
      route: 'app/compose.tsx',
      productionBackend: 'unavailable',
      developmentDemo: 'explicit-build-only',
      trackingIssue: null,
    },
    {
      id: 'services',
      route: 'app/(tabs)/more.tsx',
      productionBackend: 'unavailable',
      developmentDemo: 'not-applicable',
      trackingIssue: null,
      pendingOutsideScope: true,
    },
    {
      id: 'diagnostics',
      route: 'app/(tabs)/more.tsx',
      productionBackend: 'unavailable',
      developmentDemo: 'not-applicable',
      trackingIssue: null,
      pendingOutsideScope: true,
    },
  ]);

export type ProductionEntryCondition =
  | 'gateway-ready'
  | 'demo'
  | 'demo-disabled'
  | 'loading'
  | 'no-gateway'
  | 'offline'
  | 'permission-denied'
  | 'unsupported'
  | 'incompatible'
  | 'revoked'
  | 'auth-rejected'
  | 'unknown'
  | 'error';

const LOADING_REASONS = new Set([
  'initializing',
  'connecting',
  'authenticating',
  'reconnecting',
  'pairing-pending',
  'suspended',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function errorCodeOf(source: Record<string, unknown>): string {
  return isRecord(source.error) && typeof source.error.code === 'string'
    ? source.error.code
    : '';
}

export function classifyProductionEntryCondition(
  source: unknown,
  demoPreviewEnabled: boolean,
): ProductionEntryCondition {
  if (!isRecord(source)) return 'error';
  if (source.mode === 'demo') {
    return demoPreviewEnabled ? 'demo' : 'demo-disabled';
  }
  if (source.mode === 'real-ready') return 'gateway-ready';
  if (source.mode !== 'real-not-ready') return 'error';

  const reason = typeof source.reason === 'string' ? source.reason : '';
  const errorCode = errorCodeOf(source);
  if (errorCode === 'permission-denied' || reason === 'permission-denied') {
    return 'permission-denied';
  }
  if (
    errorCode === 'unsupported-capability' ||
    errorCode === 'unsupported-method' ||
    reason === 'unsupported'
  ) {
    return 'unsupported';
  }
  if (errorCode === 'incompatible' || reason === 'incompatible') return 'incompatible';
  if (errorCode === 'revoked' || reason === 'revoked') return 'revoked';
  if (errorCode === 'auth-rejected' || reason === 'auth-rejected') {
    return 'auth-rejected';
  }
  if (
    errorCode === 'offline' ||
    errorCode === 'transport-unavailable' ||
    reason === 'offline'
  ) {
    return 'offline';
  }
  if (errorCode === 'demo-disabled') return 'demo-disabled';
  if (errorCode === 'unknown' || reason === 'unknown') return 'unknown';
  if (LOADING_REASONS.has(reason)) return 'loading';
  if (reason === 'no-gateway' || reason === 'no-provider') return 'no-gateway';
  return 'error';
}

export function productionEntryRow(
  id: ProductionEntryId,
): ProductionEntryMatrixRow {
  const row = MOBILE_PRODUCTION_ENTRY_MATRIX.find((entry) => entry.id === id);
  if (!row) throw new RangeError(`Unknown production entry: ${id}`);
  return row;
}
