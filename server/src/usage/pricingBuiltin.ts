import type {
  UsageModelPrice,
  UsagePricingCatalogEntry,
  UsageProviderId,
} from "./types.js";

const catalogEntry = (
  model: string,
  provider: UsageProviderId,
  inputPer1M: number,
  cachedInputPer1M: number,
  cacheWritePer1M: number,
  outputPer1M: number,
): UsagePricingCatalogEntry => ({
  model,
  provider,
  price: { inputPer1M, cachedInputPer1M, cacheWritePer1M, outputPer1M },
});

/**
 * ADR 0028 §2.5 + Wave 11 (#128): Built-in baseline pricing catalog (USD per 1M tokens).
 * Frontier and self-deployed families (DeepSeek, GPT-6, Claude 5, Gemini 4) are
 * API-equivalent estimation baselines. Users can override any model losslessly via
 * `pricingOverrides`, map via `modelAliases`, or supersede via Sub2API/LiteLLM remote pricing.
 */
export const DEFAULT_PRICING_CATALOG: readonly UsagePricingCatalogEntry[] = [
  // OpenAI / Codex (GPT-6 frontier API-equivalent baselines + GPT-5/4/o-series)
  catalogEntry("gpt-6.3-astra", "codex", 3.5, 0.35, 0, 21),
  catalogEntry("gpt-6.2-astra", "codex", 3.0, 0.3, 0, 18),
  catalogEntry("gpt-6.2-sol", "codex", 2.5, 0.25, 0, 15),
  catalogEntry("gpt-6.1-sol", "codex", 2.0, 0.2, 0, 12),
  catalogEntry("gpt-6", "codex", 2.0, 0.2, 0, 12),
  catalogEntry("gpt-5.4-codex", "codex", 1.75, 0.175, 0, 14),
  catalogEntry("gpt-5.4", "codex", 1.75, 0.175, 0, 14),
  catalogEntry("gpt-5.3-codex", "codex", 1.75, 0.175, 0, 14),
  catalogEntry("gpt-5.3", "codex", 1.75, 0.175, 0, 14),
  catalogEntry("gpt-5.2-codex", "codex", 1.75, 0.175, 0, 14),
  catalogEntry("gpt-5.2", "codex", 1.75, 0.175, 0, 14),
  catalogEntry("gpt-5.1-codex", "codex", 1.25, 0.125, 0, 10),
  catalogEntry("gpt-5.1", "codex", 1.25, 0.125, 0, 10),
  catalogEntry("gpt-5", "codex", 1.25, 0.125, 0, 10),
  catalogEntry("gpt-5-codex", "codex", 1.25, 0.125, 0, 10),
  catalogEntry("gpt-5-mini", "codex", 0.25, 0.025, 0, 2),
  catalogEntry("gpt-5-nano", "codex", 0.05, 0.005, 0, 0.4),
  catalogEntry("o1", "codex", 15, 7.5, 0, 60),
  catalogEntry("o3-pro", "codex", 20, 0, 0, 80),
  catalogEntry("o3-mini", "codex", 1.1, 0.55, 0, 4.4),
  catalogEntry("o3", "codex", 2, 0.5, 0, 8),
  catalogEntry("o4-mini", "codex", 1.1, 0.275, 0, 4.4),
  catalogEntry("codex-mini", "codex", 1.5, 0.375, 0, 6),
  catalogEntry("gpt-4.1", "codex", 2, 0.5, 0, 8),
  catalogEntry("gpt-4.1-mini", "codex", 0.4, 0.1, 0, 1.6),
  catalogEntry("gpt-4o", "codex", 2.5, 1.25, 0, 10),

  // DeepSeek family (API-equivalent baselines; covers self-deploy / flash variants)
  catalogEntry("deepseek-v4.1-flash", "codex", 0.14, 0.035, 0, 0.28),
  catalogEntry("deepseek-v4", "codex", 0.27, 0.07, 0, 1.1),
  catalogEntry("deepseek-v3", "codex", 0.27, 0.07, 0, 1.1),
  catalogEntry("deepseek-r1", "codex", 0.55, 0.14, 0, 2.19),
  catalogEntry("deepseek-chat", "codex", 0.27, 0.07, 0, 1.1),
  catalogEntry("deepseek-reasoner", "codex", 0.55, 0.14, 0, 2.19),

  // Anthropic / Claude (Claude 5 frontier API-equivalent baselines + Claude 4/3.x)
  catalogEntry("claude-opus-5-5", "claude-code", 15, 1.5, 18.75, 75),
  catalogEntry("claude-sonnet-5-5", "claude-code", 3, 0.3, 3.75, 15),
  catalogEntry("claude-haiku-5-5", "claude-code", 1, 0.1, 1.25, 5),
  catalogEntry("claude-opus-4-6", "claude-code", 15, 1.5, 18.75, 75),
  catalogEntry("claude-sonnet-4-6", "claude-code", 3, 0.3, 3.75, 15),
  catalogEntry("claude-opus-4-5", "claude-code", 15, 1.5, 18.75, 75),
  catalogEntry("claude-opus-4-1", "claude-code", 15, 1.5, 18.75, 75),
  catalogEntry("claude-opus-4", "claude-code", 15, 1.5, 18.75, 75),
  catalogEntry("claude-sonnet-4-5", "claude-code", 3, 0.3, 3.75, 15),
  catalogEntry("claude-sonnet-4", "claude-code", 3, 0.3, 3.75, 15),
  catalogEntry("claude-3-7-sonnet", "claude-code", 3, 0.3, 3.75, 15),
  catalogEntry("claude-3-5-sonnet", "claude-code", 3, 0.3, 3.75, 15),
  catalogEntry("claude-haiku-4-5", "claude-code", 1, 0.1, 1.25, 5),
  catalogEntry("claude-3-5-haiku", "claude-code", 0.8, 0.08, 1, 4),

  // Google / Gemini / AGY (Gemini 4 & 3.8 frontier API-equivalent baselines + 2.5)
  catalogEntry("gemini-4-neon-high", "agy", 2.5, 0.625, 0, 15),
  catalogEntry("gemini-4-neon", "agy", 2.0, 0.5, 0, 12),
  catalogEntry("gemini-4-helium", "agy", 1.5, 0.375, 0, 10),
  catalogEntry("gemini-4-argon", "agy", 1.25, 0.3125, 0, 10),
  catalogEntry("gemini-4-carbon", "agy", 1.5, 0.375, 0, 10),
  catalogEntry("gemini-4-hydrogen", "agy", 0.5, 0.125, 0, 3),
  catalogEntry("gemini-3.8-flash", "agy", 0.3, 0.075, 0, 2.5),
  catalogEntry("gemini-3-pro", "agy", 1.25, 0.3125, 0, 10),
  catalogEntry("gemini-3-flash", "agy", 0.3, 0.075, 0, 2.5),
  catalogEntry("gemini-2.5-pro", "agy", 1.25, 0.3125, 0, 10),
  catalogEntry("gemini-2.5-flash", "agy", 0.3, 0.075, 0, 2.5),
];

export const BUILTIN_PRICE_MAP = new Map<string, UsageModelPrice>(
  DEFAULT_PRICING_CATALOG.map((entry) => [entry.model.toLowerCase(), entry.price]),
);

export const CODEX_LEGACY_DEFAULT_MODEL = "codex-legacy";
export const CODEX_DEFAULT_BASELINE_KEY = "codex-default";

/**
 * Default Codex API-equivalent baseline (aligned with GPT-5.2/5.3 Codex tier)
 * used ONLY for legacy Codex sessions whose JSONL lacks any model identifier
 * after parser v4 scanning or whose source file was pruned from disk.
 */
export const CODEX_LEGACY_BASELINE_PRICE: UsageModelPrice = {
  inputPer1M: 1.75,
  cachedInputPer1M: 0.175,
  cacheWritePer1M: 0,
  outputPer1M: 14,
};

/**
 * Family-level prefix fallbacks evaluated ONLY after overrides, aliases, remote
 * pricing, and exact/longest-prefix built-in entries do not match.
 * Strictly requires separator boundary (`prefixMatchesModel`) so unknown models
 * remain honestly unpriced.
 */
export const BUILTIN_FAMILY_FALLBACKS = new Map<string, UsageModelPrice>([
  ["deepseek", { inputPer1M: 0.27, cachedInputPer1M: 0.07, cacheWritePer1M: 0, outputPer1M: 1.1 }],
  ["claude-opus-5", { inputPer1M: 15, cachedInputPer1M: 1.5, cacheWritePer1M: 18.75, outputPer1M: 75 }],
  ["claude-sonnet-5", { inputPer1M: 3, cachedInputPer1M: 0.3, cacheWritePer1M: 3.75, outputPer1M: 15 }],
  ["claude-haiku-5", { inputPer1M: 1, cachedInputPer1M: 0.1, cacheWritePer1M: 1.25, outputPer1M: 5 }],
  ["gemini-4", { inputPer1M: 1.25, cachedInputPer1M: 0.3125, cacheWritePer1M: 0, outputPer1M: 10 }],
  ["gemini-pro", { inputPer1M: 1.25, cachedInputPer1M: 0.3125, cacheWritePer1M: 0, outputPer1M: 10 }],
  ["gemini-flash", { inputPer1M: 0.3, cachedInputPer1M: 0.075, cacheWritePer1M: 0, outputPer1M: 2.5 }],
  [CODEX_LEGACY_DEFAULT_MODEL, { ...CODEX_LEGACY_BASELINE_PRICE }],
  [CODEX_DEFAULT_BASELINE_KEY, { ...CODEX_LEGACY_BASELINE_PRICE }],
]);
