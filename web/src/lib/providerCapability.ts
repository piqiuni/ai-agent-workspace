import type {
  CapabilitySupport,
  ProviderAvailability,
  ProviderCapability,
  ProviderCapabilityDescriptor,
} from './api';

export type CapabilityTone = 'ok' | 'warn' | 'muted';
export type NativeInputMode = 'passthrough' | 'blocked';
export type MentionInputMode = 'passthrough' | 'picker';

const CAPABILITY_NAMES: Partial<Record<ProviderCapability, string>> = {
  send: 'Send',
  interrupt: 'Interrupt',
  slash: 'Native /',
  mention: 'Native @',
};

const COMPOSER_CAPABILITIES: ProviderCapability[] = [
  'send',
  'interrupt',
  'slash',
  'mention',
];

export function capabilityLabel(support: CapabilitySupport): string {
  if (support === 'supported') return 'Supported';
  if (support === 'unsupported') return 'Not supported';
  return 'Unknown';
}

export function capabilityTone(support: CapabilitySupport): CapabilityTone {
  if (support === 'supported') return 'ok';
  if (support === 'unknown') return 'muted';
  return 'warn';
}

export function availabilityLabel(availability: ProviderAvailability): string {
  if (availability === 'available') return 'Available';
  if (availability === 'missing') return 'Not installed';
  if (availability === 'unsupported') return 'Not supported';
  return 'Unknown';
}

/**
 * A failed or missing descriptor is not evidence of support. Providers that did
 * not declare a capability are reported as `unknown` instead of being guessed.
 */
export function capabilitySupport(
  descriptor: ProviderCapabilityDescriptor | null | undefined,
  capability: ProviderCapability,
): CapabilitySupport {
  return descriptor?.capabilities?.[capability] ?? 'unknown';
}

export interface CapabilityStatusRow {
  capability: ProviderCapability;
  name: string;
  support: CapabilitySupport;
  label: string;
  tone: CapabilityTone;
}

export function capabilityStatusRow(
  descriptor: ProviderCapabilityDescriptor | null | undefined,
  capability: ProviderCapability,
): CapabilityStatusRow {
  const support = capabilitySupport(descriptor, capability);
  return {
    capability,
    name: CAPABILITY_NAMES[capability] ?? capability,
    support,
    label: capabilityLabel(support),
    tone: capabilityTone(support),
  };
}

/**
 * Composer status chips. Only capabilities the Provider did not declare as
 * supported are shown, so `unknown` and `unsupported` are never hidden behind a
 * uniform control. Without a descriptor there is nothing provider-specific to
 * show.
 */
export function composerCapabilityRows(
  descriptor: ProviderCapabilityDescriptor | null | undefined,
): CapabilityStatusRow[] {
  if (!descriptor) return [];
  return COMPOSER_CAPABILITIES
    .map((capability) => capabilityStatusRow(descriptor, capability))
    .filter((row) => row.support !== 'supported');
}

/**
 * Native slash stays the Provider's syntax. Only an explicit `unsupported`
 * claim lets the workbench intercept a slash-shaped draft; `supported` and
 * `unknown` channels are passed through untouched. A missing descriptor keeps
 * the conservative guard because there is no Provider evidence at all.
 */
export function nativeSlashMode(
  descriptor: ProviderCapabilityDescriptor | null | undefined,
): NativeInputMode {
  if (!descriptor) return 'blocked';
  return descriptor.capabilities.slash === 'unsupported' ? 'blocked' : 'passthrough';
}

export function nativeSlashBlockReason(
  descriptor: ProviderCapabilityDescriptor | null | undefined,
): string | null {
  return nativeSlashMode(descriptor) === 'blocked'
    ? 'Native slash commands are not available in this composer.'
    : null;
}

/**
 * The workspace file picker is a workbench feature, not the Provider's mention
 * parser. It may only take over `@` when the Provider explicitly has no native
 * mention channel; otherwise `@` belongs to the CLI and stays untouched.
 */
export function composerMentionMode(
  descriptor: ProviderCapabilityDescriptor | null | undefined,
): MentionInputMode {
  if (!descriptor) return 'picker';
  return descriptor.capabilities.mention === 'unsupported' ? 'picker' : 'passthrough';
}

/** Legacy behavior is kept when capability metadata could not be loaded. */
export function composerSendAllowed(
  descriptor: ProviderCapabilityDescriptor | null | undefined,
): boolean {
  return !descriptor || descriptor.capabilities.send === 'supported';
}

export function composerInterruptAllowed(
  descriptor: ProviderCapabilityDescriptor | null | undefined,
): boolean {
  return !descriptor || descriptor.capabilities.interrupt === 'supported';
}
