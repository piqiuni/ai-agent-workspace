import { ProviderAccountError } from "./types.js";

export const AGY_LOAD_CODE_ASSIST_ENDPOINT =
  "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist";
const DEFAULT_TIER_PROBE_TIMEOUT_MS = 5_000;
const MIN_TIER_PROBE_TIMEOUT_MS = 500;
const MAX_TIER_PROBE_TIMEOUT_MS = 10_000;
const MAX_TIER_PROBE_BYTES = 256 * 1024;
const MAX_TIER_LABEL_LENGTH = 64;

const CANONICAL_TIER_MAP = new Map<string, string>([
  ["g1-ultra-tier", "Ultra 20x"],
  ["g1_ultra_tier", "Ultra 20x"],
  ["ultra-20x", "Ultra 20x"],
  ["ultra_20x", "Ultra 20x"],
  ["ultra 20x", "Ultra 20x"],
  ["ultra", "Ultra 20x"],
  ["google-ai-ultra", "Ultra 20x"],
  ["google ai ultra", "Ultra 20x"],
  ["google ai ultra 20x", "Ultra 20x"],
  ["g1-pro-tier", "PRO"],
  ["g1_pro_tier", "PRO"],
  ["pro", "PRO"],
  ["google-ai-pro", "PRO"],
  ["google ai pro", "PRO"],
  ["g1-plus-tier", "Plus"],
  ["g1_plus_tier", "Plus"],
  ["plus", "Plus"],
  ["google-ai-plus", "Plus"],
  ["google ai plus", "Plus"],
  ["free-tier", "Free"],
  ["free_tier", "Free"],
  ["free", "Free"],
]);

export interface AgyTierProbeResult {
  subscriptionTier: string;
  rawTier: string;
}

export interface ResolvedAgySubscriptionTier {
  subscriptionTier: string | null;
  subscriptionTierManual: boolean;
  subscriptionTierAuto: string | null;
}

export interface ProbeAgyTierOptions {
  token: unknown;
  endpoint?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

function stripControlChars(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) out += input[i];
  }
  return out;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const cleaned = stripControlChars(value).trim();
  return cleaned.length > 0 ? cleaned : null;
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function normalizeAgySubscriptionTier(rawTier: unknown): string | null {
  const cleaned = nonEmptyString(rawTier);
  if (!cleaned) return null;
  const collapsed = cleaned.replace(/\s+/g, " ");
  const canonical = CANONICAL_TIER_MAP.get(collapsed.toLowerCase());
  if (canonical) return canonical;
  return collapsed.slice(0, MAX_TIER_LABEL_LENGTH);
}

export function sanitizeManualTierInput(raw: unknown): string | null {
  if (raw === null) return null;
  if (typeof raw !== "string") {
    throw new ProviderAccountError(
      400,
      "invalid_subscription_tier",
      "Subscription tier must be a string or null",
    );
  }
  const cleaned = stripControlChars(raw).trim().replace(/\s+/g, " ");
  if (!cleaned) return null;
  if (cleaned.length > MAX_TIER_LABEL_LENGTH) {
    throw new ProviderAccountError(
      400,
      "invalid_subscription_tier",
      `Subscription tier must be at most ${MAX_TIER_LABEL_LENGTH} characters`,
    );
  }
  return normalizeAgySubscriptionTier(cleaned);
}

export function resolveAgySubscriptionTier(
  quotaObj: Record<string, unknown> | null,
): ResolvedAgySubscriptionTier {
  const autoTier =
    normalizeAgySubscriptionTier(quotaObj?.detected_subscription_tier) ??
    normalizeAgySubscriptionTier(quotaObj?.subscription_tier) ??
    normalizeAgySubscriptionTier(quotaObj?.raw_tier);
  const override = normalizeAgySubscriptionTier(quotaObj?.subscription_tier_override);
  if (override) {
    return {
      subscriptionTier: override,
      subscriptionTierManual: true,
      subscriptionTierAuto: autoTier,
    };
  }
  return {
    subscriptionTier: autoTier,
    subscriptionTierManual: false,
    subscriptionTierAuto: autoTier,
  };
}

export function applyTierOverrideToRawQuota(
  existingQuota: unknown,
  override: string | null,
): Record<string, unknown> {
  const base = recordOf(existingQuota) ? { ...(existingQuota as Record<string, unknown>) } : {};
  if (override !== null) {
    const detected =
      normalizeAgySubscriptionTier(base.detected_subscription_tier) ??
      normalizeAgySubscriptionTier(base.subscription_tier) ??
      normalizeAgySubscriptionTier(base.raw_tier);
    const next: Record<string, unknown> = {
      ...base,
      subscription_tier_override: override,
    };
    if (detected) next.detected_subscription_tier = detected;
    return next;
  }

  const next: Record<string, unknown> = { ...base };
  delete next.subscription_tier_override;
  const restored =
    normalizeAgySubscriptionTier(base.detected_subscription_tier) ??
    normalizeAgySubscriptionTier(base.raw_tier) ??
    normalizeAgySubscriptionTier(base.subscription_tier);
  if (restored) next.subscription_tier = restored;
  else delete next.subscription_tier;
  return next;
}

export function applyTierProbeToRawQuota(
  existingQuota: unknown,
  probed: AgyTierProbeResult | null,
): { quota: Record<string, unknown>; changed: boolean } {
  const base = recordOf(existingQuota) ? { ...(existingQuota as Record<string, unknown>) } : {};
  if (!probed) return { quota: base, changed: false };
  const hasManualOverride = Boolean(nonEmptyString(base.subscription_tier_override));
  const next: Record<string, unknown> = {
    ...base,
    detected_subscription_tier: probed.subscriptionTier,
    raw_tier: probed.rawTier,
  };
  if (!hasManualOverride) {
    next.subscription_tier = probed.subscriptionTier;
  }
  const changed =
    next.detected_subscription_tier !== base.detected_subscription_tier ||
    next.raw_tier !== base.raw_tier ||
    next.subscription_tier !== base.subscription_tier;
  return { quota: next, changed };
}

function extractAccessToken(token: unknown): string | null {
  const root = recordOf(token);
  if (!root) return null;
  const direct = nonEmptyString(root.access_token);
  if (direct) return direct;
  const nested = recordOf(root.token);
  return nested ? nonEmptyString(nested.access_token) : null;
}

function mapPlatformIdentifier(): string {
  const plat = process.platform;
  const arch = process.arch;
  if (plat === "darwin") return arch === "arm64" ? "DARWIN_ARM64" : "DARWIN_AMD64";
  if (plat === "win32") return arch === "arm64" ? "WINDOWS_ARM64" : "WINDOWS_AMD64";
  if (plat === "linux") return arch === "arm64" ? "LINUX_ARM64" : "LINUX_AMD64";
  return "PLATFORM_UNSPECIFIED";
}

function extractTierObject(raw: unknown): AgyTierProbeResult | null {
  const obj = recordOf(raw);
  if (!obj) return null;
  const id = nonEmptyString(obj.id);
  const name = nonEmptyString(obj.name);
  const normalizedFromId = normalizeAgySubscriptionTier(id);
  const normalizedFromName = normalizeAgySubscriptionTier(name);
  const subscriptionTier =
    (id && CANONICAL_TIER_MAP.has(id.replace(/\s+/g, " ").toLowerCase())
      ? normalizedFromId
      : null) ??
    (name && CANONICAL_TIER_MAP.has(name.replace(/\s+/g, " ").toLowerCase())
      ? normalizedFromName
      : null) ??
    normalizedFromId ??
    normalizedFromName;
  if (!subscriptionTier) return null;
  return {
    subscriptionTier,
    rawTier: (id ?? name ?? subscriptionTier).slice(0, MAX_TIER_LABEL_LENGTH),
  };
}

export function parseAgyTierFromLoadCodeAssist(payload: unknown): AgyTierProbeResult | null {
  const root = recordOf(payload);
  if (!root) return null;
  // Prefer paidTier over currentTier because Google backends can briefly report a free currentTier
  // even when paidTier is g1-ultra-tier or g1-pro-tier.
  const fromPaid = extractTierObject(root.paidTier ?? root.paid_tier);
  if (fromPaid) return fromPaid;
  const fromCurrent = extractTierObject(root.currentTier ?? root.current_tier);
  if (fromCurrent) return fromCurrent;
  const flatTier = nonEmptyString(root.subscriptionTier ?? root.subscription_tier ?? root.tier);
  const normalized = normalizeAgySubscriptionTier(flatTier);
  if (!normalized || !flatTier) return null;
  return { subscriptionTier: normalized, rawTier: flatTier.slice(0, MAX_TIER_LABEL_LENGTH) };
}

export async function probeAgyAccountTier(
  options: ProbeAgyTierOptions,
): Promise<AgyTierProbeResult | null> {
  if (options.signal?.aborted) {
    const error = new Error("AGY tier probe cancelled");
    error.name = "AbortError";
    throw error;
  }
  const accessToken = extractAccessToken(options.token);
  if (!accessToken) return null;

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") return null;

  const rawTimeout = options.timeoutMs ?? DEFAULT_TIER_PROBE_TIMEOUT_MS;
  const timeoutMs = Math.min(
    MAX_TIER_PROBE_TIMEOUT_MS,
    Math.max(MIN_TIER_PROBE_TIMEOUT_MS, Number.isFinite(rawTimeout) ? rawTimeout : DEFAULT_TIER_PROBE_TIMEOUT_MS),
  );
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (options.signal) {
    options.signal.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(options.endpoint ?? AGY_LOAD_CODE_ASSIST_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        metadata: {
          ideType: "ANTIGRAVITY",
          platform: mapPlatformIdentifier(),
          pluginType: "GEMINI",
        },
      }),
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const contentLength = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_TIER_PROBE_BYTES) return null;
    const text = await response.text();
    if (text.length > MAX_TIER_PROBE_BYTES) return null;
    return parseAgyTierFromLoadCodeAssist(JSON.parse(text));
  } catch (error) {
    if (options.signal?.aborted) {
      const abortErr = new Error("AGY tier probe cancelled");
      abortErr.name = "AbortError";
      throw abortErr;
    }
    return null;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onParentAbort);
  }
}
