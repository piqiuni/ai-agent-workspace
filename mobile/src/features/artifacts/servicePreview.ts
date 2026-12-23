import { normalizePublicHostname } from './linkPolicy';
import { resolveArtifactLimits } from './policy';
import {
  hasAllowedKeys,
  isOpaqueServiceResource,
  isRecord,
  isSafeIdentifier,
  isSafeText,
} from './validation';
import type {
  ArtifactLimits,
  ProjectedService,
  ServiceEmbedSecurity,
  ServiceOpenMode,
  ServiceState,
} from './types';

const SERVICE_STATES = new Set<ServiceState>([
  'available',
  'confirmation-required',
  'expired',
  'unavailable',
  'permission-denied',
]);
const SERVICE_MODES = new Set<ServiceOpenMode>(['embedded', 'host-browser']);
const SERVICE_REQUIRED_KEYS = [
  'id',
  'label',
  'hostLabel',
  'state',
] as const;
const SERVICE_OPTIONAL_KEYS = [
  'resource',
  'modes',
  'embedSecurity',
  'originLabel',
] as const;

function unsafeService(
  index: number,
  raw: unknown,
  reason: 'invalid' | 'expired' | 'unavailable' | 'permission-denied',
  code: string,
  state: ServiceState = 'unavailable',
): ProjectedService {
  const record = isRecord(raw) ? raw : null;
  const id =
    record && isSafeIdentifier(record.id, 128)
      ? record.id
      : `service-invalid-${index + 1}`;
  const label =
    record && isSafeText(record.label, 200) ? record.label : null;
  const hostLabel =
    record && isSafeText(record.hostLabel, 200) ? record.hostLabel : null;
  return Object.freeze({
    id,
    label,
    hostLabel,
    resource: null,
    state,
    modes: Object.freeze([]),
    embedSecurity: 'unavailable',
    originLabel: null,
    failure: Object.freeze({ reason, code }),
  });
}

export function projectService(
  raw: unknown,
  index = 0,
): ProjectedService {
  if (
    !isRecord(raw) ||
    !hasAllowedKeys(raw, SERVICE_REQUIRED_KEYS, SERVICE_OPTIONAL_KEYS) ||
    !isSafeIdentifier(raw.id, 128) ||
    !isSafeText(raw.label, 200) ||
    !isSafeText(raw.hostLabel, 200) ||
    !SERVICE_STATES.has(raw.state as ServiceState)
  ) {
    return unsafeService(index, raw, 'invalid', 'service_invalid');
  }

  const state = raw.state as ServiceState;
  if (state === 'expired') {
    return unsafeService(index, raw, 'expired', 'service_expired', 'expired');
  }
  if (state === 'permission-denied') {
    return unsafeService(
      index,
      raw,
      'permission-denied',
      'service_permission_denied',
      'permission-denied',
    );
  }
  if (state === 'unavailable') {
    return unsafeService(index, raw, 'unavailable', 'service_unavailable', 'unavailable');
  }

  if (
    !isOpaqueServiceResource(raw.resource) ||
    !Array.isArray(raw.modes) ||
    raw.modes.length < 1 ||
    raw.modes.length > 2 ||
    raw.modes.some((mode) => !SERVICE_MODES.has(mode as ServiceOpenMode)) ||
    new Set(raw.modes).size !== raw.modes.length ||
    (raw.embedSecurity !== 'isolated-origin' &&
      raw.embedSecurity !== 'unavailable')
  ) {
    return unsafeService(index, raw, 'invalid', 'service_invalid');
  }

  let originLabel: string | null = null;
  if (raw.originLabel !== undefined) {
    if (typeof raw.originLabel !== 'string' || raw.originLabel.length > 253) {
      return unsafeService(index, raw, 'invalid', 'service_origin_invalid');
    }
    const normalized = normalizePublicHostname(raw.originLabel.toLowerCase());
    if (!normalized) {
      return unsafeService(index, raw, 'invalid', 'service_origin_invalid');
    }
    originLabel = normalized;
  }

  const modes = Object.freeze([...(raw.modes as ServiceOpenMode[])]);
  return Object.freeze({
    id: raw.id,
    label: raw.label,
    hostLabel: raw.hostLabel,
    resource: raw.resource,
    state,
    modes,
    embedSecurity: raw.embedSecurity as ServiceEmbedSecurity,
    originLabel,
    failure: null,
  });
}

export function projectServices(
  rawServices: unknown,
  overrides?: Partial<ArtifactLimits>,
): {
  readonly services: readonly ProjectedService[];
  readonly omitted: number;
} {
  const limits = resolveArtifactLimits(overrides);
  if (!Array.isArray(rawServices)) {
    return Object.freeze({ services: Object.freeze([]), omitted: 0 });
  }
  const selected = rawServices.slice(0, limits.maxServices);
  const seenIds = new Set<string>();
  const services: ProjectedService[] = [];
  selected.forEach((entry, index) => {
    const projected = projectService(entry, index);
    if (seenIds.has(projected.id)) {
      services.push(
        Object.freeze({
          id: `service-duplicate-${index + 1}`,
          label: projected.label,
          hostLabel: projected.hostLabel,
          resource: null,
          state: 'unavailable',
          modes: Object.freeze([]),
          embedSecurity: 'unavailable',
          originLabel: null,
          failure: Object.freeze({
            reason: 'invalid',
            code: 'service_duplicate_id',
          }),
        }),
      );
      return;
    }
    seenIds.add(projected.id);
    services.push(projected);
  });
  return Object.freeze({
    services: Object.freeze(services),
    omitted: rawServices.length - selected.length,
  });
}
