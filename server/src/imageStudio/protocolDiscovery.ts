import { resolveRelayStationCredential, type RelayStationSummary } from "../accounts/relayStations.js";
import {
  DISCOVER_MAX_BYTES,
  DISCOVER_TIMEOUT_MS,
  MAX_DISCOVERED_MODELS,
  assertRelayHostAllowed,
  validateAndClassifyRelayUrl,
  type RelayLookupFn,
} from "../accounts/relayUrlGuard.js";
import { ProviderAccountError } from "../accounts/types.js";
import { db as coreDb } from "../db/core.js";
import { getImageStudioSettingsRow } from "../db/imageStudio.js";
import { SqliteModelEndpointRepository } from "../db/modelGatewayRepository.js";
import { ensureModelGatewaySchema } from "../db/modelGatewaySchema.js";
import { VaultEndpointResolver } from "../modelGateway/chat/endpointResolver.js";
import { decryptImageStudioApiKey, redactSecret } from "./crypto.js";
import { adaptStationBaseUrlForProtocol, mapProviderAccountError } from "./credentialResolver.js";
import { detectImageFormat, isLoopbackHostname } from "./providers.js";
import {
  IMAGE_STUDIO_DEFAULT_MODELS,
  ImageStudioError,
  isImageStudioProviderId,
  type ImageStudioDiscoveredModel,
  type ImageStudioDiscoverModelsInput,
  type ImageStudioDiscoverModelsResult,
  type ImageStudioProtocolRecommendation,
  type ImageStudioProtocolTestErrorCode,
  type ImageStudioProtocolTestInput,
  type ImageStudioProtocolTestResult,
  type ImageStudioProviderId,
} from "./types.js";

export const PROTOCOL_TEST_TIMEOUT_MS = 20_000;
const MAX_TEST_RESPONSE_BYTES = 16 * 1024 * 1024;
const IMAGE_MODEL_RE =
  /(?:gpt-image|dall-e|imagen|flux|sdxl|stable-diffusion|midjourney|ideogram|recraft|kolors|cogview|seedream|wanx|qwen-image|image-generation|image-preview|flash-image|nano-banana|aurora|kontext|playground-v|kandinsky)/i;
const OPENAI_IMAGE_MODEL_RE =
  /(?:gpt-image|dall-e|flux|sdxl|stable-diffusion|ideogram|recraft|kolors|cogview|seedream|wanx|qwen-image|midjourney|aurora|kontext|playground-v|kandinsky)/i;
const IMAGEN_MODEL_RE = /\bimagen(?:[-._]|$)|^imagen/i;
const GEMINI_IMAGE_MODEL_RE = /gemini.*(?:image|flash-exp-image-generation|flash-image)/i;
const QUOTA_RE = /(?:insufficient_quota|quota[_\s-]*exceeded|exceeded your current quota|billing|insufficient balance|credit|payment required)/i;
const MODEL_NOT_FOUND_RE = /(?:model[_\s-]*not[_\s-]*found|does not exist|not found for api version|unknown model|no such model)/i;

export interface ImageStudioDiscoveryDeps {
  fetchImpl?: typeof fetch;
  lookupFn?: RelayLookupFn;
  dataDir?: string;
  masterSecret?: Buffer;
  isDirectLoopback?: boolean;
  now?: () => number;
}

const cleanId = (raw: unknown, maxLen = 160): string =>
  typeof raw === "string" && raw.trim() && raw.trim().length <= maxLen && !/[\u0000-\u001f\u007f]/.test(raw.trim())
    ? raw.trim()
    : "";

const normalizeModelId = (raw: string): string => raw.trim().replace(/^models\//i, "");

const isImageCapableModel = (id: string, methods?: readonly string[]): boolean =>
  IMAGE_MODEL_RE.test(id) || (Array.isArray(methods) && methods.includes("predict") && /imagen|image/i.test(id));

const rec = (
  protocol: ImageStudioProviderId,
  confidence: ImageStudioProtocolRecommendation["confidence"],
  reason: string,
): ImageStudioProtocolRecommendation => ({ protocol, confidence, reason });

/** Deterministic pure recommendation helper shared in spirit with client UI recalculation. */
export function recommendImageStudioProtocol(
  models: readonly ImageStudioDiscoveredModel[],
  selectedModel?: string,
): ImageStudioProtocolRecommendation {
  const cleanSelected = normalizeModelId(selectedModel ?? "");
  if (cleanSelected) {
    const matched = models.find((m) => m.id.toLowerCase() === cleanSelected.toLowerCase());
    const methods = matched?.supportedGenerationMethods ?? [];
    if (IMAGEN_MODEL_RE.test(cleanSelected)) {
      return methods.includes("predict")
        ? rec("gemini-imagen", "high", "Selected Imagen model declares Gemini :predict support")
        : rec("gemini-imagen", "medium", "Selected model name matches Gemini Imagen");
    }
    if (GEMINI_IMAGE_MODEL_RE.test(cleanSelected) || (methods.includes("generateContent") && /gemini/i.test(cleanSelected))) {
      return methods.includes("generateContent")
        ? rec("gemini-generate", "high", "Selected Gemini model declares generateContent support")
        : rec("gemini-generate", "medium", "Selected model name matches Gemini image generation");
    }
    if (OPENAI_IMAGE_MODEL_RE.test(cleanSelected)) {
      return rec("openai-compatible", "high", "Selected model matches OpenAI-compatible image generation");
    }
  }

  const hasGeminiMethods = models.some((m) => (m.supportedGenerationMethods?.length ?? 0) > 0);
  if (models.some((m) => GEMINI_IMAGE_MODEL_RE.test(m.id) && m.supportedGenerationMethods?.includes("generateContent"))) {
    return rec("gemini-generate", "high", "Discovered Gemini image model supporting generateContent");
  }
  if (models.some((m) => IMAGEN_MODEL_RE.test(m.id) && m.supportedGenerationMethods?.includes("predict"))) {
    return rec("gemini-imagen", "high", "Discovered Imagen model supporting :predict");
  }
  if (models.some((m) => OPENAI_IMAGE_MODEL_RE.test(m.id))) {
    return rec("openai-compatible", hasGeminiMethods ? "medium" : "high", "Discovered OpenAI-compatible image model");
  }
  if (models.some((m) => GEMINI_IMAGE_MODEL_RE.test(m.id))) {
    return rec("gemini-generate", "medium", "Discovered model name matching Gemini image generation");
  }
  if (models.some((m) => IMAGEN_MODEL_RE.test(m.id))) {
    return rec("gemini-imagen", "medium", "Discovered model name matching Gemini Imagen");
  }
  if (models.some((m) => m.supportedGenerationMethods?.includes("generateContent"))) {
    return rec("gemini-generate", "low", "Gemini /models metadata detected; no dedicated image model matched");
  }
  return rec("openai-compatible", "low", "Defaulting to OpenAI-compatible protocol");
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

const buildProbeBase = (rawBaseUrl: string, looksGemini: boolean): string => {
  const root = rawBaseUrl.trim().replace(/\/+$/, "").replace(/\/(?:v1beta|v1)$/i, "").replace(/\/+$/, "");
  return looksGemini ? `${root}/v1beta` : `${root}/v1`;
};

function classifyUrlOrThrow(rawBaseUrl: string, explicitNetworkClass?: "loopback" | "owner-private" | "public-https") {
  try {
    return validateAndClassifyRelayUrl(rawBaseUrl, explicitNetworkClass);
  } catch (error) {
    throw new ImageStudioError(
      400,
      "unsafe_base_url",
      error instanceof ProviderAccountError ? error.message : "API base URL is invalid or blocked",
    );
  }
}

async function ensureHostAllowed(
  canonical: ReturnType<typeof validateAndClassifyRelayUrl>,
  deps: ImageStudioDiscoveryDeps,
): Promise<void> {
  if (deps.fetchImpl !== undefined && deps.lookupFn === undefined) return;
  try {
    await assertRelayHostAllowed(canonical, deps.lookupFn);
  } catch (error) {
    if (error instanceof ProviderAccountError) throw new ImageStudioError(400, "unsafe_base_url", error.message);
    throw error;
  }
}

interface ProbeTarget {
  baseUrl: string;
  canonical: ReturnType<typeof validateAndClassifyRelayUrl>;
  apiKey: string;
  provider: ImageStudioProviderId;
  station: RelayStationSummary | null;
  release: () => void;
}

async function resolveProbeTarget(
  userId: string,
  input: { providerAccountId?: unknown; modelEndpointId?: unknown; provider?: unknown; apiBaseUrl?: unknown; apiKey?: unknown },
  deps: ImageStudioDiscoveryDeps,
): Promise<ProbeTarget> {
  const stored = getImageStudioSettingsRow(userId);
  const provider: ImageStudioProviderId = isImageStudioProviderId(input.provider) ? input.provider : stored.activeProvider;
  const accountId = cleanId(input.providerAccountId);
  if (accountId) {
    let resolved;
    try {
      resolved = resolveRelayStationCredential(accountId, {
        userId,
        requiredScope: "image",
        ...(deps.dataDir ? { dataDir: deps.dataDir } : {}),
        ...(deps.masterSecret ? { masterSecret: deps.masterSecret } : {}),
      });
    } catch (error) {
      throw mapProviderAccountError(error);
    }
    const canonical = classifyUrlOrThrow(adaptStationBaseUrlForProtocol(resolved.station.baseUrl, provider), resolved.networkClass);
    await ensureHostAllowed(canonical, deps);
    return { baseUrl: canonical.baseUrl.replace(/\/+$/, ""), canonical, apiKey: resolved.apiKey, provider, station: resolved.station, release: () => undefined };
  }

  const endpointId = cleanId(input.modelEndpointId);
  if (endpointId) {
    let lease;
    try {
      ensureModelGatewaySchema(coreDb);
      const resolver = new VaultEndpointResolver({
        repository: new SqliteModelEndpointRepository(coreDb),
        ...(deps.masterSecret ? { getMasterSecret: () => deps.masterSecret! } : {}),
      });
      lease = await resolver.acquire({ userId, endpointId });
    } catch {
      throw new ImageStudioError(400, "provider_account_not_found", "Linked Direct Model endpoint is missing, disabled, or lacks a valid credential");
    }
    try {
      const canonical = classifyUrlOrThrow(lease.baseUrl.replace(/\/+$/, ""));
      await ensureHostAllowed(canonical, deps);
      return {
        baseUrl: canonical.baseUrl.replace(/\/+$/, ""),
        canonical,
        apiKey: lease.credential ? lease.credential.toString("utf8") : "",
        provider,
        station: null,
        release: lease.release,
      };
    } catch (error) {
      lease.release();
      throw error;
    }
  }

  const providerCfg = stored.providers[provider];
  const rawInputUrl = typeof input.apiBaseUrl === "string" && input.apiBaseUrl.trim() ? input.apiBaseUrl.trim() : providerCfg.apiBaseUrl;
  const canonical = classifyUrlOrThrow(rawInputUrl);
  if ((canonical.networkClass === "loopback" || canonical.networkClass === "owner-private") && deps.isDirectLoopback === false) {
    throw new ImageStudioError(403, "loopback_required", "Loopback and owner-private URLs require a direct loopback request");
  }
  await ensureHostAllowed(canonical, deps);

  let apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  if (!apiKey && providerCfg.apiKeyEnc && sameOrigin(canonical.baseUrl, providerCfg.apiBaseUrl)) {
    apiKey = decryptImageStudioApiKey(providerCfg.apiKeyEnc, deps.masterSecret);
  }
  return { baseUrl: canonical.baseUrl.replace(/\/+$/, ""), canonical, apiKey, provider, station: null, release: () => undefined };
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const len = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(len) && len > maxBytes) throw new Error(`response exceeded ${maxBytes} bytes`);
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) throw new Error(`response exceeded ${maxBytes} bytes`);
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`response exceeded ${maxBytes} bytes`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function parseDiscoveredModels(payload: unknown): { source: "gemini" | "openai"; models: ImageStudioDiscoveredModel[] } {
  if (!payload || typeof payload !== "object") return { source: "openai", models: [] };
  const record = payload as Record<string, unknown>;
  const isGemini = Array.isArray(record.models);
  const rawList = isGemini ? (record.models as unknown[]) : Array.isArray(record.data) ? (record.data as unknown[]) : [];
  const seen = new Map<string, ImageStudioDiscoveredModel>();
  for (const item of rawList) {
    if (typeof item === "string") {
      const id = normalizeModelId(item);
      if (id && id.length <= 128 && !/[\u0000-\u001f\u007f]/.test(id)) seen.set(id, { id, isImageModel: isImageCapableModel(id) });
    } else if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const id = normalizeModelId(typeof obj.id === "string" ? obj.id : typeof obj.name === "string" ? obj.name : "");
      if (!id || id.length > 128 || /[\u0000-\u001f\u007f]/.test(id)) continue;
      const methods = Array.isArray(obj.supportedGenerationMethods)
        ? obj.supportedGenerationMethods.filter((m): m is string => typeof m === "string" && m.length <= 64)
        : undefined;
      const ownedBy = typeof obj.owned_by === "string" && obj.owned_by.trim() ? obj.owned_by.trim().slice(0, 64) : null;
      seen.set(id, {
        id,
        isImageModel: isImageCapableModel(id, methods),
        ...(methods && methods.length > 0 ? { supportedGenerationMethods: methods } : {}),
        ...(ownedBy ? { ownedBy } : {}),
      });
    }
    if (seen.size >= MAX_DISCOVERED_MODELS) break;
  }
  return { source: isGemini ? "gemini" : "openai", models: [...seen.values()].sort((a, b) => a.id.localeCompare(b.id)) };
}

function cachedDiscoveryFailure(
  station: RelayStationSummary | null,
  selectedModel: string,
  baseUrl: string,
  errorCode: string,
  error: string,
): ImageStudioDiscoverModelsResult {
  const seen = new Map<string, ImageStudioDiscoveredModel>();
  for (const raw of station?.discoveredModels ?? []) {
    const id = normalizeModelId(String(raw ?? ""));
    if (id && id.length <= 128 && !/[\u0000-\u001f\u007f]/.test(id)) seen.set(id, { id, isImageModel: isImageCapableModel(id) });
    if (seen.size >= MAX_DISCOVERED_MODELS) break;
  }
  const models = [...seen.values()].sort((a, b) => a.id.localeCompare(b.id));
  return {
    ok: false,
    models,
    imageModels: models.filter((m) => m.isImageModel).map((m) => m.id),
    recommendation: recommendImageStudioProtocol(models, selectedModel),
    source: models.length > 0 ? "cache" : "none",
    fromCache: models.length > 0,
    baseUrl,
    errorCode,
    error,
  };
}

const isTimeoutError = (error: unknown): boolean => {
  if (!error || typeof error !== "object") return false;
  const e = error as { name?: unknown; message?: unknown };
  return e.name === "TimeoutError" || e.name === "AbortError" || /timed?\s*out|aborted/i.test(String(e.message ?? ""));
};

/** Stage A: Zero-cost /models discovery with strict SSRF, timeout, and size guards. */
export async function discoverImageStudioModels(
  userId: string,
  input: unknown,
  deps: ImageStudioDiscoveryDeps = {},
): Promise<ImageStudioDiscoverModelsResult> {
  const obj = (input && typeof input === "object" ? input : {}) as ImageStudioDiscoverModelsInput;
  const target = await resolveProbeTarget(userId, obj, deps);
  const selectedModel = cleanId(obj.model);
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const looksGemini =
    /generativelanguage\.googleapis\.com/i.test(target.canonical.hostname) ||
    /\/v1beta$/i.test(target.baseUrl) ||
    obj.provider === "gemini-imagen" ||
    obj.provider === "gemini-generate";
  const probeBase = buildProbeBase(target.baseUrl, looksGemini);
  const headers: Record<string, string> = { Accept: "application/json" };
  if (target.apiKey.trim()) {
    if (looksGemini) headers["x-goog-api-key"] = target.apiKey.trim();
    else headers.Authorization = `Bearer ${target.apiKey.trim()}`;
  }

  try {
    const response = await fetchImpl(`${probeBase}/models`, {
      method: "GET",
      redirect: "error",
      headers,
      signal: AbortSignal.timeout(DISCOVER_TIMEOUT_MS),
    });
    if (!response.ok) {
      const detail = await readBoundedText(response, 4096).catch(() => "");
      const code = response.status === 401 || response.status === 403 ? "auth_failed" : "upstream_error";
      const msg = redactSecret(`Model discovery returned HTTP ${response.status}${detail ? `: ${detail.slice(0, 120)}` : ""}`, target.apiKey);
      return cachedDiscoveryFailure(target.station, selectedModel, probeBase, code, msg);
    }

    const bodyText = await readBoundedText(response, DISCOVER_MAX_BYTES);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(bodyText);
    } catch {
      return cachedDiscoveryFailure(target.station, selectedModel, probeBase, "upstream_error", "Model discovery returned invalid JSON");
    }
    const parsed = parseDiscoveredModels(parsedJson);
    const recommendation = recommendImageStudioProtocol(parsed.models, selectedModel);
    return {
      ok: true,
      models: parsed.models,
      imageModels: parsed.models.filter((m) => m.isImageModel).map((m) => m.id),
      recommendation,
      source: parsed.source,
      fromCache: false,
      baseUrl: adaptStationBaseUrlForProtocol(probeBase, recommendation.protocol),
      errorCode: null,
      error: null,
    };
  } catch (error) {
    const errMsg = redactSecret(error instanceof Error ? error.message : "Model discovery failed", target.apiKey).slice(0, 200);
    return cachedDiscoveryFailure(target.station, selectedModel, probeBase, isTimeoutError(error) ? "timeout" : "network_unreachable", errMsg);
  } finally {
    target.release();
  }
}

function detectMismatch(
  protocol: ImageStudioProviderId,
  model: string,
  detail: string,
  payload?: unknown,
): ImageStudioProviderId | null {
  if (payload && typeof payload === "object") {
    const record = payload as Record<string, unknown>;
    if (protocol === "openai-compatible" && Array.isArray(record.candidates)) return "gemini-generate";
    if (protocol === "openai-compatible" && Array.isArray(record.predictions)) return "gemini-imagen";
    if (protocol !== "openai-compatible" && Array.isArray(record.data)) return "openai-compatible";
  }
  const lower = detail.toLowerCase();
  if (protocol === "gemini-imagen") {
    if (/generatecontent|not supported for predict/.test(lower) || GEMINI_IMAGE_MODEL_RE.test(model)) return "gemini-generate";
    if (/\/images\/generations/.test(lower) || OPENAI_IMAGE_MODEL_RE.test(model)) return "openai-compatible";
  } else if (protocol === "gemini-generate") {
    if (/not supported for generatecontent|use predict/.test(lower) || IMAGEN_MODEL_RE.test(model)) return "gemini-imagen";
    if (/\/images\/generations/.test(lower) || OPENAI_IMAGE_MODEL_RE.test(model)) return "openai-compatible";
  } else {
    if (/generatecontent|responsemodalities/.test(lower) || GEMINI_IMAGE_MODEL_RE.test(model)) return "gemini-generate";
    if (/not supported for|instances|:predict/.test(lower) || IMAGEN_MODEL_RE.test(model)) return "gemini-imagen";
  }
  return null;
}

function hasValidBase64Image(raw: unknown): boolean {
  if (typeof raw !== "string" || !raw.trim()) return false;
  const cleaned = raw.replace(/^data:[^;]+;base64,/, "").trim();
  return Boolean(cleaned) && detectImageFormat(Buffer.from(cleaned, "base64")) !== null;
}

function isValidHttpUrl(raw: unknown): boolean {
  if (typeof raw !== "string" || !raw.trim()) return false;
  try {
    const p = new URL(raw.trim());
    return p.protocol === "http:" || p.protocol === "https:";
  } catch {
    return false;
  }
}

function verifyTestImagePayload(protocol: ImageStudioProviderId, payload: unknown): boolean {
  if (!payload || typeof payload !== "object") return false;
  const record = payload as Record<string, unknown>;
  if (protocol === "openai-compatible") {
    return (Array.isArray(record.data) ? record.data : []).some(
      (e) => e && typeof e === "object" && (hasValidBase64Image((e as Record<string, unknown>).b64_json) || isValidHttpUrl((e as Record<string, unknown>).url)),
    );
  }
  if (protocol === "gemini-imagen") {
    return (Array.isArray(record.predictions) ? record.predictions : []).some(
      (e) => e && typeof e === "object" && hasValidBase64Image((e as Record<string, unknown>).bytesBase64Encoded),
    );
  }
  for (const candidate of Array.isArray(record.candidates) ? record.candidates : []) {
    const parts = (candidate as { content?: { parts?: unknown } } | null)?.content?.parts;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      const p = part as { inlineData?: { data?: unknown }; inline_data?: { data?: unknown } } | null;
      const inline = p?.inlineData ?? p?.inline_data;
      if (inline && hasValidBase64Image(inline.data)) return true;
    }
  }
  return false;
}

function classifyHttpFailure(
  status: number,
  protocol: ImageStudioProviderId,
  model: string,
  detail: string,
): { errorCode: ImageStudioProtocolTestErrorCode; message: string; suggestedProtocol: ImageStudioProviderId | null } {
  const mismatch = detectMismatch(protocol, model, detail);
  if (QUOTA_RE.test(detail) || status === 402) {
    return { errorCode: "quota_exceeded", message: "Upstream reported insufficient quota or billing credit", suggestedProtocol: null };
  }
  if (status === 401 || status === 403) {
    return { errorCode: "auth_failed", message: "Authentication failed for the configured credential", suggestedProtocol: null };
  }
  if (status === 429) {
    return { errorCode: "rate_limited", message: "Upstream rate limit reached", suggestedProtocol: null };
  }
  if (mismatch && (status === 400 || status === 404 || status === 405 || status === 422)) {
    return { errorCode: "protocol_mismatch", message: `Selected protocol "${protocol}" does not match upstream response; try "${mismatch}"`, suggestedProtocol: mismatch };
  }
  if (MODEL_NOT_FOUND_RE.test(detail) || (status === 404 && !mismatch)) {
    return { errorCode: "model_not_found", message: `Model "${model}" was not found on the upstream endpoint`, suggestedProtocol: null };
  }
  if (status === 400 || status === 422) {
    return { errorCode: "invalid_parameters", message: "Upstream rejected request parameters", suggestedProtocol: null };
  }
  return { errorCode: "upstream_error", message: `Upstream returned HTTP ${status}`, suggestedProtocol: null };
}

function buildTestResult(
  status: number,
  protocol: ImageStudioProviderId,
  model: string,
  startedAt: number,
  nowFn: () => number,
  errorCode: ImageStudioProtocolTestErrorCode,
  message: string,
  httpStatus: number | null = null,
  suggestedProtocol: ImageStudioProviderId | null = null,
  detail: string | null = null,
): { status: number; result: ImageStudioProtocolTestResult } {
  return {
    status,
    result: {
      ok: errorCode === "ok",
      protocol,
      model,
      testedAt: startedAt,
      latencyMs: Math.max(0, nowFn() - startedAt),
      httpStatus,
      errorCode,
      message,
      suggestedProtocol,
      detail,
    },
  };
}

/**
 * Stage B: Explicit user-clicked minimal live image generation probe.
 * Discards image bytes immediately and never writes to the gallery or disk.
 */
export async function testImageStudioProtocol(
  userId: string,
  input: unknown,
  deps: ImageStudioDiscoveryDeps = {},
): Promise<{ status: number; result: ImageStudioProtocolTestResult }> {
  const nowFn = deps.now ?? Date.now;
  const startedAt = nowFn();
  const obj = (input && typeof input === "object" ? input : {}) as ImageStudioProtocolTestInput;
  const stored = getImageStudioSettingsRow(userId);
  const protocol: ImageStudioProviderId = isImageStudioProviderId(obj.provider) ? obj.provider : stored.activeProvider;
  const model = cleanId(obj.model) || stored.providers[protocol].model || IMAGE_STUDIO_DEFAULT_MODELS[protocol];

  let target: ProbeTarget;
  try {
    target = await resolveProbeTarget(userId, { ...obj, provider: protocol }, deps);
  } catch (error) {
    if (error instanceof ImageStudioError) {
      const code = (
        error.code === "unsafe_base_url" ||
        error.code === "loopback_required" ||
        error.code === "scope_not_permitted" ||
        error.code === "provider_account_not_found"
          ? error.code
          : "upstream_error"
      ) as ImageStudioProtocolTestErrorCode;
      return buildTestResult(error.status, protocol, model, startedAt, nowFn, code, error.message);
    }
    throw error;
  }

  try {
    const baseUrl = adaptStationBaseUrlForProtocol(target.baseUrl, protocol);
    if (!target.apiKey.trim() && !isLoopbackHostname(new URL(baseUrl).hostname)) {
      return buildTestResult(400, protocol, model, startedAt, nowFn, "missing_api_key", "API key is required for non-local image generation endpoints");
    }

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    let endpoint: string;
    let body: Record<string, unknown>;
    if (protocol === "openai-compatible") {
      endpoint = `${baseUrl}/images/generations`;
      if (target.apiKey.trim()) headers.Authorization = `Bearer ${target.apiKey.trim()}`;
      body = { model, prompt: "a tiny blue dot on white background", n: 1, size: "1024x1024" };
    } else if (protocol === "gemini-imagen") {
      endpoint = `${baseUrl}/models/${encodeURIComponent(model)}:predict`;
      if (target.apiKey.trim()) headers["x-goog-api-key"] = target.apiKey.trim();
      body = { instances: [{ prompt: "a tiny blue dot on white background" }], parameters: { sampleCount: 1, aspectRatio: "1:1" } };
    } else {
      endpoint = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent`;
      if (target.apiKey.trim()) headers["x-goog-api-key"] = target.apiKey.trim();
      body = { contents: [{ parts: [{ text: "Generate a tiny blue dot on a white background." }] }], generationConfig: { responseModalities: ["IMAGE", "TEXT"] } };
    }

    const fetchImpl = deps.fetchImpl ?? globalThis.fetch.bind(globalThis);
    const response = await fetchImpl(endpoint, {
      method: "POST",
      redirect: "error",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(PROTOCOL_TEST_TIMEOUT_MS),
    });
    const rawText = await readBoundedText(response, MAX_TEST_RESPONSE_BYTES);
    const safeDetail = rawText ? redactSecret(rawText, target.apiKey).slice(0, 240) : null;

    if (!response.ok) {
      const c = classifyHttpFailure(response.status, protocol, model, safeDetail ?? "");
      return buildTestResult(200, protocol, model, startedAt, nowFn, c.errorCode, redactSecret(c.message, target.apiKey), response.status, c.suggestedProtocol, safeDetail);
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawText);
    } catch {
      return buildTestResult(200, protocol, model, startedAt, nowFn, "upstream_error", "Upstream returned non-JSON response", response.status, detectMismatch(protocol, model, safeDetail ?? ""), safeDetail);
    }

    if (verifyTestImagePayload(protocol, payload)) {
      return buildTestResult(200, protocol, model, startedAt, nowFn, "ok", "Protocol test succeeded and returned a valid image payload (discarded without saving)", response.status);
    }
    const mismatch = detectMismatch(protocol, model, safeDetail ?? "", payload);
    if (mismatch) {
      return buildTestResult(200, protocol, model, startedAt, nowFn, "protocol_mismatch", `Response payload matches "${mismatch}" instead of "${protocol}"`, response.status, mismatch, safeDetail);
    }
    return buildTestResult(200, protocol, model, startedAt, nowFn, "empty_image_response", "Upstream returned HTTP 200 without a valid image payload", response.status, null, safeDetail);
  } catch (error) {
    const safeMsg = redactSecret(error instanceof Error ? error.message : "Protocol test failed", target.apiKey).slice(0, 240);
    return buildTestResult(
      200,
      protocol,
      model,
      startedAt,
      nowFn,
      isTimeoutError(error) ? "timeout" : "network_unreachable",
      isTimeoutError(error) ? "Protocol test request timed out" : "Could not reach the configured image endpoint",
      null,
      null,
      safeMsg,
    );
  } finally {
    target.release();
  }
}
