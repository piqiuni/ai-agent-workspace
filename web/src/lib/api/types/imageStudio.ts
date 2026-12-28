export type ImageStudioProviderId =
  | 'openai-compatible'
  | 'gemini-imagen'
  | 'gemini-generate';

export type ImageStudioResponseFormat = 'b64_json' | 'url';

export type ImageStudioQuality =
  | 'auto'
  | 'standard'
  | 'hd'
  | 'low'
  | 'medium'
  | 'high';

export type ImageStudioStyle = 'vivid' | 'natural' | '';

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

export interface ImageStudioSafeModelEndpoint {
  id: string;
  displayName: string;
  protocol: string;
  available: boolean;
  models: Array<{ modelId: string }>;
}

export interface ImageStudioReferenceImageInput {
  dataUrl: string;
  name?: string;
}

export interface ImageStudioSettingsPublic {
  activeProvider: ImageStudioProviderId;
  providers: Record<ImageStudioProviderId, ImageStudioProviderSettingsPublic>;
  defaults: ImageStudioDefaults;
  updatedAt: number | null;
}

export interface ImageStudioSettingsUpdateRequest {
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

export interface ImageStudioGenerateRequest {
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

export interface ImageStudioGenerateResponse {
  batchId: string;
  items: ImageStudioItemPublic[];
}

export interface ImageStudioArchiveDownload {
  blob: Blob;
  filename: string;
  bytes: number;
}

export type ImageStudioSuggestedStylePreset = 'vivid' | 'natural' | '';

export interface ImageStudioStyleAnalysisRequest {
  image: ImageStudioReferenceImageInput;
  endpointId?: string | null;
  model?: string | null;
  provider?: ImageStudioProviderId;
  locale?: string;
}

export interface ImageStudioStyleAnalysisSource {
  kind: 'direct-model' | 'image-provider';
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

export type ImageStudioProtocolConfidence = 'high' | 'medium' | 'low';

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

export interface ImageStudioDiscoverModelsRequest {
  providerAccountId?: string | null;
  modelEndpointId?: string | null;
  provider?: ImageStudioProviderId;
  apiBaseUrl?: string;
  apiKey?: string;
  model?: string;
}

export interface ImageStudioDiscoverModelsResponse {
  ok: boolean;
  models: ImageStudioDiscoveredModel[];
  imageModels: string[];
  recommendation: ImageStudioProtocolRecommendation;
  source: 'gemini' | 'openai' | 'cache' | 'none';
  fromCache: boolean;
  baseUrl: string;
  errorCode?: string | null;
  error?: string | null;
}

export type ImageStudioProtocolTestErrorCode =
  | 'ok'
  | 'empty_image_response'
  | 'auth_failed'
  | 'quota_exceeded'
  | 'rate_limited'
  | 'model_not_found'
  | 'protocol_mismatch'
  | 'invalid_parameters'
  | 'timeout'
  | 'network_unreachable'
  | 'unsafe_base_url'
  | 'loopback_required'
  | 'scope_not_permitted'
  | 'provider_account_not_found'
  | 'missing_api_key'
  | 'upstream_error';

export interface ImageStudioProtocolTestRequest {
  providerAccountId?: string | null;
  modelEndpointId?: string | null;
  provider?: ImageStudioProviderId;
  apiBaseUrl?: string;
  apiKey?: string;
  model?: string;
}

export interface ImageStudioProtocolTestResponse {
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
