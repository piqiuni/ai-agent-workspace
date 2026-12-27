import type { HostProviderCapability, ModelInfo } from '../../lib/api/types';
import type { RecapCliProvider } from '../../lib/api/recap';

export interface CliModelOption {
  id: string;
  displayName: string;
  description: string | null;
  isDefault: boolean;
  source: 'detected' | 'recommended';
}

export interface CliProviderModelCatalog {
  provider: RecapCliProvider;
  providerLabel: string;
  options: CliModelOption[];
  defaultModelHint: string | null;
  providerAvailability: 'available' | 'unavailable' | 'unknown';
  providerVersion: string | null;
}

export const CLI_PROVIDER_DISPLAY_NAMES: Record<RecapCliProvider, string> = {
  codex: 'Codex',
  'claude-code': 'Claude Code',
  agy: 'AGY',
};

export const RECOMMENDED_CLI_MODELS: Record<RecapCliProvider, readonly CliModelOption[]> = {
  codex: [
    {
      id: 'gpt-5.4',
      displayName: 'gpt-5.4',
      description: null,
      isDefault: true,
      source: 'recommended',
    },
    {
      id: 'gpt-5.3-codex',
      displayName: 'gpt-5.3-codex',
      description: null,
      isDefault: false,
      source: 'recommended',
    },
    {
      id: 'gpt-5.2-codex',
      displayName: 'gpt-5.2-codex',
      description: null,
      isDefault: false,
      source: 'recommended',
    },
    {
      id: 'gpt-5-codex',
      displayName: 'gpt-5-codex',
      description: null,
      isDefault: false,
      source: 'recommended',
    },
    {
      id: 'gpt-5-mini',
      displayName: 'gpt-5-mini',
      description: null,
      isDefault: false,
      source: 'recommended',
    },
    {
      id: 'o4-mini',
      displayName: 'o4-mini',
      description: null,
      isDefault: false,
      source: 'recommended',
    },
  ],
  'claude-code': [
    {
      id: 'claude-sonnet-4-6',
      displayName: 'claude-sonnet-4-6',
      description: null,
      isDefault: true,
      source: 'recommended',
    },
    {
      id: 'claude-opus-4-6',
      displayName: 'claude-opus-4-6',
      description: null,
      isDefault: false,
      source: 'recommended',
    },
    {
      id: 'claude-haiku-4-5',
      displayName: 'claude-haiku-4-5',
      description: null,
      isDefault: false,
      source: 'recommended',
    },
    {
      id: 'claude-sonnet-4-5',
      displayName: 'claude-sonnet-4-5',
      description: null,
      isDefault: false,
      source: 'recommended',
    },
  ],
  agy: [
    { id: 'gemini-4-neon-high', displayName: 'Gemini Neon (High)', description: null, isDefault: false, source: 'recommended' },
    { id: 'gemini-4-neon-xhigh', displayName: 'Gemini Neon (XHigh)', description: null, isDefault: false, source: 'recommended' },
    { id: 'gemini-4-neon-medium', displayName: 'Gemini Neon (Medium)', description: null, isDefault: false, source: 'recommended' },
    { id: 'gemini-4-neon-low', displayName: 'Gemini Neon (Low)', description: null, isDefault: false, source: 'recommended' },
    { id: 'gemini-4-carbon-medium', displayName: 'Gemini Carbon (Medium)', description: null, isDefault: false, source: 'recommended' },
    { id: 'gemini-4-carbon-high', displayName: 'Gemini Carbon (High)', description: null, isDefault: false, source: 'recommended' },
    { id: 'gemini-4-carbon-low', displayName: 'Gemini Carbon (Low)', description: null, isDefault: false, source: 'recommended' },
    { id: 'gemini-helium-high', displayName: 'Gemini Helium (High)', description: null, isDefault: false, source: 'recommended' },
    { id: 'gemini-helium-xhigh', displayName: 'Gemini Helium (XHigh)', description: null, isDefault: false, source: 'recommended' },
    { id: 'gemini-helium-medium', displayName: 'Gemini Helium (Medium)', description: null, isDefault: false, source: 'recommended' },
    { id: 'gemini-helium-low', displayName: 'Gemini Helium (Low)', description: null, isDefault: false, source: 'recommended' },
    { id: 'gemini-4-hydrogen-high', displayName: 'Gemini Hydrogen (High)', description: null, isDefault: false, source: 'recommended' },
    { id: 'gemini-4-hydrogen-xhigh', displayName: 'Gemini Hydrogen (XHigh)', description: null, isDefault: false, source: 'recommended' },
    { id: 'gemini-4-hydrogen-medium', displayName: 'Gemini Hydrogen (Medium)', description: null, isDefault: false, source: 'recommended' },
    { id: 'gemini-4-hydrogen-low', displayName: 'Gemini Hydrogen (Low)', description: null, isDefault: false, source: 'recommended' },
    { id: 'gemini-pro-orchestrator-neon', displayName: 'Orchestrator (Neon)', description: null, isDefault: false, source: 'recommended' },
    { id: 'gemini-pro-orchestrator', displayName: 'Orchestrator (Carbon)', description: null, isDefault: false, source: 'recommended' },
    { id: 'claude-opus-5-5-low', displayName: 'Claude Opus 5.5 (Low)', description: null, isDefault: false, source: 'recommended' },
    { id: 'claude-opus-5-5-medium', displayName: 'Claude Opus 5.5 (Medium)', description: null, isDefault: false, source: 'recommended' },
    { id: 'claude-opus-5-5-high', displayName: 'Claude Opus 5.5 (High)', description: null, isDefault: false, source: 'recommended' },
    { id: 'claude-sonnet-5-5-low', displayName: 'Claude Sonnet 5.5 (Low)', description: null, isDefault: false, source: 'recommended' },
    { id: 'claude-sonnet-5-5-medium', displayName: 'Claude Sonnet 5.5 (Medium)', description: null, isDefault: false, source: 'recommended' },
    { id: 'claude-sonnet-5-5-high', displayName: 'Claude Sonnet 5.5 (High)', description: null, isDefault: false, source: 'recommended' },
    { id: 'claude-sonnet-4-6', displayName: 'claude-sonnet-4-6', description: null, isDefault: true, source: 'recommended' },
    { id: 'claude-opus-4-6', displayName: 'claude-opus-4-6', description: null, isDefault: false, source: 'recommended' },
    { id: 'gemini-2.5-pro', displayName: 'gemini-2.5-pro', description: null, isDefault: false, source: 'recommended' },
    { id: 'gpt-5', displayName: 'gpt-5', description: null, isDefault: false, source: 'recommended' },
  ],
};

function selectCapabilityDescriptor(
  provider: RecapCliProvider,
  hostId: string | null | undefined,
  capabilities: readonly HostProviderCapability[],
): HostProviderCapability | null {
  const matching = capabilities.filter((item) => item.provider === provider);
  if (matching.length === 0) return null;
  if (hostId) {
    const exact = matching.find((item) => item.hostId === hostId);
    if (exact) return exact;
  }
  return matching.find((item) => item.availability === 'available') ?? matching[0] ?? null;
}

export function resolveCliModelCatalog(
  provider: RecapCliProvider,
  params: {
    hostId?: string | null;
    providerCapabilities?: readonly HostProviderCapability[];
    hostModels?: readonly ModelInfo[];
    modelsByProvider?: Partial<Record<RecapCliProvider, readonly ModelInfo[]>>;
  } = {},
): CliProviderModelCatalog {
  const capabilities = params.providerCapabilities ?? [];
  const descriptor = selectCapabilityDescriptor(provider, params.hostId, capabilities);
  const providerAvailability: 'available' | 'unavailable' | 'unknown' = !descriptor
    ? 'unknown'
    : descriptor.availability === 'available'
      ? 'available'
      : descriptor.availability === 'unknown'
        ? 'unknown'
        : 'unavailable';

  const seen = new Set<string>();
  const options: CliModelOption[] = [];

  const liveModels =
    params.modelsByProvider?.[provider] && params.modelsByProvider[provider]!.length > 0
      ? params.modelsByProvider[provider]
      : provider === 'codex'
        ? params.hostModels
        : undefined;
  if (liveModels && liveModels.length > 0) {
    for (const model of liveModels) {
      const id = model.id?.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      options.push({
        id,
        displayName: model.displayName?.trim() || id,
        description: model.description ?? null,
        isDefault: Boolean(model.isDefault),
        source: 'detected',
      });
    }
  }

  const hasDetectedDefault = options.some((item) => item.isDefault);
  for (const fallback of RECOMMENDED_CLI_MODELS[provider] ?? []) {
    if (seen.has(fallback.id)) continue;
    seen.add(fallback.id);
    options.push({
      ...fallback,
      isDefault: hasDetectedDefault ? false : fallback.isDefault,
    });
  }

  const defaultOption = options.find((item) => item.isDefault) ?? options[0] ?? null;

  return {
    provider,
    providerLabel: CLI_PROVIDER_DISPLAY_NAMES[provider] ?? provider,
    options,
    defaultModelHint: defaultOption?.id ?? null,
    providerAvailability,
    providerVersion: descriptor?.version ?? null,
  };
}

export function filterCliModelOptions(
  options: readonly CliModelOption[],
  query: string,
): CliModelOption[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...options];
  return options.filter(
    (item) =>
      item.id.toLowerCase().includes(needle) ||
      item.displayName.toLowerCase().includes(needle),
  );
}
