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
  providers?: Partial<
    Record<
      ImageStudioProviderId,
      {
        apiBaseUrl?: string;
        model?: string;
        apiKey?: string;
        clearApiKey?: boolean;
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
