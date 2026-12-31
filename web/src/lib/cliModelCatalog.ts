import type { AcpUsage, ModelInfo, ProviderId } from './api';

export const CLI_PROVIDER_ORDER: readonly ProviderId[] = [
  'codex',
  'claude-code',
  'agy',
];

export const CLI_PROVIDER_LABELS: Record<ProviderId, string> = {
  codex: 'Codex',
  'claude-code': 'Claude Code',
  agy: 'AGY',
};

export const DEFAULT_CLI_MODEL_IDS: Record<ProviderId, string> = {
  codex: 'gpt-5.4',
  'claude-code': 'claude-sonnet-4-6',
  agy: 'claude-sonnet-4-6',
};

export const BUILT_IN_CLI_MODELS: Record<ProviderId, readonly ModelInfo[]> = {
  codex: [
    {
      id: 'gpt-5.4',
      displayName: 'gpt-5.4',
      description: null,
      isDefault: true,
      defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'gpt-5',
      displayName: 'gpt-5',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'gpt-5-mini',
      displayName: 'gpt-5-mini',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'max'],
    },
    {
      id: 'o3',
      displayName: 'o3',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: ['low', 'medium', 'high'],
    },
    {
      id: 'o4-mini',
      displayName: 'o4-mini',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: ['low', 'medium', 'high'],
    },
  ],
  'claude-code': [
    {
      id: 'claude-sonnet-4-6',
      displayName: 'claude-sonnet-4-6',
      description: null,
      isDefault: true,
      defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'max'],
    },
    {
      id: 'claude-opus-4-6',
      displayName: 'claude-opus-4-6',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'high',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'max'],
    },
    {
      id: 'claude-haiku-4-5',
      displayName: 'claude-haiku-4-5',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'max'],
    },
  ],
  agy: [
    {
      id: 'gemini-4-neon-high',
      displayName: 'Gemini Neon (High)',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'high',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'gemini-4-neon-xhigh',
      displayName: 'Gemini Neon (XHigh)',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'xhigh',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'gemini-4-neon-medium',
      displayName: 'Gemini Neon (Medium)',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'gemini-4-neon-low',
      displayName: 'Gemini Neon (Low)',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'low',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'gemini-4-carbon-medium',
      displayName: 'Gemini Carbon (Medium)',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'gemini-4-carbon-high',
      displayName: 'Gemini Carbon (High)',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'high',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'gemini-4-carbon-low',
      displayName: 'Gemini Carbon (Low)',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'low',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'gemini-helium-high',
      displayName: 'Gemini Helium (High)',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'high',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'gemini-helium-xhigh',
      displayName: 'Gemini Helium (XHigh)',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'xhigh',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'gemini-helium-medium',
      displayName: 'Gemini Helium (Medium)',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'gemini-helium-low',
      displayName: 'Gemini Helium (Low)',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'low',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'gemini-4-hydrogen-high',
      displayName: 'Gemini Hydrogen (High)',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'high',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'gemini-4-hydrogen-xhigh',
      displayName: 'Gemini Hydrogen (XHigh)',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'xhigh',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'gemini-4-hydrogen-medium',
      displayName: 'Gemini Hydrogen (Medium)',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'gemini-4-hydrogen-low',
      displayName: 'Gemini Hydrogen (Low)',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'low',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'gemini-pro-orchestrator-neon',
      displayName: 'Orchestrator (Neon)',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'high',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'gemini-pro-orchestrator',
      displayName: 'Orchestrator (Carbon)',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'claude-opus-5-5-low',
      displayName: 'Claude Opus 5.5 (Low)',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'low',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'claude-opus-5-5-medium',
      displayName: 'Claude Opus 5.5 (Medium)',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'claude-opus-5-5-high',
      displayName: 'Claude Opus 5.5 (High)',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'high',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'claude-sonnet-5-5-low',
      displayName: 'Claude Sonnet 5.5 (Low)',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'low',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'claude-sonnet-5-5-medium',
      displayName: 'Claude Sonnet 5.5 (Medium)',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'claude-sonnet-5-5-high',
      displayName: 'Claude Sonnet 5.5 (High)',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'high',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'claude-sonnet-4-6',
      displayName: 'claude-sonnet-4-6',
      description: null,
      isDefault: true,
      defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'claude-opus-4-6',
      displayName: 'claude-opus-4-6',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'high',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'gemini-2.5-pro',
      displayName: 'gemini-2.5-pro',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'gpt-5',
      displayName: 'gpt-5',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
  ],
};

const PLACEHOLDER_DISPLAY_MODEL_RE = /^<[^>]+>$/;

/**
 * Strip CLI-internal placeholder model strings such as `<synthetic>` so the
 * composer falls back to a concrete/default model label.
 */
export function sanitizeDisplayModelName(value: string | null | undefined): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || PLACEHOLDER_DISPLAY_MODEL_RE.test(trimmed)) return '';
  return trimmed;
}

function cleanModelId(value: string | null | undefined): string {
  return sanitizeDisplayModelName(value);
}

function findModelEntry(models: readonly ModelInfo[], candidate: string): ModelInfo | null {
  if (!candidate) return null;
  return (
    models.find((entry) => entry.id === candidate) ??
    models.find((entry) => entry.displayName === candidate) ??
    null
  );
}

/**
 * Returns selectable models for a CLI provider. Prefers live host-reported
 * `modelsByProvider[provider]` when non-empty; falls back to legacy Codex
 * `hostModels` or built-in presets.
 */
export function modelsForProvider(
  provider: ProviderId,
  hostModels?: readonly ModelInfo[],
  modelsByProvider?: Partial<Record<ProviderId, readonly ModelInfo[]>>,
): ModelInfo[] {
  const providerLive = modelsByProvider?.[provider];
  if (providerLive && providerLive.length > 0) {
    return [...providerLive];
  }
  if (provider === 'codex') {
    return hostModels && hostModels.length > 0
      ? [...hostModels]
      : [...BUILT_IN_CLI_MODELS.codex];
  }
  return [...BUILT_IN_CLI_MODELS[provider]];
}

export interface ResolveConcreteModelInput {
  provider: ProviderId;
  modelOverride?: string | null;
  sessionModel?: string | null;
  configuredModel?: string | null;
  hostModels?: readonly ModelInfo[];
  modelsByProvider?: Partial<Record<ProviderId, readonly ModelInfo[]>>;
}

export interface ResolvedConcreteModel {
  id: string;
  displayName: string;
  entry: ModelInfo | null;
  source: 'override' | 'session' | 'configured' | 'default' | 'builtin';
}

/**
 * Resolves a concrete, display-ready model identifier for any CLI provider:
 * modelOverride -> sessionModel -> configuredModel -> live isDefault -> built-in default.
 */
export function resolveConcreteModel({
  provider,
  modelOverride,
  sessionModel,
  configuredModel,
  hostModels,
  modelsByProvider,
}: ResolveConcreteModelInput): ResolvedConcreteModel {
  const models = modelsForProvider(provider, hostModels, modelsByProvider);
  const overrideId = cleanModelId(modelOverride);
  if (overrideId) {
    const entry = findModelEntry(models, overrideId);
    return {
      id: entry?.id ?? overrideId,
      displayName: entry?.displayName ?? overrideId,
      entry,
      source: 'override',
    };
  }
  const sessionId = cleanModelId(sessionModel);
  if (sessionId) {
    const entry = findModelEntry(models, sessionId);
    return {
      id: entry?.id ?? sessionId,
      displayName: entry?.displayName ?? sessionId,
      entry,
      source: 'session',
    };
  }
  const configuredId = cleanModelId(configuredModel);
  if (configuredId) {
    const entry = findModelEntry(models, configuredId);
    return {
      id: entry?.id ?? configuredId,
      displayName: entry?.displayName ?? configuredId,
      entry,
      source: 'configured',
    };
  }
  const defaultEntry =
    (provider === 'codex' ? hostModels?.find((entry) => entry.isDefault) : undefined) ??
    models.find((entry) => entry.isDefault) ??
    null;
  if (defaultEntry) {
    return {
      id: defaultEntry.id,
      displayName: defaultEntry.displayName,
      entry: defaultEntry,
      source: 'default',
    };
  }
  const builtinId = DEFAULT_CLI_MODEL_IDS[provider];
  const builtinEntry = findModelEntry(BUILT_IN_CLI_MODELS[provider], builtinId);
  return {
    id: builtinEntry?.id ?? builtinId,
    displayName: builtinEntry?.displayName ?? builtinId,
    entry: builtinEntry,
    source: 'builtin',
  };
}

export function resolveConcreteEffort({
  matchedModel,
  effortOverride,
  sessionEffort,
  configuredEffort,
}: {
  matchedModel?: ModelInfo | null;
  effortOverride?: string | null;
  sessionEffort?: string | null;
  configuredEffort?: string | null;
}): string {
  return (
    cleanModelId(effortOverride) ||
    cleanModelId(sessionEffort) ||
    cleanModelId(configuredEffort) ||
    cleanModelId(matchedModel?.defaultReasoningEffort) ||
    ''
  );
}

/**
 * Known model context window limits (tokens) for accurate remaining-capacity
 * rings when providers omit an explicit `size` field.
 */
export function resolveModelContextWindow(
  model?: string | null,
  provider?: ProviderId | null,
): number {
  const normalized = cleanModelId(model).toLowerCase();
  if (normalized) {
    if (normalized.includes('claude')) {
      return /\b1m\b|\[1m\]|-1m\b/i.test(normalized) ? 1_000_000 : 200_000;
    }
    if (normalized.includes('gemini')) return 1_000_000;
    if (normalized.includes('gpt-4.1')) return 1_047_576;
    if (normalized.includes('gpt-5')) return 272_000;
    if (/(?:^|[/:])(?:o3|o4-mini)(?:[-/:]|$)/.test(normalized)) return 200_000;
    if (normalized.includes('deepseek')) return 128_000;
  }
  if (provider === 'codex') return 272_000;
  if (provider === 'claude-code' || provider === 'agy') return 200_000;
  return 200_000;
}

export interface ContextCapacitySnapshot {
  used: number;
  size: number;
  available: number;
  availablePct: number;
  usedPct: number;
  tone: 'normal' | 'warn' | 'danger';
}

export function resolveContextCapacity(
  usage: Pick<AcpUsage, 'used' | 'size' | 'autoCompactWindow'> | null | undefined,
  model?: string | null,
  provider?: ProviderId | null,
): ContextCapacitySnapshot {
  const explicitSize =
    typeof usage?.size === 'number' && Number.isFinite(usage.size) && usage.size > 0
      ? Math.round(usage.size)
      : null;
  const rawSize = explicitSize ?? resolveModelContextWindow(model, provider);
  const autoCompact =
    typeof usage?.autoCompactWindow === 'number' &&
    Number.isFinite(usage.autoCompactWindow) &&
    usage.autoCompactWindow > 0
      ? Math.round(usage.autoCompactWindow)
      : null;
  const size = autoCompact !== null ? Math.min(rawSize, autoCompact) : rawSize;
  const rawUsed =
    typeof usage?.used === 'number' && Number.isFinite(usage.used) && usage.used >= 0
      ? Math.round(usage.used)
      : 0;
  const available = Math.max(0, size - rawUsed);
  const availablePct =
    size > 0 ? Math.max(0, Math.min(100, Math.round((available / size) * 100))) : 100;
  const usedPct =
    size > 0 ? Math.max(0, Math.min(100, Math.round((rawUsed / size) * 100))) : 0;
  const tone: ContextCapacitySnapshot['tone'] =
    usedPct > 90 ? 'danger' : usedPct > 75 ? 'warn' : 'normal';
  return {
    used: rawUsed,
    size,
    available,
    availablePct,
    usedPct,
    tone,
  };
}

export function formatEffortPillLabel(level: string): string {
  switch (level.toLowerCase()) {
    case 'none':
      return 'None';
    case 'low':
      return 'Low';
    case 'medium':
      return 'Med';
    case 'high':
      return 'High';
    case 'xhigh':
      return 'XHigh';
    case 'max':
      return 'Max';
    default:
      return level;
  }
}
