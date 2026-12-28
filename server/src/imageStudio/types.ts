export type ImageStudioProviderId =
  | "openai-compatible"
  | "gemini-imagen"
  | "gemini-generate";

export const IMAGE_STUDIO_PROVIDERS: readonly ImageStudioProviderId[] = Object.freeze([
  "openai-compatible",
  "gemini-imagen",
  "gemini-generate",
]);

export type ImageStudioResponseFormat = "b64_json" | "url";

export type ImageStudioQuality =
  | "auto"
  | "standard"
  | "hd"
  | "low"
  | "medium"
  | "high";

export type ImageStudioStyle = "vivid" | "natural" | "";

export type ImageStudioExtraValue = string | number | boolean | null;

export type ImageStudioExtraParams = Record<string, ImageStudioExtraValue>;

export interface ImageStudioDefaults {
  model: string;
  size: string;
  aspectRatio: string;
  quality: ImageStudioQuality;
  style: ImageStudioStyle;
  n: number;
  responseFormat: ImageStudioResponseFormat;
  steps: number | null;
  guidanceScale: number | null;
}

export interface ImageStudioProviderSettingsPublic {
  provider: ImageStudioProviderId;
  apiBaseUrl: string;
  model: string;
  apiKeyConfigured: boolean;
  apiKeyHint: string | null;
  modelEndpointId?: string | null;
  providerAccountId?: string | null;
}

export interface ImageStudioSettingsPublic {
  activeProvider: ImageStudioProviderId;
  providers: Record<ImageStudioProviderId, ImageStudioProviderSettingsPublic>;
  defaults: ImageStudioDefaults;
  updatedAt: number | null;
}

export interface ImageStudioProviderSettingsStored {
  apiBaseUrl: string;
  model: string;
  apiKeyEnc: string | null;
  apiKeyHint: string | null;
  modelEndpointId?: string | null;
  providerAccountId?: string | null;
}

export interface ImageStudioSettingsStored {
  activeProvider: ImageStudioProviderId;
  providers: Record<ImageStudioProviderId, ImageStudioProviderSettingsStored>;
  defaults: ImageStudioDefaults;
  updatedAt: number | null;
}

export interface ImageStudioSettingsUpdateInput {
  activeProvider?: ImageStudioProviderId;
  provider?: ImageStudioProviderId;
  apiBaseUrl?: string;
  model?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  modelEndpointId?: string | null;
  providerAccountId?: string | null;
  providers?: Partial<
    Record<
      ImageStudioProviderId,
      {
        apiBaseUrl?: string;
        model?: string;
        apiKey?: string;
        clearApiKey?: boolean;
        modelEndpointId?: string | null;
        providerAccountId?: string | null;
      }
    >
  >;
  defaults?: Partial<ImageStudioDefaults>;
}

export interface ImageStudioReferenceImageInput {
  dataUrl: string;
  name?: string;
}

export interface ImageStudioNormalizedReferenceImage {
  mime: string;
  bytes: Buffer;
  ext: string;
  name?: string;
}

export interface ImageStudioGenerateInput {
  provider?: ImageStudioProviderId;
  apiBaseUrl?: string;
  model?: string;
  prompt: string;
  negativePrompt?: string;
  category?: string;
  size?: string;
  aspectRatio?: string;
  quality?: ImageStudioQuality;
  style?: string;
  n?: number;
  seed?: number | null;
  responseFormat?: ImageStudioResponseFormat;
  steps?: number | null;
  guidanceScale?: number | null;
  extraParams?: Record<string, unknown>;
  referenceImages?: ImageStudioReferenceImageInput[];
}

export interface ImageStudioNormalizedParams {
  provider: ImageStudioProviderId;
  apiBaseUrl: string;
  model: string;
  prompt: string;
  negativePrompt: string;
  category: string;
  size: string;
  aspectRatio: string;
  quality: ImageStudioQuality;
  style: string;
  n: number;
  seed: number | null;
  responseFormat: ImageStudioResponseFormat;
  steps: number | null;
  guidanceScale: number | null;
  extraParams: ImageStudioExtraParams;
  referenceImages: ImageStudioNormalizedReferenceImage[];
}

export interface ImageStudioItemPublic {
  id: string;
  batchId: string;
  provider: ImageStudioProviderId;
  model: string;
  prompt: string;
  negativePrompt: string;
  revisedPrompt: string | null;
  params: {
    category: string;
    size: string;
    aspectRatio: string;
    quality: ImageStudioQuality;
    style: string;
    n: number;
    seed: number | null;
    responseFormat: ImageStudioResponseFormat;
    steps: number | null;
    guidanceScale: number | null;
    extraParams: ImageStudioExtraParams;
    referenceImageCount?: number;
  };
  filename: string;
  mime: string;
  bytes: number;
  width: number | null;
  height: number | null;
  url: string;
  downloadUrl: string;
  createdAt: number;
}

export interface ImageStudioListResponse {
  items: ImageStudioItemPublic[];
  total: number;
  searchTotal: number;
  limit: number;
  offset: number;
  categories: ImageStudioCategorySummary[];
}

export interface ImageStudioCategorySummary {
  category: string;
  count: number;
}

export const IMAGE_STUDIO_DEFAULT_BASE_URLS: Readonly<Record<ImageStudioProviderId, string>> =
  Object.freeze({
    "openai-compatible": "https://api.openai.com/v1",
    "gemini-imagen": "https://generativelanguage.googleapis.com/v1beta",
    "gemini-generate": "https://generativelanguage.googleapis.com/v1beta",
  });

export const IMAGE_STUDIO_DEFAULT_MODELS: Readonly<Record<ImageStudioProviderId, string>> =
  Object.freeze({
    "openai-compatible": "gpt-image-1",
    "gemini-imagen": "imagen-3.0-generate-002",
    "gemini-generate": "gemini-2.0-flash-exp-image-generation",
  });

export const IMAGE_STUDIO_DEFAULT_PARAMS: Readonly<ImageStudioDefaults> = Object.freeze({
  model: "gpt-image-1",
  size: "1024x1024",
  aspectRatio: "1:1",
  quality: "auto",
  style: "",
  n: 1,
  responseFormat: "b64_json",
  steps: null,
  guidanceScale: null,
});

export const IMAGE_STUDIO_MAX_PROMPT_CHARS = 4000;
export const IMAGE_STUDIO_MAX_NEGATIVE_PROMPT_CHARS = 2000;
export const IMAGE_STUDIO_MAX_STYLE_PROMPT_CHARS = 2000;
export const IMAGE_STUDIO_MAX_CATEGORY_CHARS = 64;
export const IMAGE_STUDIO_MAX_COUNT = 4;
export const IMAGE_STUDIO_MAX_REF_IMAGES = 4;
export const IMAGE_STUDIO_MAX_REF_TOTAL_BYTES = 4 * 1024 * 1024;
export const IMAGE_STUDIO_MAX_IMAGE_BYTES = 25 * 1024 * 1024;
export const IMAGE_STUDIO_REQUEST_TIMEOUT_MS = 60_000;
export const IMAGE_STUDIO_MAX_REDIRECTS = 3;

export type ImageStudioSuggestedStylePreset = "vivid" | "natural" | "";

export interface ImageStudioStyleAnalysisInput {
  image: ImageStudioReferenceImageInput;
  endpointId?: string | null;
  model?: string | null;
  provider?: ImageStudioProviderId;
  locale?: string;
}

export interface ImageStudioStyleAnalysisSource {
  kind: "direct-model" | "image-provider";
  provider: string;
  model: string;
  endpointId?: string;
}

export interface ImageStudioStyleAnalysisResult {
  styleName: string;
  summary: string;
  medium: string;
  palette: string;
  lighting: string;
  composition: string;
  texture: string;
  stylePrompt: string;
  negativePrompt: string;
  suggestedStylePreset: ImageStudioSuggestedStylePreset;
  source: ImageStudioStyleAnalysisSource;
}

export const IMAGE_STUDIO_ALLOWED_EXTRA_KEYS = new Set<string>([
  "background",
  "output_format",
  "output_compression",
  "moderation",
  "user",
  "cfg_scale",
  "sampler",
  "scheduler",
  "enhance_prompt",
  "person_generation",
  "safety_filter_level",
  "add_watermark",
  "language",
]);

export class ImageStudioError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ImageStudioError";
  }
}

export function isImageStudioProviderId(value: unknown): value is ImageStudioProviderId {
  return (
    value === "openai-compatible" ||
    value === "gemini-imagen" ||
    value === "gemini-generate"
  );
}

export type ImageStudioProtocolConfidence = "high" | "medium" | "low";

export interface ImageStudioDiscoveredModel {
  id: string;
  isImageModel: boolean;
  supportedGenerationMethods?: string[];
  ownedBy?: string | null;
}

export interface ImageStudioProtocolRecommendation {
  protocol: ImageStudioProviderId;
  confidence: ImageStudioProtocolConfidence;
  reason: string;
}

export interface ImageStudioDiscoverModelsInput {
  providerAccountId?: string | null;
  modelEndpointId?: string | null;
  provider?: ImageStudioProviderId;
  apiBaseUrl?: string;
  apiKey?: string;
  model?: string;
}

export interface ImageStudioDiscoverModelsResult {
  ok: boolean;
  models: ImageStudioDiscoveredModel[];
  imageModels: string[];
  recommendation: ImageStudioProtocolRecommendation;
  source: "gemini" | "openai" | "cache" | "none";
  fromCache: boolean;
  baseUrl: string;
  errorCode?: string | null;
  error?: string | null;
}

export type ImageStudioProtocolTestErrorCode =
  | "ok"
  | "empty_image_response"
  | "auth_failed"
  | "quota_exceeded"
  | "rate_limited"
  | "model_not_found"
  | "protocol_mismatch"
  | "invalid_parameters"
  | "timeout"
  | "network_unreachable"
  | "unsafe_base_url"
  | "loopback_required"
  | "scope_not_permitted"
  | "provider_account_not_found"
  | "missing_api_key"
  | "upstream_error";

export interface ImageStudioProtocolTestInput {
  providerAccountId?: string | null;
  modelEndpointId?: string | null;
  provider?: ImageStudioProviderId;
  apiBaseUrl?: string;
  apiKey?: string;
  model?: string;
}

export interface ImageStudioProtocolTestResult {
  ok: boolean;
  protocol: ImageStudioProviderId;
  model: string;
  testedAt: number;
  latencyMs: number;
  httpStatus: number | null;
  errorCode: ImageStudioProtocolTestErrorCode;
  message: string;
  suggestedProtocol: ImageStudioProviderId | null;
  detail: string | null;
}
