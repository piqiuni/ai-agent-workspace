import type { ModelNetworkClass } from "../modelGateway/types.js";
import {
  bindRelayStationApiKey,
  createRelayStation,
  maskRelayApiKey,
  resolveRelayStationCredential,
  resolveRelayStationManagementCredential,
  type AgyRelayStatus,
  type RelayStationsOptions,
  type RelayStationSummary,
  type RelayTargetId,
} from "./relayStations.js";
import {
  assertRelayHostAllowed,
  assertRelayPathUrlSafe,
  readBoundedText,
  type RelayLookupFn,
} from "./relayUrlGuard.js";
import { ProviderAccountError } from "./types.js";

export const NEWAPI_TIMEOUT_MS = 6_000;
export const NEWAPI_OVERVIEW_MAX_BYTES = 256 * 1024;
export const NEWAPI_PRICING_MAX_BYTES = 512 * 1024;
export const NEWAPI_TOKENS_MAX_BYTES = 512 * 1024;
export const DEFAULT_QUOTA_PER_UNIT = 500_000;
export const MAX_NEWAPI_TOKEN_PAGE_SIZE = 100;

export type NewApiErrorCode =
  | "waf_blocked"
  | "auth_failed"
  | "unsupported"
  | "timeout"
  | "tls_error"
  | "invalid_json"
  | "upstream_error"
  | "response_too_large"
  | "network_error";

export type NewApiCredentialTier = "management" | "token_fallback";
export type NewApiUnitAssumption = "server_reported" | "default_500000";

export interface NewApiOverviewResponse {
  ok: boolean;
  credentialTier: NewApiCredentialTier;
  remainingQuotaUnits: number | null;
  usedQuotaUnits: number | null;
  unlimitedQuota: boolean;
  quotaPerUnit: number | null;
  unitAssumption: NewApiUnitAssumption | null;
  remainingUsd: number | null;
  usedUsd: number | null;
  group: string | null;
  username: string | null;
  requestCount: number | null;
  errorCode: NewApiErrorCode | null;
  error: string | null;
  fetchedAt: number;
}

export interface NewApiPricingModel {
  modelName: string;
  quotaType: number | null;
  modelRatio: number | null;
  completionRatio: number | null;
  modelPrice: number | null;
  enableGroups: string[];
  supportedEndpointTypes: string[];
}

export interface NewApiPricingResponse {
  ok: boolean;
  models: NewApiPricingModel[];
  groupRatios: Record<string, number>;
  usableGroups: Record<string, string>;
  errorCode: NewApiErrorCode | null;
  error: string | null;
  fetchedAt: number;
}

export interface NewApiTokenSummary {
  id: string;
  name: string;
  status: number | null;
  maskedKey: string;
  keyAvailable: boolean;
  remainQuotaUnits: number | null;
  usedQuotaUnits: number | null;
  unlimitedQuota: boolean;
  group: string | null;
  expiredTime: number | null;
  createdTime: number | null;
  modelLimitsEnabled: boolean;
}

export interface NewApiTokensResponse {
  ok: boolean;
  page: number;
  size: number;
  total: number | null;
  tokens: NewApiTokenSummary[];
  errorCode: NewApiErrorCode | null;
  error: string | null;
  fetchedAt: number;
}

const VALID_TOKEN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/g;
const WAF_MARKER_RE =
  /cloudflare|cf-ray|just a moment|attention required|ddos-guard|captcha|web application firewall|__cf_chl|challenge-platform/i;
const TLS_ERROR_RE = /cert_|certificate|self-signed|err_tls|unable_to_verify_leaf/i;
const TIMEOUT_ERROR_RE = /timeout|timed out|aborted/i;
const SK_LEAK_RE = /sk-[A-Za-z0-9_-]{12,}/g;

export function redactNewApiSecrets(
  text: string,
  secrets: readonly (string | null | undefined)[],
): string {
  let out = String(text ?? "");
  for (const secret of secrets) {
    if (!secret) continue;
    const trimmed = secret.trim();
    if (trimmed.length >= 4) {
      out = out.replaceAll(trimmed, "***");
      const encoded = encodeURIComponent(trimmed);
      if (encoded !== trimmed && encoded.length >= 6) {
        out = out.replaceAll(encoded, "***");
      }
    }
  }
  return out.replace(SK_LEAK_RE, "***").replace(CONTROL_CHAR_RE, " ").trim().slice(0, 180);
}

function cleanText(raw: unknown, secrets: readonly (string | null | undefined)[], max = 120): string | null {
  if (typeof raw !== "string") return null;
  const scrubbed = redactNewApiSecrets(raw, secrets).slice(0, max).trim();
  return scrubbed || null;
}

function finiteNumber(raw: unknown): number | null {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
}

function positiveNumber(raw: unknown): number | null {
  const n = finiteNumber(raw);
  return n !== null && n > 0 ? n : null;
}

function computeUsd(units: number | null, quotaPerUnit: number, unlimited = false): number | null {
  if (unlimited || units === null) return null;
  return Number((units / quotaPerUnit).toFixed(6));
}

function isMaskedUpstreamKey(rawKey: string): boolean {
  const trimmed = rawKey.trim();
  if (trimmed.length < 8) return true;
  return /[*…•]|\.\.\./.test(trimmed);
}

function normalizeNewApiTokenKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new ProviderAccountError(422, "token_key_unavailable", "Upstream did not return a usable plaintext token key");
  }
  return trimmed.startsWith("sk-") ? trimmed : `sk-${trimmed}`;
}

function looksLikeHtml(body: string, contentType: string): boolean {
  return /text\/html/i.test(contentType) || /^\s*(<!doctype\s+html|<html[\s>])/i.test(body);
}

function classifyHttpFailure(
  status: number,
  bodyText: string,
  headers: Headers,
  secrets: readonly (string | null | undefined)[],
): { errorCode: NewApiErrorCode; error: string } {
  const contentType = headers.get("content-type") ?? "";
  const cfMitigated = headers.get("cf-mitigated") ?? "";
  const hasWaf = Boolean(cfMitigated) || WAF_MARKER_RE.test(bodyText);
  if (hasWaf && (status === 403 || status === 429 || status === 503 || looksLikeHtml(bodyText, contentType))) {
    return { errorCode: "waf_blocked", error: `Blocked by upstream WAF/challenge (HTTP ${status})` };
  }
  if (status === 401 || status === 403) {
    return { errorCode: "auth_failed", error: `Upstream rejected credentials (HTTP ${status})` };
  }
  if (status === 404 || status === 405 || status === 501) {
    return { errorCode: "unsupported", error: `Endpoint not supported by upstream (HTTP ${status})` };
  }
  let detail = `HTTP ${status}`;
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    if (typeof parsed.message === "string" && parsed.message.trim()) {
      detail = `HTTP ${status}: ${redactNewApiSecrets(parsed.message, secrets)}`;
    }
  } catch {
    /* keep HTTP status */
  }
  return { errorCode: "upstream_error", error: detail };
}

function classifyThrownFailure(
  cause: unknown,
  secrets: readonly (string | null | undefined)[],
): { errorCode: NewApiErrorCode; error: string } {
  const rawMessage = cause instanceof Error ? cause.message : "request failed";
  const name = cause instanceof Error ? cause.name : "";
  const code =
    cause && typeof cause === "object" && "code" in cause
      ? String((cause as { code?: unknown }).code ?? "")
      : "";
  const combined = `${name} ${code} ${rawMessage}`;
  const scrubbed = redactNewApiSecrets(rawMessage, secrets) || "request failed";

  if (/response exceeded \d+ bytes/i.test(rawMessage)) {
    return { errorCode: "response_too_large", error: scrubbed };
  }
  if (name === "TimeoutError" || name === "AbortError" || TIMEOUT_ERROR_RE.test(combined)) {
    return { errorCode: "timeout", error: "Upstream request timed out" };
  }
  if (TLS_ERROR_RE.test(combined)) {
    return { errorCode: "tls_error", error: scrubbed };
  }
  if (cause instanceof SyntaxError) {
    return { errorCode: "invalid_json", error: "Upstream returned invalid JSON" };
  }
  return { errorCode: "network_error", error: scrubbed };
}

type FetchJsonResult =
  | { ok: true; payload: unknown }
  | { ok: false; errorCode: NewApiErrorCode; error: string };

async function fetchNewApiJson(input: {
  pathUrl: string;
  queryString?: string;
  trailingSlash?: boolean;
  networkClass: ModelNetworkClass;
  headers: Record<string, string>;
  maxBytes: number;
  secrets: readonly (string | null | undefined)[];
  fetchFn?: typeof fetch;
  lookupFn?: RelayLookupFn;
  timeoutMs?: number;
}): Promise<FetchJsonResult> {
  // Validate path URL strictly BEFORE appending bounded integer query parameters.
  const canonical = assertRelayPathUrlSafe(input.pathUrl, input.networkClass);
  const usingDefaultFetch = input.fetchFn === undefined;
  if (usingDefaultFetch || input.lookupFn !== undefined) {
    await assertRelayHostAllowed(canonical, input.lookupFn);
  }
  const targetUrl = `${canonical.baseUrl}${input.trailingSlash ? "/" : ""}${input.queryString ?? ""}`;
  const fetchFn = input.fetchFn ?? globalThis.fetch.bind(globalThis);
  try {
    const response = await fetchFn(targetUrl, {
      method: "GET",
      redirect: "error",
      headers: { Accept: "application/json", ...input.headers },
      signal: AbortSignal.timeout(input.timeoutMs ?? NEWAPI_TIMEOUT_MS),
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, errorCode: "upstream_error", error: `Redirect rejected (HTTP ${response.status})` };
    }
    const bodyText = await readBoundedText(response, input.maxBytes);
    if (!response.ok) {
      return { ok: false, ...classifyHttpFailure(response.status, bodyText, response.headers, input.secrets) };
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (looksLikeHtml(bodyText, contentType)) {
      const hasWaf = Boolean(response.headers.get("cf-mitigated")) || WAF_MARKER_RE.test(bodyText);
      return hasWaf
        ? { ok: false, errorCode: "waf_blocked", error: "Blocked by upstream WAF/HTML challenge" }
        : { ok: false, errorCode: "invalid_json", error: "Upstream returned HTML instead of JSON" };
    }
    let payload: unknown;
    try {
      payload = JSON.parse(bodyText) as unknown;
    } catch {
      return { ok: false, errorCode: "invalid_json", error: "Upstream returned invalid JSON" };
    }
    if (payload && typeof payload === "object" && !Array.isArray(payload)) {
      const rec = payload as Record<string, unknown>;
      if (rec.success === false || rec.code === false) {
        const msg = redactNewApiSecrets(typeof rec.message === "string" ? rec.message : "upstream error", input.secrets);
        const errorCode: NewApiErrorCode = /unauthori|token|forbidden|login|permission|invalid.*key/i.test(msg)
          ? "auth_failed"
          : "upstream_error";
        return { ok: false, errorCode, error: msg };
      }
    }
    return { ok: true, payload };
  } catch (cause) {
    if (cause instanceof ProviderAccountError) throw cause;
    return { ok: false, ...classifyThrownFailure(cause, input.secrets) };
  }
}

function emptyOverview(
  tier: NewApiCredentialTier,
  errorCode: NewApiErrorCode,
  error: string,
  fetchedAt: number,
): NewApiOverviewResponse {
  return {
    ok: false,
    credentialTier: tier,
    remainingQuotaUnits: null,
    usedQuotaUnits: null,
    unlimitedQuota: false,
    quotaPerUnit: null,
    unitAssumption: null,
    remainingUsd: null,
    usedUsd: null,
    group: null,
    username: null,
    requestCount: null,
    errorCode,
    error,
    fetchedAt,
  };
}

export async function fetchNewApiOverview(
  stationId: string,
  opts: RelayStationsOptions = {},
): Promise<NewApiOverviewResponse> {
  const now = opts.now ?? Date.now();
  const { station, apiKey, networkClass } = resolveRelayStationCredential(stationId, opts);
  const secrets: Array<string | null> = [apiKey];

  if (station.managementConfigured) {
    const mgmt = resolveRelayStationManagementCredential(stationId, opts);
    secrets.push(mgmt.managementToken);
    const res = await fetchNewApiJson({
      pathUrl: `${station.baseUrl}/api/user/self`,
      networkClass,
      headers: {
        Authorization: `Bearer ${mgmt.managementToken}`,
        "New-Api-User": mgmt.managementUserId,
      },
      maxBytes: NEWAPI_OVERVIEW_MAX_BYTES,
      secrets,
      fetchFn: opts.fetchFn,
      lookupFn: opts.lookupFn,
    });
    if (!res.ok) return emptyOverview("management", res.errorCode, res.error, now);
    const root = res.payload && typeof res.payload === "object" && !Array.isArray(res.payload)
      ? (res.payload as Record<string, unknown>)
      : {};
    const data = root.data && typeof root.data === "object" && !Array.isArray(root.data)
      ? (root.data as Record<string, unknown>)
      : root;
    const reportedUnit = positiveNumber(data.quota_per_unit) ?? positiveNumber(root.quota_per_unit);
    const quotaPerUnit = reportedUnit ?? DEFAULT_QUOTA_PER_UNIT;
    const unitAssumption: NewApiUnitAssumption = reportedUnit ? "server_reported" : "default_500000";
    const unlimitedQuota = data.unlimited_quota === true;
    const remainingQuotaUnits = finiteNumber(data.quota);
    const usedQuotaUnits = finiteNumber(data.used_quota);
    return {
      ok: true,
      credentialTier: "management",
      remainingQuotaUnits,
      usedQuotaUnits,
      unlimitedQuota,
      quotaPerUnit,
      unitAssumption,
      remainingUsd: computeUsd(remainingQuotaUnits, quotaPerUnit, unlimitedQuota),
      usedUsd: computeUsd(usedQuotaUnits, quotaPerUnit, false),
      group: cleanText(data.group, secrets, 64),
      username: cleanText(data.username ?? data.display_name, secrets, 64),
      requestCount: finiteNumber(data.request_count),
      errorCode: null,
      error: null,
      fetchedAt: now,
    };
  }

  const res = await fetchNewApiJson({
    pathUrl: `${station.baseUrl}/api/usage/token/`,
    trailingSlash: true,
    networkClass,
    headers: { Authorization: `Bearer ${apiKey}` },
    maxBytes: NEWAPI_OVERVIEW_MAX_BYTES,
    secrets,
    fetchFn: opts.fetchFn,
    lookupFn: opts.lookupFn,
  });
  if (!res.ok) return emptyOverview("token_fallback", res.errorCode, res.error, now);
  const root = res.payload && typeof res.payload === "object" && !Array.isArray(res.payload)
    ? (res.payload as Record<string, unknown>)
    : {};
  const data = root.data && typeof root.data === "object" && !Array.isArray(root.data)
    ? (root.data as Record<string, unknown>)
    : root;
  const reportedUnit = positiveNumber(data.quota_per_unit) ?? positiveNumber(root.quota_per_unit);
  const quotaPerUnit = reportedUnit ?? DEFAULT_QUOTA_PER_UNIT;
  const unitAssumption: NewApiUnitAssumption = reportedUnit ? "server_reported" : "default_500000";
  const unlimitedQuota = data.unlimited_quota === true;
  const remainingQuotaUnits = finiteNumber(data.total_available ?? data.quota);
  const usedQuotaUnits = finiteNumber(data.total_used ?? data.used_quota);
  return {
    ok: true,
    credentialTier: "token_fallback",
    remainingQuotaUnits,
    usedQuotaUnits,
    unlimitedQuota,
    quotaPerUnit,
    unitAssumption,
    remainingUsd: computeUsd(remainingQuotaUnits, quotaPerUnit, unlimitedQuota),
    usedUsd: computeUsd(usedQuotaUnits, quotaPerUnit, false),
    group: cleanText(data.group, secrets, 64),
    username: cleanText(data.name, secrets, 64),
    requestCount: null,
    errorCode: null,
    error: null,
    fetchedAt: now,
  };
}

function sanitizeStringArray(raw: unknown, secrets: readonly (string | null | undefined)[]): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const clean = cleanText(item, secrets, 64);
    if (clean && !out.includes(clean)) out.push(clean);
    if (out.length >= 24) break;
  }
  return out;
}

function sanitizeNumberMap(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.replace(CONTROL_CHAR_RE, "").trim().slice(0, 64);
    if (key && typeof v === "number" && Number.isFinite(v)) out[key] = v;
  }
  return out;
}

function sanitizeStringMap(raw: unknown, secrets: readonly (string | null | undefined)[]): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.replace(CONTROL_CHAR_RE, "").trim().slice(0, 64);
    const val = cleanText(v, secrets, 120);
    if (key && val) out[key] = val;
  }
  return out;
}

export async function fetchNewApiPricing(
  stationId: string,
  opts: RelayStationsOptions = {},
): Promise<NewApiPricingResponse> {
  const now = opts.now ?? Date.now();
  const { station, apiKey, networkClass } = resolveRelayStationCredential(stationId, opts);
  const secrets: Array<string | null> = [apiKey];
  if (station.managementConfigured) {
    try { secrets.push(resolveRelayStationManagementCredential(stationId, opts).managementToken); } catch { /* skip */ }
  }
  const res = await fetchNewApiJson({
    pathUrl: `${station.baseUrl}/api/pricing`,
    networkClass,
    headers: { Authorization: `Bearer ${apiKey}` },
    maxBytes: NEWAPI_PRICING_MAX_BYTES,
    secrets,
    fetchFn: opts.fetchFn,
    lookupFn: opts.lookupFn,
  });
  if (!res.ok) {
    return { ok: false, models: [], groupRatios: {}, usableGroups: {}, errorCode: res.errorCode, error: res.error, fetchedAt: now };
  }
  const root = res.payload && typeof res.payload === "object" && !Array.isArray(res.payload)
    ? (res.payload as Record<string, unknown>)
    : {};
  const rawList = Array.isArray(res.payload)
    ? res.payload
    : Array.isArray(root.data)
      ? root.data
      : root.data && typeof root.data === "object" && Array.isArray((root.data as Record<string, unknown>).models)
        ? ((root.data as Record<string, unknown>).models as unknown[])
        : [];
  const models: NewApiPricingModel[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const modelName = cleanText(obj.model_name ?? obj.modelName ?? obj.id, secrets, 128);
    if (!modelName) continue;
    models.push({
      modelName,
      quotaType: finiteNumber(obj.quota_type ?? obj.quotaType),
      modelRatio: finiteNumber(obj.model_ratio ?? obj.modelRatio),
      completionRatio: finiteNumber(obj.completion_ratio ?? obj.completionRatio),
      modelPrice: finiteNumber(obj.model_price ?? obj.modelPrice),
      enableGroups: sanitizeStringArray(obj.enable_groups ?? obj.enableGroups, secrets),
      supportedEndpointTypes: sanitizeStringArray(obj.supported_endpoint_types ?? obj.supportedEndpointTypes, secrets),
    });
    if (models.length >= 500) break;
  }
  return {
    ok: true,
    models,
    groupRatios: sanitizeNumberMap(root.group_ratio ?? root.groupRatios),
    usableGroups: sanitizeStringMap(root.usable_group ?? root.usableGroups, secrets),
    errorCode: null,
    error: null,
    fetchedAt: now,
  };
}

function extractTokenItems(payload: unknown): { items: Array<Record<string, unknown>>; total: number | null } {
  const root = payload && typeof payload === "object" && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {};
  const data = root.data;
  if (Array.isArray(data)) {
    return { items: data.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object" && !Array.isArray(x))), total: data.length };
  }
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const obj = data as Record<string, unknown>;
    const list = Array.isArray(obj.items) ? obj.items : Array.isArray(obj.data) ? obj.data : [];
    const total = finiteNumber(obj.total) ?? list.length;
    return { items: list.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object" && !Array.isArray(x))), total };
  }
  if (Array.isArray(payload)) {
    return { items: payload.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object" && !Array.isArray(x))), total: payload.length };
  }
  return { items: [], total: null };
}

function boundInt(raw: number | undefined, min: number, max: number, fallback: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(raw)));
}

export async function listNewApiTokens(
  stationId: string,
  opts: RelayStationsOptions & { page?: number; size?: number } = {},
): Promise<NewApiTokensResponse> {
  const now = opts.now ?? Date.now();
  const mgmt = resolveRelayStationManagementCredential(stationId, opts);
  const secrets: Array<string | null> = [mgmt.managementToken];
  try { secrets.push(resolveRelayStationCredential(stationId, opts).apiKey); } catch { /* skip */ }
  const page = boundInt(opts.page, 0, 1_000, 0);
  const size = boundInt(opts.size, 1, MAX_NEWAPI_TOKEN_PAGE_SIZE, MAX_NEWAPI_TOKEN_PAGE_SIZE);
  const res = await fetchNewApiJson({
    pathUrl: `${mgmt.station.baseUrl}/api/token/`,
    trailingSlash: true,
    queryString: `?p=${page}&size=${size}`,
    networkClass: mgmt.networkClass,
    headers: {
      Authorization: `Bearer ${mgmt.managementToken}`,
      "New-Api-User": mgmt.managementUserId,
    },
    maxBytes: NEWAPI_TOKENS_MAX_BYTES,
    secrets,
    fetchFn: opts.fetchFn,
    lookupFn: opts.lookupFn,
  });
  if (!res.ok) {
    return { ok: false, page, size, total: null, tokens: [], errorCode: res.errorCode, error: res.error, fetchedAt: now };
  }
  const { items, total } = extractTokenItems(res.payload);
  const rawSecrets = items
    .map((item) => (typeof item.key === "string" ? item.key.trim() : ""))
    .filter((key) => key.length >= 8 && !isMaskedUpstreamKey(key));
  const allSecrets = [...secrets, ...rawSecrets];

  const tokens: NewApiTokenSummary[] = [];
  for (const item of items) {
    const id = String(item.id ?? "").trim();
    if (!id || !VALID_TOKEN_ID_RE.test(id)) continue;
    const rawKey = typeof item.key === "string" ? item.key.trim() : "";
    const keyAvailable = !isMaskedUpstreamKey(rawKey);
    const maskedKey = keyAvailable ? maskRelayApiKey(normalizeNewApiTokenKey(rawKey)) : "****";
    tokens.push({
      id,
      name: cleanText(item.name, allSecrets, 80) ?? `Token ${id}`,
      status: finiteNumber(item.status),
      maskedKey,
      keyAvailable,
      remainQuotaUnits: finiteNumber(item.remain_quota ?? item.remainQuota),
      usedQuotaUnits: finiteNumber(item.used_quota ?? item.usedQuota),
      unlimitedQuota: item.unlimited_quota === true,
      group: cleanText(item.group, allSecrets, 64),
      expiredTime: finiteNumber(item.expired_time ?? item.expiredTime),
      createdTime: finiteNumber(item.created_time ?? item.createdTime),
      modelLimitsEnabled: item.model_limits_enabled === true,
    });
  }
  return { ok: true, page, size, total, tokens, errorCode: null, error: null, fetchedAt: now };
}

export async function bindNewApiToken(
  stationId: string,
  tokenIdInput: string,
  opts: RelayStationsOptions & { mode?: "update" | "create_sibling"; name?: string; targets?: RelayTargetId[] } = {},
): Promise<{
  status: 200 | 201;
  mode: "update" | "create_sibling";
  station: RelayStationSummary;
  stations: RelayStationSummary[];
  agyRelay: AgyRelayStatus;
}> {
  const tokenId = String(tokenIdInput ?? "").trim();
  if (!tokenId || !VALID_TOKEN_ID_RE.test(tokenId)) {
    throw new ProviderAccountError(400, "invalid_token_id", "Invalid NewAPI token ID");
  }
  const now = opts.now ?? Date.now();
  const mgmt = resolveRelayStationManagementCredential(stationId, opts);
  const secrets: Array<string | null> = [mgmt.managementToken];
  try { secrets.push(resolveRelayStationCredential(stationId, opts).apiKey); } catch { /* skip */ }
  const authHeaders = {
    Authorization: `Bearer ${mgmt.managementToken}`,
    "New-Api-User": mgmt.managementUserId,
  };

  let record: Record<string, unknown> | null = null;
  const singleRes = await fetchNewApiJson({
    pathUrl: `${mgmt.station.baseUrl}/api/token/${encodeURIComponent(tokenId)}`,
    networkClass: mgmt.networkClass,
    headers: authHeaders,
    maxBytes: NEWAPI_OVERVIEW_MAX_BYTES,
    secrets,
    fetchFn: opts.fetchFn,
    lookupFn: opts.lookupFn,
  });
  if (singleRes.ok && singleRes.payload && typeof singleRes.payload === "object") {
    const root = singleRes.payload as Record<string, unknown>;
    const candidate = root.data && typeof root.data === "object" && !Array.isArray(root.data)
      ? (root.data as Record<string, unknown>)
      : root;
    if (String(candidate.id ?? tokenId) === tokenId && typeof candidate.key === "string") {
      record = candidate;
    }
  } else if (!singleRes.ok && singleRes.errorCode !== "unsupported") {
    throw new ProviderAccountError(502, singleRes.errorCode, singleRes.error);
  }

  if (!record) {
    const listRes = await fetchNewApiJson({
      pathUrl: `${mgmt.station.baseUrl}/api/token/`,
      trailingSlash: true,
      queryString: `?p=0&size=${MAX_NEWAPI_TOKEN_PAGE_SIZE}`,
      networkClass: mgmt.networkClass,
      headers: authHeaders,
      maxBytes: NEWAPI_TOKENS_MAX_BYTES,
      secrets,
      fetchFn: opts.fetchFn,
      lookupFn: opts.lookupFn,
    });
    if (!listRes.ok) throw new ProviderAccountError(502, listRes.errorCode, listRes.error);
    const { items } = extractTokenItems(listRes.payload);
    record = items.find((item) => String(item.id ?? "").trim() === tokenId) ?? null;
  }

  if (!record) {
    throw new ProviderAccountError(404, "newapi_token_not_found", `NewAPI token "${tokenId}" was not found`);
  }
  const rawKey = typeof record.key === "string" ? record.key.trim() : "";
  if (isMaskedUpstreamKey(rawKey)) {
    throw new ProviderAccountError(422, "token_key_unavailable", "Upstream returned a masked or empty token key; cannot bind");
  }
  const normalizedKey = normalizeNewApiTokenKey(rawKey);
  secrets.push(rawKey, normalizedKey);
  const tokenName = cleanText(record.name, secrets, 80) ?? `Token ${tokenId}`;
  const tokenGroup = cleanText(record.group, secrets, 64);
  const boundMeta = { tokenId, name: tokenName, group: tokenGroup, boundAt: now };

  if (opts.mode === "create_sibling") {
    const siblingName = cleanText(opts.name, secrets, 80) ?? `${mgmt.station.name} · ${tokenName}`.slice(0, 80);
    const created = createRelayStation(
      {
        name: siblingName,
        baseUrl: mgmt.station.baseUrl,
        apiKey: normalizedKey,
        defaultModel: mgmt.station.defaultModel,
        wireApi: mgmt.station.wireApi,
        claudeAuthField: mgmt.station.claudeAuthField,
        targets: opts.targets && opts.targets.length > 0 ? opts.targets : mgmt.station.targets,
        kind: mgmt.station.kind,
        adapter: "newapi",
        networkClass: mgmt.networkClass,
        scopes: mgmt.station.scopes,
        boundNewApiToken: boundMeta,
      },
      opts,
    );
    return { status: 201, mode: "create_sibling", ...created };
  }

  const updated = bindRelayStationApiKey(stationId, { apiKey: normalizedKey, boundNewApiToken: boundMeta }, opts);
  return { status: 200, mode: "update", ...updated };
}
