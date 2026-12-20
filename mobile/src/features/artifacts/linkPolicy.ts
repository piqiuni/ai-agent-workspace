import { DEFAULT_EXTERNAL_LINK_POLICY } from './policy';
import type {
  ArtifactIntentDenyReason,
  ArtifactEmbedIntent,
  ArtifactIntentResult,
  ExternalLinkEvaluation,
  ExternalLinkPolicy,
  ProjectedArtifact,
  ProjectedService,
  SafeExternalLink,
  ServiceOpenMode,
} from './types';

const SENSITIVE_QUERY_KEY = /token|secret|passw|authorization|(?:^|[-_])(?:auth|api[-_]?key|access[-_]?key|sig|signature|key)(?:$|[-_])/i;
const LOCAL_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.lan',
  '.home.arpa',
];

function parseIpv4(hostname: string): readonly number[] | null {
  const parts = hostname.split('.');
  if (parts.length !== 4) return null;
  const values: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number.parseInt(part, 10);
    if (value < 0 || value > 255) return null;
    values.push(value);
  }
  return values;
}

function isPrivateIpv4(parts: readonly number[]): boolean {
  const [a, b] = parts;
  if (a === undefined || b === undefined) return true;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function embeddedIpv4(hostname: string): readonly number[] | null {
  const labels = hostname.split('.');
  for (let index = 0; index <= labels.length - 4; index += 1) {
    const candidate = parseIpv4(labels.slice(index, index + 4).join('.'));
    if (candidate) return candidate;
  }
  return null;
}

function isPrivateIpv6(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return (
    host === '::' ||
    host === '::1' ||
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('fe8') ||
    host.startsWith('fe9') ||
    host.startsWith('fea') ||
    host.startsWith('feb') ||
    host.startsWith('::ffff:')
  );
}

export function normalizePublicHostname(raw: string): string | null {
  if (
    typeof raw !== 'string' ||
    raw.length < 1 ||
    raw.length > 253 ||
    raw !== raw.trim() ||
    raw !== raw.toLowerCase() ||
    raw.endsWith('.') ||
    raw.includes('%') ||
    raw.includes(':') ||
    raw.startsWith('[')
  ) {
    return null;
  }

  const labels = raw.split('.');
  if (labels.length < 2) return null;
  if (LOCAL_SUFFIXES.some((suffix) => raw.endsWith(suffix))) return null;
  if (parseIpv4(raw)) return null;
  if (labels.every((label) => /^\d+$/.test(label))) return null;

  for (const label of labels) {
    if (
      label.length < 1 ||
      label.length > 63 ||
      !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)
    ) {
      return null;
    }
  }
  const tld = labels[labels.length - 1]!;
  if (tld.length < 2 && !tld.startsWith('xn--')) return null;
  return raw;
}

function blocked(
  reason: Exclude<ExternalLinkEvaluation, { allowed: true }>['reason'],
): ExternalLinkEvaluation {
  return Object.freeze({ allowed: false, reason });
}

export function evaluateExternalLink(
  raw: unknown,
  policy: ExternalLinkPolicy = DEFAULT_EXTERNAL_LINK_POLICY,
): ExternalLinkEvaluation {
  if (typeof raw !== 'string' || raw.length === 0 || raw !== raw.trim()) {
    return blocked('invalid_url');
  }
  const maxLength = policy.maxUrlLength ?? DEFAULT_EXTERNAL_LINK_POLICY.maxUrlLength ?? 2_048;
  if (raw.length > maxLength) return blocked('too_long');
  if (/[\u0000-\u0020\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(raw)) {
    return blocked('control_characters');
  }
  if (raw.includes('\\')) return blocked('invalid_url');
  if (raw.startsWith('//')) return blocked('unsafe_scheme');

  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(raw);
  if (!schemeMatch) return blocked('invalid_url');
  const scheme = schemeMatch[1]!.toLowerCase();
  if (scheme !== 'https') return blocked('unsafe_scheme');
  if (!/^https:\/\//i.test(raw)) return blocked('unsafe_scheme');

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return blocked('invalid_url');
  }
  if (parsed.protocol !== 'https:') return blocked('unsafe_scheme');
  if (parsed.username || parsed.password) return blocked('credentials');
  if (parsed.port) return blocked('unsupported_port');

  const hostname = parsed.hostname.toLowerCase();
  if (hostname.startsWith('[') || hostname.includes(':')) {
    return blocked(isPrivateIpv6(hostname) ? 'private_network' : 'ip_literal');
  }
  const ipv4 = parseIpv4(hostname);
  if (ipv4) {
    return blocked(isPrivateIpv4(ipv4) ? 'private_network' : 'ip_literal');
  }
  const embedded = embeddedIpv4(hostname);
  if (embedded) {
    return blocked(isPrivateIpv4(embedded) ? 'private_network' : 'ip_literal');
  }
  const host = normalizePublicHostname(hostname);
  if (!host) return blocked('invalid_host');

  if (policy.allowedHosts && policy.allowedHosts.length > 0) {
    const allowed = new Set(policy.allowedHosts.map((entry) => entry.toLowerCase()));
    if (!allowed.has(host)) return blocked('host_not_allowed');
  }

  for (const [key] of parsed.searchParams) {
    if (SENSITIVE_QUERY_KEY.test(key)) return blocked('sensitive_query');
  }

  const path = parsed.pathname.length > 80 ? `${parsed.pathname.slice(0, 77)}...` : parsed.pathname;
  const displayUrl = `${parsed.origin}${path}`.slice(0, 180);
  const link: SafeExternalLink = Object.freeze({
    kind: 'external-link',
    url: parsed.toString(),
    displayUrl,
    requiresUserConfirmation: true,
    openAutomatically: false,
  });
  return Object.freeze({ allowed: true, link });
}

export function createExternalLinkIntent(
  raw: unknown,
  options: {
    readonly policy?: ExternalLinkPolicy;
    readonly userConfirmed: boolean;
  },
): ArtifactIntentResult {
  const evaluation = evaluateExternalLink(raw, options.policy);
  if (!evaluation.allowed) return Object.freeze({ ok: false, reason: evaluation.reason });
  if (!options.userConfirmed) {
    return Object.freeze({ ok: false, reason: 'confirmation_required' });
  }
  return Object.freeze({ ok: true, intent: evaluation.link });
}

function failureDenyReason(
  artifact: Extract<ProjectedArtifact, { readonly kind: 'failure' }>,
): ArtifactIntentDenyReason {
  if (artifact.reason === 'permission-denied') return 'permission_denied';
  if (artifact.reason === 'too-large') return 'too_large';
  return 'artifact_unavailable';
}

export function createArtifactEmbedIntent(
  artifact: ProjectedArtifact,
  options: { readonly userInitiated: boolean },
): ArtifactIntentResult {
  if (artifact.kind === 'failure') {
    return Object.freeze({ ok: false, reason: failureDenyReason(artifact) });
  }
  if (!options.userInitiated) {
    return Object.freeze({ ok: false, reason: 'confirmation_required' });
  }

  let mode: ArtifactEmbedIntent['mode'];
  if (artifact.kind === 'image') {
    mode = 'native-image';
  } else if (artifact.kind === 'document') {
    mode = artifact.presentation === 'pdf' ? 'isolated-pdf-viewer' : 'native-text';
  } else {
    mode = 'native-media';
  }

  return Object.freeze({
    ok: true,
    intent: Object.freeze({
      kind: 'artifact-embed',
      artifactId: artifact.id,
      resource: artifact.resource,
      mode,
      autoplay: false,
      allowJavaScript: false,
      externalLinksRequirePolicy: true,
      requiresUserConfirmation: true,
      openAutomatically: false,
    }),
  });
}

export function createServiceOpenIntent(
  service: ProjectedService,
  options: {
    readonly mode: ServiceOpenMode;
    readonly userInitiated: boolean;
    readonly confirmed?: boolean;
  },
): ArtifactIntentResult {
  if (service.state === 'expired') {
    return Object.freeze({ ok: false, reason: 'service_expired' });
  }
  if (service.state === 'permission-denied') {
    return Object.freeze({ ok: false, reason: 'permission_denied' });
  }
  if (service.state === 'unavailable' || service.failure || !service.resource) {
    return Object.freeze({ ok: false, reason: 'service_unavailable' });
  }
  if (!service.modes.includes(options.mode)) {
    return Object.freeze({ ok: false, reason: 'mode_unavailable' });
  }
  if (options.mode === 'embedded' && service.embedSecurity !== 'isolated-origin') {
    return Object.freeze({ ok: false, reason: 'embed_not_isolated' });
  }
  if (!options.userInitiated) {
    return Object.freeze({ ok: false, reason: 'confirmation_required' });
  }
  if (service.state === 'confirmation-required' && options.confirmed !== true) {
    return Object.freeze({ ok: false, reason: 'confirmation_required' });
  }

  return Object.freeze({
    ok: true,
    intent: Object.freeze({
      kind: 'service-open',
      serviceId: service.id,
      resource: service.resource,
      mode: options.mode,
      embedSecurity: options.mode === 'embedded' ? service.embedSecurity : null,
      transport: 'gateway-resolved',
      requiresUserConfirmation: true,
      openAutomatically: false,
    }),
  });
}
