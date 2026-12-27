import path from "node:path";
import { clipSwarmText, redactSwarmText } from "../agySwarm/firewall.js";
import { validateRemotePricingUrl } from "./remotePricing.js";
import {
  BUILTIN_FAMILY_FALLBACKS,
  BUILTIN_PRICE_MAP,
  CODEX_DEFAULT_BASELINE_KEY,
  CODEX_LEGACY_BASELINE_PRICE,
  CODEX_LEGACY_DEFAULT_MODEL,
  DEFAULT_PRICING_CATALOG,
} from "./pricingBuiltin.js";
import {
  USAGE_PROVIDERS,
  type UsageBillingMode,
  type UsageBudgetLimit,
  type UsageCostSource,
  type UsageModelPrice,
  type UsagePricingCatalogEntry,
  type UsageProviderId,
  type UsageSpeedPanelConfig,
  type UsageUserSettings,
} from "./types.js";

export {
  CODEX_DEFAULT_BASELINE_KEY,
  CODEX_LEGACY_BASELINE_PRICE,
  CODEX_LEGACY_DEFAULT_MODEL,
  DEFAULT_PRICING_CATALOG,
};

export function isMissingUsageModel(model: string | null | undefined): boolean {
  if (typeof model !== "string") return true;
  const normalized = model.trim().toLowerCase();
  return (
    normalized === "" ||
    normalized === "unknown" ||
    normalized === "null" ||
    normalized === "none"
  );
}

const MAX_PRICING_OVERRIDES = 128;
const MAX_MODEL_ALIASES = 128;
const MAX_MODEL_KEY_LEN = 128;
const MAX_PRICE_PER_1M = 10_000;
const MAX_ALIAS_HOPS = 3;
const MAX_SPEED_HOSTS = 128;
const SPEED_POSITIONS = new Set(["pill", "usage", "both", "hidden"]);
const SPEED_REFRESH_SECONDS = new Set([3, 5, 10, 15, 30, 60]);
const SPEED_TPS_MODES = new Set(["end_to_end", "post_ttft"]);
const SUBSCRIPTION_PLAN_RE = /^(?:plus|pro|team|enterprise|business|edu|chatgpt|max)/i;
const PROVIDER_SET = new Set<string>(USAGE_PROVIDERS);

export function defaultUsageBudgetLimit(): UsageBudgetLimit {
  return { monthlyUsdLimit: null, monthlyTokenLimit: null, warnThresholdPercent: 80 };
}

export function defaultUsageSpeedPanel(): UsageSpeedPanelConfig {
  return {
    enabled: true,
    position: "both",
    hostIds: [],
    metrics: {
      concurrency: true,
      tps: true,
      peakTps: true,
      tokenRate: true,
      quotaBurn: false,
    },
    refreshSec: 3,
    tpsMode: "end_to_end",
  };
}

export function defaultUsageUserSettings(): UsageUserSettings {
  return {
    pricingOverrides: {},
    providerModes: {},
    budgets: { global: defaultUsageBudgetLimit(), byProvider: {} },
    remotePricingUrl: null,
    modelAliases: {},
    speedPanel: defaultUsageSpeedPanel(),
  };
}

export function cloneDefaultPricingCatalog(): UsagePricingCatalogEntry[] {
  return DEFAULT_PRICING_CATALOG.map((e) => ({ model: e.model, provider: e.provider, price: { ...e.price } }));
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
  const allowedTop = new Set([
    "pricingOverrides",
    "providerModes",
    "budgets",
    "remotePricingUrl",
    "modelAliases",
    "speedPanel",
  ]);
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

  // remotePricingUrl (optional, null/empty means built-in default Sub2API/LiteLLM URL)
  let remotePricingUrl: string | null = null;
  if (raw.remotePricingUrl !== undefined && raw.remotePricingUrl !== null && raw.remotePricingUrl !== "") {
    if (typeof raw.remotePricingUrl !== "string") {
      return { ok: false, error: "remotePricingUrl must be a string or null" };
    }
    const urlCheck = validateRemotePricingUrl(raw.remotePricingUrl);
    if (!urlCheck.ok) return urlCheck;
    remotePricingUrl = urlCheck.url;
  }

  // modelAliases (optional)
  const modelAliases: Record<string, string> = {};
  if (raw.modelAliases !== undefined) {
    if (!isPlainRecord(raw.modelAliases)) {
      return { ok: false, error: "modelAliases must be an object" };
    }
    const aliasEntries = Object.entries(raw.modelAliases);
    if (aliasEntries.length > MAX_MODEL_ALIASES) {
      return { ok: false, error: `modelAliases cannot exceed ${MAX_MODEL_ALIASES} entries` };
    }
    for (const [rawFrom, rawTo] of aliasEntries) {
      const from = rawFrom.trim().toLowerCase();
      if (from.length < 1 || from.length > MAX_MODEL_KEY_LEN || /[\u0000-\u001f\u007f]/.test(from)) {
        return { ok: false, error: `Invalid modelAliases key length (1..${MAX_MODEL_KEY_LEN})` };
      }
      if (typeof rawTo !== "string") {
        return { ok: false, error: `modelAliases["${from}"] must be a string` };
      }
      const to = rawTo.trim().toLowerCase();
      if (to.length < 1 || to.length > MAX_MODEL_KEY_LEN || /[\u0000-\u001f\u007f]/.test(to)) {
        return { ok: false, error: `Invalid modelAliases target for "${from}"` };
      }
      if (from === to) {
        return { ok: false, error: `modelAliases["${from}"] cannot map to itself` };
      }
      modelAliases[from] = to;
    }
  }

  const speedPanel = validateUsageSpeedPanel(raw.speedPanel);
  if (!speedPanel.ok) return speedPanel;

  return {
    ok: true,
    settings: {
      pricingOverrides,
      providerModes,
      budgets: {
        global: globalLimit.limit,
        byProvider,
      },
      remotePricingUrl,
      modelAliases,
      speedPanel: speedPanel.config,
    },
  };
}

function validateUsageSpeedPanel(
  raw: unknown,
): { ok: true; config: UsageSpeedPanelConfig } | { ok: false; error: string } {
  const fallback = defaultUsageSpeedPanel();
  if (raw === undefined || raw === null) return { ok: true, config: fallback };
  if (!isPlainRecord(raw)) {
    return { ok: false, error: "speedPanel must be an object" };
  }
  const allowed = new Set(["enabled", "position", "hostIds", "metrics", "refreshSec", "tpsMode"]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      return { ok: false, error: `Unknown speedPanel field "${key}"` };
    }
  }
  if (typeof raw.enabled !== "boolean") {
    return { ok: false, error: "speedPanel.enabled must be a boolean" };
  }
  if (typeof raw.position !== "string" || !SPEED_POSITIONS.has(raw.position)) {
    return { ok: false, error: "speedPanel.position must be pill, usage, both, or hidden" };
  }
  if (!Array.isArray(raw.hostIds) || raw.hostIds.length > MAX_SPEED_HOSTS) {
    return { ok: false, error: `speedPanel.hostIds must be an array of at most ${MAX_SPEED_HOSTS} Host IDs` };
  }
  const hostIds: string[] = [];
  for (const value of raw.hostIds) {
    if (typeof value !== "string" || !value.trim() || value.length > 128) {
      return { ok: false, error: "speedPanel.hostIds contains an invalid Host ID" };
    }
    const id = value.trim();
    if (!hostIds.includes(id)) hostIds.push(id);
  }
  if (!isPlainRecord(raw.metrics)) {
    return { ok: false, error: "speedPanel.metrics must be an object" };
  }
  const metricKeys = ["concurrency", "tps", "peakTps", "tokenRate", "quotaBurn"];
  for (const key of Object.keys(raw.metrics)) {
    if (!metricKeys.includes(key)) {
      return { ok: false, error: `Unknown speedPanel.metrics field "${key}"` };
    }
  }
  const metrics = { ...fallback.metrics };
  for (const key of metricKeys) {
    const value = raw.metrics[key];
    if (value === undefined) continue;
    if (typeof value !== "boolean") {
      return { ok: false, error: `speedPanel.metrics.${key} must be a boolean` };
    }
    metrics[key as keyof typeof metrics] = value;
  }
  if (
    typeof raw.refreshSec !== "number" ||
    !Number.isSafeInteger(raw.refreshSec) ||
    !SPEED_REFRESH_SECONDS.has(raw.refreshSec)
  ) {
    return { ok: false, error: "speedPanel.refreshSec must be 3, 5, 10, 15, 30, or 60" };
  }
  const rawTpsMode = raw.tpsMode === undefined || raw.tpsMode === null ? "end_to_end" : raw.tpsMode;
  if (typeof rawTpsMode !== "string" || !SPEED_TPS_MODES.has(rawTpsMode)) {
    return { ok: false, error: "speedPanel.tpsMode must be end_to_end or post_ttft" };
  }
  return {
    ok: true,
    config: {
      enabled: raw.enabled,
      position: raw.position as UsageSpeedPanelConfig["position"],
      hostIds,
      metrics,
      refreshSec: raw.refreshSec as UsageSpeedPanelConfig["refreshSec"],
      tpsMode: rawTpsMode as NonNullable<UsageSpeedPanelConfig["tpsMode"]>,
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
  source: "override" | "remote" | "builtin" | "none";
  price: UsageModelPrice | null;
}

export interface ResolveModelPriceOptions {
  modelAliases?: Record<string, string>;
  remotePrices?: Map<string, UsageModelPrice> | Record<string, UsageModelPrice> | null;
}

function normalizePriceEntries(
  source: Map<string, UsageModelPrice> | Record<string, UsageModelPrice> | null | undefined,
): Map<string, UsageModelPrice> {
  if (!source) return new Map();
  if (source instanceof Map) return source;
  const map = new Map<string, UsageModelPrice>();
  for (const [key, price] of Object.entries(source)) {
    const cleanKey = key.trim().toLowerCase();
    if (cleanKey) map.set(cleanKey, price);
  }
  return map;
}

const DEPLOY_SUFFIX_RE =
  /(?:[-_\s]+(?:self[-_\s]*deploy(?:ed)?|self[-_\s]*host(?:ed)?|local|proxy|relay|vllm|ollama|sglang|latest|preview|exp|beta))+$/i;
const DATE_SUFFIX_RE = /[-_@](?:20\d{6}|20\d{2}-\d{2}-\d{2})$/;
const MODEL_PROVIDER_PREFIX_RE =
  /^(?:openai|anthropic|google|gemini|deepseek|xai|openrouter|azure|bedrock|vertex_ai|mistral|groq)\//i;

export function normalizeModelCandidates(rawModel: string): string[] {
  const base = rawModel.trim().toLowerCase();
  if (!base) return [];
  const seen = new Set<string>([base]);
  const add = (v: string): void => {
    const cleaned = v.trim().replace(/^[-_]+|[-_]+$/g, "");
    if (cleaned) seen.add(cleaned);
  };
  const strippedPrefix = base.replace(MODEL_PROVIDER_PREFIX_RE, "");
  add(strippedPrefix);
  for (const seed of [...seen]) {
    const hyphenated = seed.replace(/[\s_]+/g, "-").replace(/-+/g, "-");
    add(hyphenated);
    const splitDigitWord = hyphenated.replace(/(\d)([a-z]{3,})/g, "$1-$2");
    add(splitDigitWord);
    const noDeploy = splitDigitWord.replace(DEPLOY_SUFFIX_RE, "");
    add(noDeploy);
    add(hyphenated.replace(DEPLOY_SUFFIX_RE, ""));
    add(noDeploy.replace(DATE_SUFFIX_RE, ""));
    add(hyphenated.replace(DATE_SUFFIX_RE, ""));
    add(noDeploy.replace(/(\d)\.(\d)/g, "$1-$2"));
    add(noDeploy.replace(/(\d)-(\d)/g, "$1.$2"));
  }
  return [...seen];
}

function matchPriceMap(
  normalizedModel: string,
  map: Map<string, UsageModelPrice>,
): { key: string; price: UsageModelPrice } | null {
  if (map.size === 0) return null;
  for (const candidate of normalizeModelCandidates(normalizedModel)) {
    const exact = map.get(candidate);
    if (exact) return { key: candidate, price: { ...exact } };
  }
  for (const candidate of normalizeModelCandidates(normalizedModel)) {
    const prefix = longestPrefixMatch(candidate, map.entries());
    if (prefix) return { key: prefix.key, price: { ...prefix.price } };
  }
  return null;
}

function matchAliasTarget(
  normalizedModel: string,
  aliases: Map<string, string>,
): { aliasKey: string; target: string } | null {
  if (aliases.size === 0) return null;
  const candidates = normalizeModelCandidates(normalizedModel);
  for (const candidate of candidates) {
    const exact = aliases.get(candidate);
    if (exact) return { aliasKey: candidate, target: exact };
  }
  let bestKey: string | null = null;
  let bestTarget: string | null = null;
  for (const candidate of candidates) {
    for (const [key, target] of aliases.entries()) {
      if (!prefixMatchesModel(candidate, key)) continue;
      if (bestKey === null || key.length > bestKey.length) {
        bestKey = key;
        bestTarget = target;
      }
    }
  }
  return bestKey && bestTarget ? { aliasKey: bestKey, target: bestTarget } : null;
}

/**
 * Matching priority:
 * 1. User `pricingOverrides` (exact -> longest prefix)
 * 2. User `modelAliases` mapping (exact -> longest prefix -> resolves against overrides/remote/builtin)
 * 3. Remote pricing cache (exact -> longest prefix)
 * 4. Built-in default pricing (exact -> longest prefix)
 * 5. Unmatched -> `none` (unpriced)
 */
export function resolveModelPrice(
  model: string | null | undefined,
  overrides: Record<string, UsageModelPrice> = {},
  options: ResolveModelPriceOptions = {},
): ResolvedModelPricing {
  if (typeof model !== "string") return { matchedRule: null, source: "none", price: null };
  const normalized = model.trim().toLowerCase();
  if (!normalized) return { matchedRule: null, source: "none", price: null };

  const normalizedOverrides = normalizePriceEntries(overrides);
  const remoteMap = normalizePriceEntries(options.remotePrices);

  const directOverride = matchPriceMap(normalized, normalizedOverrides);
  if (directOverride) {
    return { matchedRule: directOverride.key, source: "override", price: directOverride.price };
  }

  if (options.modelAliases && Object.keys(options.modelAliases).length > 0) {
    const aliasMap = new Map<string, string>();
    for (const [k, v] of Object.entries(options.modelAliases)) {
      const ck = k.trim().toLowerCase();
      const cv = v.trim().toLowerCase();
      if (ck && cv && ck !== cv) aliasMap.set(ck, cv);
    }

    let current = normalized;
    let firstAliasKey: string | null = null;
    const visited = new Set<string>([normalized]);
    for (let hop = 0; hop < MAX_ALIAS_HOPS; hop += 1) {
      const matchedAlias = matchAliasTarget(current, aliasMap);
      if (!matchedAlias || visited.has(matchedAlias.target)) break;
      if (!firstAliasKey) firstAliasKey = matchedAlias.aliasKey;
      visited.add(matchedAlias.target);
      current = matchedAlias.target;
    }

    if (firstAliasKey && current !== normalized) {
      const aliasOverride = matchPriceMap(current, normalizedOverrides);
      if (aliasOverride) {
        return {
          matchedRule: `${firstAliasKey} -> ${aliasOverride.key}`,
          source: "override",
          price: aliasOverride.price,
        };
      }
      const aliasRemote = matchPriceMap(current, remoteMap);
      if (aliasRemote) {
        return {
          matchedRule: `${firstAliasKey} -> ${aliasRemote.key}`,
          source: "remote",
          price: aliasRemote.price,
        };
      }
      const aliasBuiltin =
        matchPriceMap(current, BUILTIN_PRICE_MAP) ??
        matchPriceMap(current, BUILTIN_FAMILY_FALLBACKS);
      if (aliasBuiltin) {
        return {
          matchedRule: `${firstAliasKey} -> ${aliasBuiltin.key}`,
          source: "builtin",
          price: aliasBuiltin.price,
        };
      }
    }
  }

  const remoteMatch = matchPriceMap(normalized, remoteMap);
  if (remoteMatch) {
    return { matchedRule: remoteMatch.key, source: "remote", price: remoteMatch.price };
  }

  const builtinMatch =
    matchPriceMap(normalized, BUILTIN_PRICE_MAP) ??
    matchPriceMap(normalized, BUILTIN_FAMILY_FALLBACKS);
  if (builtinMatch) {
    return { matchedRule: builtinMatch.key, source: "builtin", price: builtinMatch.price };
  }

  return { matchedRule: null, source: "none", price: null };
}

/**
 * ADR 0028 §2.5 cross-provider input token normalization:
 * - Claude Code (Anthropic) & AGY (Antigravity transcript): `input_tokens` is uncached only (disjoint from cached/cacheWrite)
 * - Codex (OpenAI) & others: `input_tokens` includes `cached_input_tokens`
 */
export function computeUncachedInputTokens(
  provider: UsageProviderId,
  inputTokens: number,
  cachedInputTokens: number,
): number {
  const safeInput = Math.max(0, Math.round(inputTokens));
  const safeCached = Math.max(0, Math.round(cachedInputTokens));
  if (provider === "claude-code" || provider === "agy") return safeInput;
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
  modelAliases?: Record<string, string>;
  remotePrices?: Map<string, UsageModelPrice> | Record<string, UsageModelPrice> | null;
}): {
  nativeCostUsd: number | null;
  estimatedCostUsd: number | null;
  costSource: UsageCostSource;
  pricingApplied: {
    matchedRule: string | null;
    source: "override" | "remote" | "builtin" | "native" | "none";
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

  let resolved = resolveModelPrice(input.model, input.pricingOverrides, {
    modelAliases: input.modelAliases,
    remotePrices: input.remotePrices,
  });
  if (!resolved.price && input.provider === "codex" && isMissingUsageModel(input.model)) {
    const legacyResolved = resolveModelPrice(CODEX_LEGACY_DEFAULT_MODEL, input.pricingOverrides, {
      modelAliases: input.modelAliases,
      remotePrices: input.remotePrices,
    });
    const defaultResolved =
      legacyResolved.source === "override" || legacyResolved.source === "remote"
        ? legacyResolved
        : resolveModelPrice(CODEX_DEFAULT_BASELINE_KEY, input.pricingOverrides, {
            modelAliases: input.modelAliases,
            remotePrices: input.remotePrices,
          });
    resolved = defaultResolved.price
      ? {
          matchedRule:
            defaultResolved.source === "builtin"
              ? `${CODEX_DEFAULT_BASELINE_KEY} (baseline)`
              : defaultResolved.matchedRule,
          source: defaultResolved.source,
          price: defaultResolved.price,
        }
      : {
          matchedRule: `${CODEX_DEFAULT_BASELINE_KEY} (baseline)`,
          source: "builtin",
          price: { ...CODEX_LEGACY_BASELINE_PRICE },
        };
  }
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
