import dns from "node:dns";
import net from "node:net";
import { db, parseJsonSafe } from "../db/core.js";
import type { UsageModelPrice, UsageRemotePricingMeta } from "./types.js";

export const DEFAULT_REMOTE_PRICING_URL =
  "https://raw.githubusercontent.com/Wei-Shaw/model-price-repo/main/model_prices_and_context_window.json";
export const REMOTE_PRICING_TIMEOUT_MS = 15_000;
export const REMOTE_PRICING_MAX_BYTES = 10 * 1024 * 1024;
const MAX_URL_LENGTH = 512;
const MAX_REDIRECTS = 3;
const MAX_PRICE_PER_1M = 10_000;
const MAX_CACHED_MODELS = 25_000;

const PROVIDER_PREFIX_RE =
  /^(?:openai|anthropic|google|gemini|deepseek|xai|openrouter|azure|bedrock|vertex_ai|mistral|groq|together_ai|fireworks_ai)\//i;

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata",
]);

let cacheTableReady = false;
const memoryCache = new Map<
  string,
  { fetchedAt: number; sourceUrl: string; modelCount: number; prices: Map<string, UsageModelPrice> }
>();

function ensureRemotePricingCacheTable(): void {
  if (cacheTableReady) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS usage_remote_pricing_cache (
      user_id TEXT PRIMARY KEY,
      source_url TEXT NOT NULL,
      fetched_at INTEGER NOT NULL,
      model_count INTEGER NOT NULL,
      prices_json TEXT NOT NULL,
      last_error TEXT
    );
  `);
  cacheTableReady = true;
}

export function resetRemotePricingMemoryCache(): void {
  cacheTableReady = false;
  memoryCache.clear();
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function isBlockedIpv6(raw: string): boolean {
  const ip = raw.toLowerCase().replace(/^\[|\]$/g, "");
  if (!ip || ip === "::" || ip === "::1") return true;
  if (ip.startsWith("::ffff:")) {
    const mapped = ip.slice("::ffff:".length);
    if (net.isIP(mapped) === 4) return isBlockedIpv4(mapped);
    const hexMatch = mapped.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
    if (!hexMatch) return true;
    const hi = Number.parseInt(hexMatch[1]!, 16);
    const lo = Number.parseInt(hexMatch[2]!, 16);
    return isBlockedIpv4(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
  }
  const head = ip.split(":")[0] ?? "";
  return head.startsWith("fc") || head.startsWith("fd") || /^fe[89ab]/.test(head) || head.startsWith("ff");
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const cleaned = ip.trim().replace(/^\[|\]$/g, "");
  const kind = net.isIP(cleaned);
  return kind === 4 ? isBlockedIpv4(cleaned) : kind === 6 ? isBlockedIpv6(cleaned) : false;
}

export function validateRemotePricingUrl(
  raw: string,
): { ok: true; url: string } | { ok: false; error: string } {
  if (typeof raw !== "string") return { ok: false, error: "Remote pricing URL must be a string" };
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return { ok: false, error: `Remote pricing URL must be 1..${MAX_URL_LENGTH} printable characters` };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Remote pricing URL is not a valid URL" };
  }
  if (parsed.protocol !== "https:") return { ok: false, error: "Remote pricing URL must use https://" };
  if (parsed.username || parsed.password) {
    return { ok: false, error: "Remote pricing URL must not include embedded credentials" };
  }
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (!host) return { ok: false, error: "Remote pricing URL must include a valid host" };
  if (
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return { ok: false, error: "Remote pricing URL cannot target localhost or internal domains" };
  }
  const bareHost = host.replace(/^\[|\]$/g, "");
  if (net.isIP(bareHost) !== 0 && isPrivateOrReservedIp(bareHost)) {
    return { ok: false, error: "Remote pricing URL cannot target loopback or private IP addresses" };
  }
  return { ok: true, url: parsed.toString() };
}

function finiteNonNeg(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value.trim());
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return null;
}

function roundPer1M(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function boundedPrice(
  inputPer1M: number,
  cachedInputPer1M: number,
  cacheWritePer1M: number,
  outputPer1M: number,
): UsageModelPrice | null {
  if (
    inputPer1M > MAX_PRICE_PER_1M ||
    cachedInputPer1M > MAX_PRICE_PER_1M ||
    cacheWritePer1M > MAX_PRICE_PER_1M ||
    outputPer1M > MAX_PRICE_PER_1M
  ) {
    return null;
  }
  if (inputPer1M === 0 && cachedInputPer1M === 0 && cacheWritePer1M === 0 && outputPer1M === 0) {
    return null;
  }
  return {
    inputPer1M: roundPer1M(inputPer1M),
    cachedInputPer1M: roundPer1M(cachedInputPer1M),
    cacheWritePer1M: roundPer1M(cacheWritePer1M),
    outputPer1M: roundPer1M(outputPer1M),
  };
}

function extractEntryPrice(rawEntry: unknown): UsageModelPrice | null {
  if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) return null;
  const obj = rawEntry as Record<string, unknown>;

  const inTok = finiteNonNeg(obj.input_cost_per_token);
  const outTok = finiteNonNeg(obj.output_cost_per_token);
  if (inTok !== null || outTok !== null) {
    const readTok = finiteNonNeg(obj.cache_read_input_token_cost ?? obj.cached_input_cost_per_token) ?? 0;
    const writeTok = finiteNonNeg(obj.cache_creation_input_token_cost ?? obj.cache_write_input_token_cost) ?? 0;
    return boundedPrice((inTok ?? 0) * 1_000_000, readTok * 1_000_000, writeTok * 1_000_000, (outTok ?? 0) * 1_000_000);
  }

  const in1M = finiteNonNeg(obj.inputPer1M);
  const out1M = finiteNonNeg(obj.outputPer1M);
  if (in1M !== null && out1M !== null) {
    return boundedPrice(in1M, finiteNonNeg(obj.cachedInputPer1M) ?? 0, finiteNonNeg(obj.cacheWritePer1M) ?? 0, out1M);
  }
  return null;
}

export function parseRemotePricingPayload(
  rawPayload: unknown,
): { ok: true; prices: Map<string, UsageModelPrice> } | { ok: false; error: string } {
  if (!rawPayload || typeof rawPayload !== "object" || Array.isArray(rawPayload)) {
    return { ok: false, error: "Remote pricing JSON must be a top-level object" };
  }
  const exactMap = new Map<string, UsageModelPrice>();
  const strippedCandidates = new Map<string, UsageModelPrice>();

  for (const [rawKey, rawEntry] of Object.entries(rawPayload as Record<string, unknown>)) {
    if (exactMap.size >= MAX_CACHED_MODELS) break;
    const key = rawKey.trim().toLowerCase();
    if (!key || key === "sample_spec" || key.length > 160) continue;
    const price = extractEntryPrice(rawEntry);
    if (!price) continue;
    exactMap.set(key, price);
    if (PROVIDER_PREFIX_RE.test(key)) {
      const bare = key.replace(PROVIDER_PREFIX_RE, "");
      if (bare && !strippedCandidates.has(bare)) strippedCandidates.set(bare, price);
    }
  }

  for (const [bare, price] of strippedCandidates.entries()) {
    if (!exactMap.has(bare) && exactMap.size < MAX_CACHED_MODELS) exactMap.set(bare, price);
  }
  if (exactMap.size === 0) {
    return { ok: false, error: "Remote pricing JSON contained no valid model pricing entries" };
  }
  return { ok: true, prices: exactMap };
}

export interface RemotePricingFetchDeps {
  fetcher?: typeof fetch;
  lookup?: (hostname: string) => Promise<Array<{ address: string }>>;
  timeoutMs?: number;
  maxBytes?: number;
  now?: () => number;
}

async function assertPublicDns(
  hostname: string,
  lookup: (hostname: string) => Promise<Array<{ address: string }>>,
): Promise<void> {
  const bare = hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(bare) !== 0) {
    if (isPrivateOrReservedIp(bare)) throw new Error("Target IP address is private or loopback");
    return;
  }
  const records = await lookup(bare);
  if (!records || records.length === 0) throw new Error("Could not resolve remote pricing host");
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new Error("Remote pricing host resolved to a private or loopback IP address");
    }
  }
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
  const limitMb = Math.round(maxBytes / (1024 * 1024));
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`Remote pricing payload exceeds ${limitMb} MiB limit`);
  }
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`Remote pricing payload exceeds ${limitMb} MiB limit`);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString("utf8");
  }
  const buf = Buffer.from(await response.arrayBuffer());
  if (buf.byteLength > maxBytes) throw new Error(`Remote pricing payload exceeds ${limitMb} MiB limit`);
  return buf.toString("utf8");
}

export async function fetchRemotePricingCatalog(
  rawUrl: string,
  deps: RemotePricingFetchDeps = {},
): Promise<{ ok: true; sourceUrl: string; prices: Map<string, UsageModelPrice> } | { ok: false; error: string }> {
  const validated = validateRemotePricingUrl(rawUrl);
  if (!validated.ok) return validated;

  const fetcher = deps.fetcher ?? globalThis.fetch.bind(globalThis);
  const useDnsCheck = !deps.fetcher || Boolean(deps.lookup);
  const lookupFn = deps.lookup ?? ((hostname: string) => dns.promises.lookup(hostname, { all: true }));
  const timeoutMs = Math.min(Math.max(deps.timeoutMs ?? REMOTE_PRICING_TIMEOUT_MS, 500), REMOTE_PRICING_TIMEOUT_MS);
  const maxBytes = Math.min(Math.max(deps.maxBytes ?? REMOTE_PRICING_MAX_BYTES, 1024), REMOTE_PRICING_MAX_BYTES);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let currentUrl = validated.url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (useDnsCheck) await assertPublicDns(new URL(currentUrl).hostname, lookupFn);
      const response = await fetcher(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: { Accept: "application/json" },
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location || hop === MAX_REDIRECTS) {
          return { ok: false, error: "Remote pricing URL exceeded redirect limit" };
        }
        const nextCheck = validateRemotePricingUrl(new URL(location, currentUrl).toString());
        if (!nextCheck.ok) return nextCheck;
        currentUrl = nextCheck.url;
        continue;
      }
      if (!response.ok) return { ok: false, error: `Remote pricing request failed with HTTP ${response.status}` };

      const text = await readBoundedResponseText(response, maxBytes);
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(text);
      } catch {
        return { ok: false, error: "Remote pricing response was not valid JSON" };
      }
      const catalog = parseRemotePricingPayload(parsedJson);
      return catalog.ok ? { ok: true, sourceUrl: currentUrl, prices: catalog.prices } : catalog;
    }
    return { ok: false, error: "Remote pricing URL exceeded redirect limit" };
  } catch (cause) {
    if (controller.signal.aborted) {
      return { ok: false, error: `Remote pricing fetch timed out after ${timeoutMs}ms` };
    }
    return {
      ok: false,
      error: cause instanceof Error && cause.message ? cause.message : "Failed to fetch remote pricing",
    };
  } finally {
    clearTimeout(timer);
  }
}

export function getRemotePricingCache(
  userId: string,
  configuredUrl: string | null = null,
): { prices: Map<string, UsageModelPrice>; meta: UsageRemotePricingMeta } {
  ensureRemotePricingCacheTable();
  const effectiveUrl = configuredUrl?.trim() || DEFAULT_REMOTE_PRICING_URL;
  const row = db
    .prepare(
      `SELECT source_url, fetched_at, model_count, prices_json, last_error
       FROM usage_remote_pricing_cache WHERE user_id = ?`,
    )
    .get(userId) as
    | { source_url: string; fetched_at: number; model_count: number; prices_json: string; last_error: string | null }
    | undefined;

  if (!row) {
    return {
      prices: new Map(),
      meta: { sourceUrl: effectiveUrl, defaultUrl: DEFAULT_REMOTE_PRICING_URL, fetchedAt: null, modelCount: 0, lastError: null },
    };
  }

  const fetchedAt = Number(row.fetched_at) || 0;
  const cached = memoryCache.get(userId);
  if (cached && cached.fetchedAt === fetchedAt && cached.sourceUrl === row.source_url) {
    return {
      prices: cached.prices,
      meta: {
        sourceUrl: configuredUrl?.trim() || row.source_url || DEFAULT_REMOTE_PRICING_URL,
        defaultUrl: DEFAULT_REMOTE_PRICING_URL,
        fetchedAt: fetchedAt || null,
        modelCount: cached.modelCount,
        lastError: row.last_error ?? null,
      },
    };
  }

  const parsed = parseJsonSafe<Record<string, UsageModelPrice>>(row.prices_json);
  const prices = new Map<string, UsageModelPrice>();
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    for (const [k, v] of Object.entries(parsed)) {
      if (v && typeof v === "object") prices.set(k, v);
    }
  }
  memoryCache.set(userId, { fetchedAt, sourceUrl: row.source_url, modelCount: prices.size, prices });
  return {
    prices,
    meta: {
      sourceUrl: configuredUrl?.trim() || row.source_url || DEFAULT_REMOTE_PRICING_URL,
      defaultUrl: DEFAULT_REMOTE_PRICING_URL,
      fetchedAt: fetchedAt || null,
      modelCount: prices.size,
      lastError: row.last_error ?? null,
    },
  };
}

export function saveRemotePricingCache(
  userId: string,
  sourceUrl: string,
  prices: Map<string, UsageModelPrice>,
  fetchedAt = Date.now(),
): UsageRemotePricingMeta {
  ensureRemotePricingCacheTable();
  const modelCount = prices.size;
  db.prepare(
    `INSERT INTO usage_remote_pricing_cache (user_id, source_url, fetched_at, model_count, prices_json, last_error)
     VALUES (?, ?, ?, ?, ?, NULL)
     ON CONFLICT(user_id) DO UPDATE SET
       source_url = excluded.source_url, fetched_at = excluded.fetched_at,
       model_count = excluded.model_count, prices_json = excluded.prices_json, last_error = NULL`,
  ).run(userId, sourceUrl, fetchedAt, modelCount, JSON.stringify(Object.fromEntries(prices.entries())));

  memoryCache.set(userId, { fetchedAt, sourceUrl, modelCount, prices });
  return { sourceUrl, defaultUrl: DEFAULT_REMOTE_PRICING_URL, fetchedAt, modelCount, lastError: null };
}

export function recordRemotePricingError(userId: string, error: string): void {
  ensureRemotePricingCacheTable();
  db.prepare(`UPDATE usage_remote_pricing_cache SET last_error = ? WHERE user_id = ?`).run(
    error.slice(0, 240),
    userId,
  );
}
