import type { DatabaseSync } from "node:sqlite";
import { db as coreDb } from "../db/core.js";
import { getImageStudioSettingsRow } from "../db/imageStudio.js";
import { SqliteModelEndpointRepository } from "../db/modelGatewayRepository.js";
import { ensureModelGatewaySchema } from "../db/modelGatewaySchema.js";
import { VaultEndpointResolver, type AddressLookup } from "../modelGateway/chat/endpointResolver.js";
import type { DirectModelAdapter } from "../modelGateway/chat/modelAdapter.js";
import { ModelProtocolAdapterRouter } from "../modelGateway/chat/modelProtocolAdapter.js";
import { NativeProtocolModelAdapter } from "../modelGateway/providers/nativeProtocolAdapter.js";
import { OpenAICompatibleAdapter } from "../modelGateway/providers/openaiCompatible.js";
import type { ModelEndpointRecord } from "../modelGateway/types.js";
import { resolveRelayStationCredential } from "../accounts/relayStations.js";
import { decryptImageStudioApiKey, redactSecret } from "./crypto.js";
import { adaptStationBaseUrlForProtocol } from "./credentialResolver.js";
import { isLoopbackHostname } from "./providers.js";
import { parseReferenceImages } from "./service.js";
import {
  IMAGE_STUDIO_MAX_STYLE_PROMPT_CHARS,
  IMAGE_STUDIO_PROVIDERS,
  IMAGE_STUDIO_REQUEST_TIMEOUT_MS,
  ImageStudioError,
  isImageStudioProviderId,
  type ImageStudioProviderId,
  type ImageStudioSettingsStored,
  type ImageStudioStyleAnalysisInput,
  type ImageStudioStyleAnalysisResult,
  type ImageStudioSuggestedStylePreset,
} from "./types.js";

const VISION_MODEL_RE = /(?:gpt-4o|gpt-4\.1|gpt-5|gemini-|claude-|vl)/i;
const IMAGE_GEN_ONLY_MODEL_RE = /(?:imagen-|dall-e-|gpt-image-|flux|sdxl|stable-diffusion)/i;
const MAX_DIRECT_MODEL_IMAGE_URL_CHARS = 2_000_000;

const STYLE_SYSTEM_PROMPT = [
  "You are a visual style analyst for an image generation studio.",
  "Extract ONLY the subject-agnostic, transferable visual style of the reference image.",
  "STRICT RULE: Do NOT name, identify, describe, or leak specific subjects, people, faces, characters, brands, logos, text, objects, animals, or unique locations from the image.",
  "Focus strictly on reusable aesthetic traits: artistic medium/technique, color palette, lighting, composition/camera language, and surface texture/finish.",
  "Return ONLY a single strict JSON object with no markdown fences and no surrounding prose, using exactly these keys:",
  '{"styleName":"","summary":"","medium":"","palette":"","lighting":"","composition":"","texture":"","stylePrompt":"","negativePrompt":"","suggestedStylePreset":""}',
  'Where "suggestedStylePreset" must be "vivid", "natural", or "".',
].join("\n");

function buildStyleUserPrompt(locale?: string): string {
  const isZh = typeof locale === "string" && locale.toLowerCase().startsWith("zh");
  if (isZh) {
    return [
      "请分析这张参考图的可迁移视觉风格（严禁描述图中具体主体、人物、物体或场景身份）。",
      "styleName、summary、medium、palette、lighting、composition、texture 使用简洁中文。",
      "stylePrompt 与 negativePrompt 使用精炼、可直接拼接到文生图提示词中的英文风格关键词（不含具体主体）。",
      "仅返回合法 JSON 对象。",
    ].join("\n");
  }
  return [
    "Analyze the transferable visual style of this reference image without naming or describing any specific subject, person, object, or scene identity.",
    "Write concise English descriptors for all fields, with crisp reusable image-generation keywords in stylePrompt and negativePrompt.",
    "Return only the valid JSON object.",
  ].join("\n");
}

export interface StyleAnalysisDeps {
  fetchImpl?: typeof fetch;
  masterSecret?: Buffer;
  dataDir?: string;
  database?: DatabaseSync;
  directModelAdapter?: DirectModelAdapter;
  lookup?: AddressLookup;
}

type ParsedStyleFields = Omit<ImageStudioStyleAnalysisResult, "source">;

function cleanText(raw: unknown, maxLen: number): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function cleanSingleLineOpt(raw: unknown, maxLen: number): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, maxLen);
}

function normalizeStylePreset(raw: unknown): ImageStudioSuggestedStylePreset {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (value === "vivid" || value === "natural") return value;
  return "";
}

function stripMarkdownFences(raw: string): string {
  let text = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
  if (fenced) {
    text = fenced[1]!.trim();
  }
  if (!text.startsWith("{")) {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start !== -1 && end > start) {
      text = text.slice(start, end + 1);
    }
  }
  return text;
}

export function parseStyleAnalysisJson(rawText: string): ParsedStyleFields {
  const cleaned = stripMarkdownFences(rawText);
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    throw new ImageStudioError(
      502,
      "invalid_style_analysis",
      "Vision model did not return valid JSON style analysis",
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ImageStudioError(
      502,
      "invalid_style_analysis",
      "Vision model returned an unexpected style analysis payload",
    );
  }
  const obj = parsed as Record<string, unknown>;
  const medium = cleanText(obj.medium, 180);
  const palette = cleanText(obj.palette, 180);
  const lighting = cleanText(obj.lighting, 180);
  const composition = cleanText(obj.composition, 180);
  const texture = cleanText(obj.texture, 180);
  const synthesizedPrompt = [medium, palette, lighting, composition, texture]
    .filter(Boolean)
    .join(", ")
    .slice(0, IMAGE_STUDIO_MAX_STYLE_PROMPT_CHARS);
  const stylePrompt =
    cleanText(obj.stylePrompt, IMAGE_STUDIO_MAX_STYLE_PROMPT_CHARS) || synthesizedPrompt;
  if (!stylePrompt) {
    throw new ImageStudioError(
      502,
      "invalid_style_analysis",
      "Vision model returned an empty style analysis",
    );
  }
  const styleName = cleanText(obj.styleName, 80) || "Extracted Style";
  const summary =
    cleanText(obj.summary, 320) || synthesizedPrompt || stylePrompt.slice(0, 160);
  const negativePrompt = cleanText(obj.negativePrompt, 1000);
  const suggestedStylePreset = normalizeStylePreset(obj.suggestedStylePreset);

  return {
    styleName,
    summary,
    medium,
    palette,
    lighting,
    composition,
    texture,
    stylePrompt,
    negativePrompt,
    suggestedStylePreset,
  };
}

function isEndpointAvailable(endpoint: ModelEndpointRecord): boolean {
  return endpoint.enabled && (endpoint.authMode === "none" || endpoint.credentialRevision !== null);
}

function pickVisionModelForEndpoint(
  endpoint: ModelEndpointRecord,
  requestedModel: string,
  strictVisionOnly: boolean,
): string | null {
  if (requestedModel) {
    if (
      endpoint.models.length === 0 ||
      endpoint.models.some((model) => model.modelId === requestedModel)
    ) {
      return requestedModel;
    }
  }
  const explicitVision = endpoint.models.find(
    (model) =>
      model.capabilities.imageInput === "supported" &&
      !IMAGE_GEN_ONLY_MODEL_RE.test(model.modelId),
  );
  if (explicitVision) return explicitVision.modelId;

  const regexVision = endpoint.models.find(
    (model) =>
      model.capabilities.imageInput !== "unsupported" &&
      VISION_MODEL_RE.test(model.modelId) &&
      !IMAGE_GEN_ONLY_MODEL_RE.test(model.modelId),
  );
  if (regexVision) return regexVision.modelId;

  if (strictVisionOnly) return null;

  const fallbackModel = endpoint.models.find(
    (model) =>
      model.capabilities.imageInput !== "unsupported" &&
      !IMAGE_GEN_ONLY_MODEL_RE.test(model.modelId),
  );
  if (fallbackModel) return fallbackModel.modelId;
  return endpoint.models[0]?.modelId ?? null;
}

interface DirectModelTarget {
  endpoint: ModelEndpointRecord;
  modelId: string;
}

function resolveDirectModelTarget(
  repo: SqliteModelEndpointRepository,
  userId: string,
  stored: ImageStudioSettingsStored,
  explicitEndpointId: string,
  requestedModel: string,
  requestedProvider: ImageStudioProviderId | undefined,
): DirectModelTarget | null {
  if (explicitEndpointId) {
    const endpoint = repo.getEndpoint(userId, explicitEndpointId);
    if (!endpoint || !isEndpointAvailable(endpoint)) {
      throw new ImageStudioError(
        400,
        "linked_endpoint_unavailable",
        "Selected Direct Model endpoint is missing, disabled, or lacks a valid credential",
      );
    }
    const modelId = pickVisionModelForEndpoint(endpoint, requestedModel, false);
    if (!modelId) {
      throw new ImageStudioError(
        400,
        "vision_model_not_configured",
        "Selected Direct Model endpoint has no configured vision model",
      );
    }
    return { endpoint, modelId };
  }

  const providerOrder = Array.from(
    new Set<ImageStudioProviderId>([
      ...(requestedProvider ? [requestedProvider] : []),
      stored.activeProvider,
      ...IMAGE_STUDIO_PROVIDERS,
    ]),
  );
  for (const providerId of providerOrder) {
    const linkedId = stored.providers[providerId]?.modelEndpointId?.trim();
    if (!linkedId) continue;
    const endpoint = repo.getEndpoint(userId, linkedId);
    if (!endpoint || !isEndpointAvailable(endpoint)) continue;
    const providerModel = stored.providers[providerId]?.model?.trim() ?? "";
    const preferredModel =
      requestedModel || (providerModel && !IMAGE_GEN_ONLY_MODEL_RE.test(providerModel) ? providerModel : "");
    const modelId = pickVisionModelForEndpoint(endpoint, preferredModel, false);
    if (modelId) return { endpoint, modelId };
  }

  const endpoints = repo.listEndpoints(userId, { limit: 200 }).filter(isEndpointAvailable);
  let regexFallback: DirectModelTarget | null = null;
  for (const endpoint of endpoints) {
    const supported = endpoint.models.find(
      (model) =>
        model.capabilities.imageInput === "supported" &&
        !IMAGE_GEN_ONLY_MODEL_RE.test(model.modelId),
    );
    if (supported) return { endpoint, modelId: supported.modelId };
    if (!regexFallback) {
      const candidate = pickVisionModelForEndpoint(endpoint, "", true);
      if (candidate) regexFallback = { endpoint, modelId: candidate };
    }
  }
  return regexFallback;
}

async function runDirectModelVision(
  userId: string,
  repo: SqliteModelEndpointRepository,
  target: DirectModelTarget,
  dataUrl: string,
  userPrompt: string,
  deps: StyleAnalysisDeps,
): Promise<ParsedStyleFields> {
  if (dataUrl.length > MAX_DIRECT_MODEL_IMAGE_URL_CHARS) {
    throw new ImageStudioError(
      400,
      "style_image_too_large_for_vision",
      "Image payload is too large for Direct Model vision analysis; please use a smaller image",
    );
  }
  const adapter =
    deps.directModelAdapter ??
    (() => {
      const resolver = new VaultEndpointResolver({
        repository: repo,
        ...(deps.masterSecret ? { getMasterSecret: () => deps.masterSecret! } : {}),
        ...(deps.lookup ? { lookup: deps.lookup } : {}),
      });
      return new ModelProtocolAdapterRouter(
        repo,
        new OpenAICompatibleAdapter({ resolver }),
        new NativeProtocolModelAdapter({ resolver }),
      );
    })();

  let collected = "";
  try {
    for await (const event of adapter.streamChat({
      userId,
      endpointId: target.endpoint.id,
      modelId: target.modelId,
      messages: [
        { role: "system", content: STYLE_SYSTEM_PROMPT },
        {
          role: "user",
          content: [
            { type: "text", text: userPrompt },
            { type: "image", imageUrl: dataUrl },
          ],
        },
      ],
      temperature: 0.2,
      maxOutputTokens: 1200,
    })) {
      if (event.type === "text_delta") {
        collected += event.text;
      } else if (event.type === "error") {
        throw new ImageStudioError(
          502,
          "vision_provider_failed",
          `Vision model request failed (${event.code})`,
        );
      }
    }
  } catch (error) {
    if (error instanceof ImageStudioError) throw error;
    const msg = error instanceof Error ? error.message : "Vision model request failed";
    throw new ImageStudioError(502, "vision_provider_failed", redactSecret(msg, ""));
  }

  return parseStyleAnalysisJson(collected);
}

async function runGeminiVisionFallback(
  baseUrl: string,
  model: string,
  apiKey: string,
  mime: string,
  base64: string,
  userPrompt: string,
  fetchImpl: typeof fetch,
): Promise<ParsedStyleFields> {
  const endpoint = `${baseUrl.replace(/\/+$/, "")}/models/${encodeURIComponent(model)}:generateContent`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey.trim()) headers["x-goog-api-key"] = apiKey.trim();
  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({
      contents: [
        {
          parts: [
            { inlineData: { mimeType: mime, data: base64 } },
            { text: `${STYLE_SYSTEM_PROMPT}\n\n${userPrompt}` },
          ],
        },
      ],
      generationConfig: { temperature: 0.2 },
    }),
    signal: AbortSignal.timeout(IMAGE_STUDIO_REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new ImageStudioError(
      502,
      "vision_provider_failed",
      `Vision provider returned HTTP ${response.status}${detail ? `: ${redactSecret(detail, apiKey).slice(0, 320)}` : ""}`,
    );
  }
  const payload = (await response.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: unknown }> } }>;
  };
  const parts = payload.candidates?.[0]?.content?.parts ?? [];
  const text = parts
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .join("")
    .trim();
  return parseStyleAnalysisJson(text);
}

async function runOpenAiVisionFallback(
  baseUrl: string,
  model: string,
  apiKey: string,
  dataUrl: string,
  userPrompt: string,
  fetchImpl: typeof fetch,
): Promise<ParsedStyleFields> {
  const endpoint = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey.trim()) headers.Authorization = `Bearer ${apiKey.trim()}`;
  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      temperature: 0.2,
      max_tokens: 1200,
      messages: [
        { role: "system", content: STYLE_SYSTEM_PROMPT },
        {
          role: "user",
          content: [
            { type: "text", text: userPrompt },
            { type: "image_url", image_url: { url: dataUrl } },
          ],
        },
      ],
    }),
    signal: AbortSignal.timeout(IMAGE_STUDIO_REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new ImageStudioError(
      502,
      "vision_provider_failed",
      `Vision provider returned HTTP ${response.status}${detail ? `: ${redactSecret(detail, apiKey).slice(0, 320)}` : ""}`,
    );
  }
  const payload = (await response.json()) as {
    choices?: Array<{
      message?: { content?: unknown };
    }>;
  };
  const rawContent = payload.choices?.[0]?.message?.content;
  const text =
    typeof rawContent === "string"
      ? rawContent
      : Array.isArray(rawContent)
        ? rawContent
            .map((part) =>
              part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
                ? (part as { text: string }).text
                : "",
            )
            .join("")
        : "";
  return parseStyleAnalysisJson(text);
}

/**
 * Analyzes an input image and returns subject-agnostic transferable visual style
 * attributes using Direct Model vision endpoints first, then Image Studio credentials.
 */
export async function analyzeImageStyle(
  userId: string,
  input: unknown,
  deps: StyleAnalysisDeps = {},
): Promise<ImageStudioStyleAnalysisResult> {
  const obj = (input && typeof input === "object" ? input : {}) as Partial<ImageStudioStyleAnalysisInput>;
  if (!obj.image || typeof obj.image !== "object") {
    throw new ImageStudioError(400, "style_image_required", "Reference image is required");
  }
  const [image] = parseReferenceImages([obj.image]);
  if (!image) {
    throw new ImageStudioError(400, "style_image_required", "Reference image is required");
  }
  if (obj.provider !== undefined && !isImageStudioProviderId(obj.provider)) {
    throw new ImageStudioError(400, "invalid_provider", "Unsupported image provider");
  }
  const requestedProvider = obj.provider;
  const explicitEndpointId = cleanSingleLineOpt(obj.endpointId, 160);
  const requestedModel = cleanSingleLineOpt(obj.model, 160);
  const userPrompt = buildStyleUserPrompt(obj.locale);
  const base64 = image.bytes.toString("base64");
  const dataUrl = `data:${image.mime};base64,${base64}`;

  const stored = getImageStudioSettingsRow(userId);
  const database = deps.database ?? coreDb;
  ensureModelGatewaySchema(database);
  const repo = new SqliteModelEndpointRepository(database);

  // (a) Linked / explicit / available vision-capable Direct Model endpoint
  const directTarget = resolveDirectModelTarget(
    repo,
    userId,
    stored,
    explicitEndpointId,
    requestedModel,
    requestedProvider,
  );
  if (directTarget && (explicitEndpointId || dataUrl.length <= MAX_DIRECT_MODEL_IMAGE_URL_CHARS)) {
    const parsed = await runDirectModelVision(
      userId,
      repo,
      directTarget,
      dataUrl,
      userPrompt,
      deps,
    );
    return {
      ...parsed,
      source: {
        kind: "direct-model",
        provider: directTarget.endpoint.protocol,
        model: directTarget.modelId,
        endpointId: directTarget.endpoint.id,
      },
    };
  }

  // (b) Fallback to Image Studio stored provider credentials
  const fallbackOrder = Array.from(
    new Set<ImageStudioProviderId>([
      ...(requestedProvider ? [requestedProvider] : []),
      stored.activeProvider,
      "gemini-generate",
      "openai-compatible",
      "gemini-imagen",
    ]),
  );
  const fetchImpl = deps.fetchImpl ?? fetch;

  for (const providerId of fallbackOrder) {
    const cfg = stored.providers[providerId];
    if (!cfg) continue;
    let effectiveBaseUrl = cfg.apiBaseUrl;
    let apiKey = "";
    if (cfg.providerAccountId?.trim()) {
      try {
        const resolved = resolveRelayStationCredential(cfg.providerAccountId.trim(), {
          userId,
          requiredScope: "image",
          ...(deps.dataDir ? { dataDir: deps.dataDir } : {}),
          ...(deps.masterSecret ? { masterSecret: deps.masterSecret } : {}),
        });
        effectiveBaseUrl = adaptStationBaseUrlForProtocol(resolved.station.baseUrl, providerId);
        apiKey = resolved.apiKey;
      } catch {
        continue;
      }
    } else {
      try {
        apiKey = decryptImageStudioApiKey(cfg.apiKeyEnc, deps.masterSecret);
      } catch {
        continue;
      }
    }
    let parsedBase: URL;
    try {
      parsedBase = new URL(effectiveBaseUrl);
    } catch {
      continue;
    }
    if (!apiKey.trim() && !isLoopbackHostname(parsedBase.hostname)) {
      continue;
    }
    try {
      if (providerId === "gemini-generate" || providerId === "gemini-imagen") {
        const model =
          requestedModel && !IMAGE_GEN_ONLY_MODEL_RE.test(requestedModel)
            ? requestedModel
            : providerId === "gemini-generate" && cfg.model && !IMAGE_GEN_ONLY_MODEL_RE.test(cfg.model)
              ? cfg.model
              : "gemini-2.0-flash";
        const parsed = await runGeminiVisionFallback(
          effectiveBaseUrl,
          model,
          apiKey,
          image.mime,
          base64,
          userPrompt,
          fetchImpl,
        );
        return {
          ...parsed,
          source: { kind: "image-provider", provider: providerId, model },
        };
      }
      const model =
        requestedModel && !IMAGE_GEN_ONLY_MODEL_RE.test(requestedModel)
          ? requestedModel
          : cfg.model && !IMAGE_GEN_ONLY_MODEL_RE.test(cfg.model)
            ? cfg.model
            : "gpt-4o-mini";
      const parsed = await runOpenAiVisionFallback(
        effectiveBaseUrl,
        model,
        apiKey,
        dataUrl,
        userPrompt,
        fetchImpl,
      );
      return {
        ...parsed,
        source: { kind: "image-provider", provider: providerId, model },
      };
    } catch (error) {
      if (error instanceof ImageStudioError) throw error;
      const msg = error instanceof Error ? error.message : "Vision provider request failed";
      throw new ImageStudioError(502, "vision_provider_failed", redactSecret(msg, apiKey));
    }
  }

  throw new ImageStudioError(
    400,
    "vision_model_not_configured",
    "No vision-capable Direct Model or Image Studio API key is configured for style analysis",
  );
}
