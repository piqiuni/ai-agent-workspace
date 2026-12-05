import path from "node:path";
import { clipSwarmText, redactSwarmText } from "../agySwarm/firewall.js";
import {
  USAGE_PROVIDERS,
  type UsageBillingMode,
  type UsageBudgetLimit,
  type UsageCostSource,
  type UsageModelPrice,
  type UsagePricingCatalogEntry,
  type UsageProviderId,
  type UsageUserSettings,
} from "./types.js";

const MAX_PRICING_OVERRIDES = 128;
const MAX_MODEL_KEY_LEN = 128;
const MAX_PRICE_PER_1M = 10_000;
const SUBSCRIPTION_PLAN_RE = /^(?:plus|pro|team|enterprise|business|edu|chatgpt|max)/i;
const PROVIDER_SET = new Set<string>(USAGE_PROVIDERS);

/**
 * ADR 0028 §2.5: Built-in baseline pricing catalog (USD per 1M tokens).
 * Read-only reference exposed via `GET /api/usage/settings`; users can override
 * any model key losslessly via `pricingOverrides`.
 */
export const DEFAULT_PRICING_CATALOG: readonly UsagePricingCatalogEntry[] = [
  // OpenAI / Codex
  {
    model: "gpt-5.2",
    provider: "codex",
    price: { inputPer1M: 1.75, cachedInputPer1M: 0.175, cacheWritePer1M: 0, outputPer1M: 14 },
  },
  {
    model: "gpt-5.1",
    provider: "codex",
    price: { inputPer1M: 1.25, cachedInputPer1M: 0.125, cacheWritePer1M: 0, outputPer1M: 10 },
  },
  {
    model: "gpt-5",
    provider: "codex",
    price: { inputPer1M: 1.25, cachedInputPer1M: 0.125, cacheWritePer1M: 0, outputPer1M: 10 },
  },
  {
    model: "gpt-5-codex",
    provider: "codex",
    price: { inputPer1M: 1.25, cachedInputPer1M: 0.125, cacheWritePer1M: 0, outputPer1M: 10 },
  },
  {
    model: "gpt-5-mini",
    provider: "codex",
    price: { inputPer1M: 0.25, cachedInputPer1M: 0.025, cacheWritePer1M: 0, outputPer1M: 2 },
  },
  {
    model: "gpt-5-nano",
    provider: "codex",
    price: { inputPer1M: 0.05, cachedInputPer1M: 0.005, cacheWritePer1M: 0, outputPer1M: 0.4 },
  },
  {
    model: "o3",
    provider: "codex",
    price: { inputPer1M: 2, cachedInputPer1M: 0.5, cacheWritePer1M: 0, outputPer1M: 8 },
  },
  {
    model: "o4-mini",
    provider: "codex",
    price: { inputPer1M: 1.1, cachedInputPer1M: 0.275, cacheWritePer1M: 0, outputPer1M: 4.4 },
  },
  {
    model: "gpt-4.1",
    provider: "codex",
    price: { inputPer1M: 2, cachedInputPer1M: 0.5, cacheWritePer1M: 0, outputPer1M: 8 },
  },
  {
    model: "gpt-4.1-mini",
    provider: "codex",
    price: { inputPer1M: 0.4, cachedInputPer1M: 0.1, cacheWritePer1M: 0, outputPer1M: 1.6 },
  },
  {
    model: "gpt-4o",
    provider: "codex",
    price: { inputPer1M: 2.5, cachedInputPer1M: 1.25, cacheWritePer1M: 0, outputPer1M: 10 },
  },
  // Anthropic / Claude
  {
    model: "claude-opus-4-1",
    provider: "claude-code",
    price: { inputPer1M: 15, cachedInputPer1M: 1.5, cacheWritePer1M: 18.75, outputPer1M: 75 },
  },
  {
    model: "claude-opus-4",
    provider: "claude-code",
    price: { inputPer1M: 15, cachedInputPer1M: 1.5, cacheWritePer1M: 18.75, outputPer1M: 75 },
  },
  {
    model: "claude-sonnet-4-5",
    provider: "claude-code",
    price: { inputPer1M: 3, cachedInputPer1M: 0.3, cacheWritePer1M: 3.75, outputPer1M: 15 },
  },
  {
    model: "claude-sonnet-4",
    provider: "claude-code",
    price: { inputPer1M: 3, cachedInputPer1M: 0.3, cacheWritePer1M: 3.75, outputPer1M: 15 },
  },
  {
    model: "claude-3-7-sonnet",
    provider: "claude-code",
    price: { inputPer1M: 3, cachedInputPer1M: 0.3, cacheWritePer1M: 3.75, outputPer1M: 15 },
  },
  {
    model: "claude-3-5-sonnet",
    provider: "claude-code",
    price: { inputPer1M: 3, cachedInputPer1M: 0.3, cacheWritePer1M: 3.75, outputPer1M: 15 },
  },
  {
    model: "claude-haiku-4-5",
    provider: "claude-code",
    price: { inputPer1M: 1, cachedInputPer1M: 0.1, cacheWritePer1M: 1.25, outputPer1M: 5 },
  },
  {
    model: "claude-3-5-haiku",
    provider: "claude-code",
    price: { inputPer1M: 0.8, cachedInputPer1M: 0.08, cacheWritePer1M: 1, outputPer1M: 4 },
  },
  // Google / Gemini
  {
    model: "gemini-2.5-pro",
    provider: "agy",
    price: { inputPer1M: 1.25, cachedInputPer1M: 0.3125, cacheWritePer1M: 0, outputPer1M: 10 },
  },
  {
    model: "gemini-2.5-flash",
    provider: "agy",
    price: { inputPer1M: 0.3, cachedInputPer1M: 0.075, cacheWritePer1M: 0, outputPer1M: 2.5 },
  },
];

const BUILTIN_PRICE_MAP = new Map<string, UsageModelPrice>(
  DEFAULT_PRICING_CATALOG.map((entry) => [entry.model.toLowerCase(), entry.price]),
);

export function defaultUsageBudgetLimit(): UsageBudgetLimit {
  return {
    monthlyUsdLimit: null,
    monthlyTokenLimit: null,
    warnThresholdPercent: 80,
  };
}

export function defaultUsageUserSettings(): UsageUserSettings {
  return {
    pricingOverrides: {},
    providerModes: {},
    budgets: {
      global: defaultUsageBudgetLimit(),
      byProvider: {},
    },
  };
}

export function cloneDefaultPricingCatalog(): UsagePricingCatalogEntry[] {
  return DEFAULT_PRICING_CATALOG.map((entry) => ({
    model: entry.model,
    provider: entry.provider,
    price: { ...entry.price },
  }));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isValidPriceNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_PRICE_PER_1M;
}

function validateModelPrice(raw: unknown, pathLabel: string): { ok: true; price: UsageModelPrice } | { ok: false; error: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, error: `${pathLabel} must be an object` };
  }
  const allowedKeys = new Set(["inputPer1M", "cachedInputPer1M", "cacheWritePer1M", "outputPer1M"]);
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) {
      return { ok: false, error: `${pathLabel} contains unknown field "${key}"` };
    }
  }
  const { inputPer1M, cachedInputPer1M, cacheWritePer1M, outputPer1M } = raw;
  if (
    !isValidPriceNumber(inputPer1M) ||
    !isValidPriceNumber(cachedInputPer1M) ||
    !isValidPriceNumber(cacheWritePer1M) ||
    !isValidPriceNumber(outputPer1M)
  ) {
    return {
      ok: false,
      error: `${pathLabel} prices must be finite numbers between 0 and ${MAX_PRICE_PER_1M}`,
    };
  }
  return {
    ok: true,
    price: { inputPer1M, cachedInputPer1M, cacheWritePer1M, outputPer1M },
  };
}

function validateBudgetLimit(raw: unknown, pathLabel: string): { ok: true; limit: UsageBudgetLimit } | { ok: false; error: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, error: `${pathLabel} must be an object` };
  }
  const allowedKeys = new Set(["monthlyUsdLimit", "monthlyTokenLimit", "warnThresholdPercent"]);
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) {
      return { ok: false, error: `${pathLabel} contains unknown field "${key}"` };
    }
  }
  const rawUsd = raw.monthlyUsdLimit === undefined ? null : raw.monthlyUsdLimit;
  if (rawUsd !== null && (typeof rawUsd !== "number" || !Number.isFinite(rawUsd) || rawUsd <= 0)) {
    return { ok: false, error: `${pathLabel}.monthlyUsdLimit must be null or a positive number` };
  }
  const rawTokens = raw.monthlyTokenLimit === undefined ? null : raw.monthlyTokenLimit;
  if (rawTokens !== null && (typeof rawTokens !== "number" || !Number.isFinite(rawTokens) || rawTokens <= 0)) {
    return { ok: false, error: `${pathLabel}.monthlyTokenLimit must be null or a positive number` };
  }
  const rawWarn = raw.warnThresholdPercent === undefined ? 80 : raw.warnThresholdPercent;
  if (
    typeof rawWarn !== "number" ||
    !Number.isInteger(rawWarn) ||
    rawWarn < 1 ||
    rawWarn > 100
  ) {
    return { ok: false, error: `${pathLabel}.warnThresholdPercent must be an integer between 1 and 100` };
  }
  return {
    ok: true,
    limit: {
      monthlyUsdLimit: rawUsd,
      monthlyTokenLimit: rawTokens === null ? null : Math.round(rawTokens),
      warnThresholdPercent: rawWarn,
    },
  };
}

export function validateUsageUserSettings(
  raw: unknown,
): { ok: true; settings: UsageUserSettings } | { ok: false; error: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, error: "Settings payload must be a JSON object" };
  }
  const allowedTop = new Set(["pricingOverrides", "providerModes", "budgets"]);
  for (const key of Object.keys(raw)) {
    if (!allowedTop.has(key)) {
      return { ok: false, error: `Unknown settings field "${key}"` };
    }
  }

  // pricingOverrides
  if (!isPlainRecord(raw.pricingOverrides)) {
    return { ok: false, error: "pricingOverrides must be an object" };
  }
  const overrideEntries = Object.entries(raw.pricingOverrides);
  if (overrideEntries.length > MAX_PRICING_OVERRIDES) {
    return { ok: false, error: `pricingOverrides cannot exceed ${MAX_PRICING_OVERRIDES} entries` };
  }
  const pricingOverrides: Record<string, UsageModelPrice> = {};
  for (const [rawKey, rawPrice] of overrideEntries) {
    const key = rawKey.trim().toLowerCase();
    if (key.length < 1 || key.length > MAX_MODEL_KEY_LEN || /[\u0000-\u001f\u007f]/.test(key)) {
      return { ok: false, error: `Invalid pricingOverrides model key length (1..${MAX_MODEL_KEY_LEN})` };
    }
    const validated = validateModelPrice(rawPrice, `pricingOverrides["${key}"]`);
    if (!validated.ok) return validated;
    pricingOverrides[key] = validated.price;
  }

  // providerModes
  if (!isPlainRecord(raw.providerModes)) {
    return { ok: false, error: "providerModes must be an object" };
  }
  const providerModes: Partial<Record<UsageProviderId, UsageBillingMode>> = {};
  for (const [key, value] of Object.entries(raw.providerModes)) {
    if (!PROVIDER_SET.has(key)) {
      return { ok: false, error: `Invalid provider "${key}" in providerModes` };
    }
    if (value !== "api" && value !== "subscription") {
      return { ok: false, error: `providerModes["${key}"] must be "api" or "subscription"` };
    }
    providerModes[key as UsageProviderId] = value;
  }

  // budgets
  if (!isPlainRecord(raw.budgets)) {
    return { ok: false, error: "budgets must be an object" };
  }
  for (const key of Object.keys(raw.budgets)) {
    if (key !== "global" && key !== "byProvider") {
      return { ok: false, error: `Unknown budgets field "${key}"` };
    }
  }
  const globalLimit = validateBudgetLimit(raw.budgets.global, "budgets.global");
  if (!globalLimit.ok) return globalLimit;

  if (!isPlainRecord(raw.budgets.byProvider)) {
    return { ok: false, error: "budgets.byProvider must be an object" };
  }
  const byProvider: Partial<Record<UsageProviderId, UsageBudgetLimit>> = {};
  for (const [key, value] of Object.entries(raw.budgets.byProvider)) {
    if (!PROVIDER_SET.has(key)) {
      return { ok: false, error: `Invalid provider "${key}" in budgets.byProvider` };
    }
    const validated = validateBudgetLimit(value, `budgets.byProvider["${key}"]`);
    if (!validated.ok) return validated;
    byProvider[key as UsageProviderId] = validated.limit;
  }

  return {
    ok: true,
    settings: {
      pricingOverrides,
      providerModes,
      budgets: {
        global: globalLimit.limit,
        byProvider,
      },
    },
  };
}

function prefixMatchesModel(normalizedModel: string, normalizedKey: string): boolean {
  if (!normalizedModel.startsWith(normalizedKey)) return false;
  if (normalizedModel.length === normalizedKey.length) return true;
  if (/[-_.:/@]$/.test(normalizedKey)) return true;
  const nextChar = normalizedModel[normalizedKey.length] ?? "";
  return /[-_.:/@]/.test(nextChar);
}

function longestPrefixMatch(
  normalizedModel: string,
  entries: Iterable<[string, UsageModelPrice]>,
): { key: string; price: UsageModelPrice } | null {
  let bestKey: string | null = null;
  let bestPrice: UsageModelPrice | null = null;
  for (const [rawKey, price] of entries) {
    const key = rawKey.trim().toLowerCase();
    if (!key) continue;
    if (!prefixMatchesModel(normalizedModel, key)) continue;
    if (bestKey === null || key.length > bestKey.length) {
      bestKey = key;
      bestPrice = price;
    }
  }
  return bestKey && bestPrice ? { key: bestKey, price: bestPrice } : null;
}

export interface ResolvedModelPricing {
  matchedRule: string | null;
  source: "override" | "builtin" | "none";
  price: UsageModelPrice | null;
}

/**
 * ADR 0028 §2.5 matching priority:
 * 1. User `pricingOverrides` exact match
 * 2. User `pricingOverrides` longest prefix match
 * 3. Built-in default pricing exact match
 * 4. Built-in default pricing longest prefix match (date/variant suffixes)
 * 5. Unmatched -> `none` (unpriced)
 */
export function resolveModelPrice(
  model: string | null | undefined,
  overrides: Record<string, UsageModelPrice> = {},
): ResolvedModelPricing {
  if (typeof model !== "string") return { matchedRule: null, source: "none", price: null };
  const normalized = model.trim().toLowerCase();
  if (!normalized) return { matchedRule: null, source: "none", price: null };

  const normalizedOverrides = new Map<string, UsageModelPrice>();
  for (const [key, price] of Object.entries(overrides)) {
    const cleanKey = key.trim().toLowerCase();
    if (cleanKey) normalizedOverrides.set(cleanKey, price);
  }

  const exactOverride = normalizedOverrides.get(normalized);
  if (exactOverride) {
    return { matchedRule: normalized, source: "override", price: { ...exactOverride } };
  }

  const prefixOverride = longestPrefixMatch(normalized, normalizedOverrides.entries());
  if (prefixOverride) {
    return { matchedRule: prefixOverride.key, source: "override", price: { ...prefixOverride.price } };
  }

  const exactBuiltin = BUILTIN_PRICE_MAP.get(normalized);
  if (exactBuiltin) {
    return { matchedRule: normalized, source: "builtin", price: { ...exactBuiltin } };
  }

  const prefixBuiltin = longestPrefixMatch(normalized, BUILTIN_PRICE_MAP.entries());
  if (prefixBuiltin) {
    return { matchedRule: prefixBuiltin.key, source: "builtin", price: { ...prefixBuiltin.price } };
  }

  return { matchedRule: null, source: "none", price: null };
}

/**
 * ADR 0028 §2.5 cross-provider input token normalization:
 * - Claude Code (Anthropic): `input_tokens` is uncached only (disjoint from cached/cacheWrite)
 * - Codex (OpenAI) & others: `input_tokens` includes `cached_input_tokens`
 */
export function computeUncachedInputTokens(
  provider: UsageProviderId,
  inputTokens: number,
  cachedInputTokens: number,
): number {
  const safeInput = Math.max(0, Math.round(inputTokens));
  const safeCached = Math.max(0, Math.round(cachedInputTokens));
  if (provider === "claude-code") return safeInput;
  return Math.max(0, safeInput - safeCached);
}

export function computeCacheHitRate(
  provider: UsageProviderId,
  inputTokens: number,
  cachedInputTokens: number,
  cacheWriteTokens: number,
): number | null {
  const uncachedInput = computeUncachedInputTokens(provider, inputTokens, cachedInputTokens);
  const safeCached = Math.max(0, Math.round(cachedInputTokens));
  const safeCacheWrite = Math.max(0, Math.round(cacheWriteTokens));
  const basis = uncachedInput + safeCached + safeCacheWrite;
  if (basis <= 0) return null;
  return Math.min(1, Math.max(0, safeCached / basis));
}

export function roundUsd(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function computeSessionCost(input: {
  provider: UsageProviderId;
  model: string | null | undefined;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  nativeCostUsd: number | null;
  pricingOverrides: Record<string, UsageModelPrice>;
}): {
  nativeCostUsd: number | null;
  estimatedCostUsd: number | null;
  costSource: UsageCostSource;
  pricingApplied: {
    matchedRule: string | null;
    source: "override" | "builtin" | "native" | "none";
    price: UsageModelPrice | null;
  };
} {
  if (
    input.nativeCostUsd !== null &&
    typeof input.nativeCostUsd === "number" &&
    Number.isFinite(input.nativeCostUsd) &&
    input.nativeCostUsd >= 0
  ) {
    return {
      nativeCostUsd: roundUsd(input.nativeCostUsd),
      estimatedCostUsd: null,
      costSource: "native",
      pricingApplied: { matchedRule: null, source: "native", price: null },
    };
  }

  const resolved = resolveModelPrice(input.model, input.pricingOverrides);
  if (!resolved.price) {
    return {
      nativeCostUsd: null,
      estimatedCostUsd: null,
      costSource: "unpriced",
      pricingApplied: { matchedRule: null, source: "none", price: null },
    };
  }

  const uncachedInput = computeUncachedInputTokens(
    input.provider,
    input.inputTokens,
    input.cachedInputTokens,
  );
  const usd =
    (uncachedInput * resolved.price.inputPer1M +
      Math.max(0, input.cachedInputTokens) * resolved.price.cachedInputPer1M +
      Math.max(0, input.cacheWriteTokens) * resolved.price.cacheWritePer1M +
      Math.max(0, input.outputTokens) * resolved.price.outputPer1M) /
    1_000_000;

  return {
    nativeCostUsd: null,
    estimatedCostUsd: roundUsd(usd),
    costSource: "estimated",
    pricingApplied: {
      matchedRule: resolved.matchedRule,
      source: resolved.source,
      price: resolved.price,
    },
  };
}

export function resolveProviderBillingMode(
  provider: UsageProviderId,
  settings: UsageUserSettings,
  observedCodexPlanTypes: Iterable<string | null> = [],
): UsageBillingMode {
  const configured = settings.providerModes[provider];
  if (configured === "api" || configured === "subscription") return configured;
  if (provider === "codex") {
    for (const planType of observedCodexPlanTypes) {
      if (typeof planType === "string" && SUBSCRIPTION_PLAN_RE.test(planType.trim())) {
        return "subscription";
      }
    }
  }
  return "api";
}

export function sanitizeUsageText(value: string | null | undefined, maxChars = 160): string {
  if (typeof value !== "string" || !value) return "";
  const redacted = redactSwarmText(value).replace(/\s+/g, " ").trim();
  if (!redacted) return "";
  return clipSwarmText(redacted, maxChars).text;
}

/**
 * ADR 0028 §2.4: Project a workspace path strictly to a redacted basename /
 * logical project label. Never returns an absolute local or remote path.
 */
export function workspaceLabelFromPath(rawPath: string | null | undefined): string | null {
  if (typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  const normalized = trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized || /^[A-Za-z]:$/.test(normalized)) return null;
  const base = path.posix.basename(normalized);
  if (!base || base === "." || base === ".." || /^[A-Za-z]:$/.test(base)) return null;
  const sanitized = sanitizeUsageText(base, 80);
  if (!sanitized || sanitized === "[path-redacted]") return null;
  return sanitized;
}
