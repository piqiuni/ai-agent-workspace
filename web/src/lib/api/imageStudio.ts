import { request } from './core';
import {
  ApiError,
  csrfAuthHeaders,
  fetchCsrfToken,
  fetchHubStream,
  parseApiError,
} from './core';
import type {
  ImageStudioArchiveDownload,
  ImageStudioDiscoverModelsRequest,
  ImageStudioDiscoverModelsResponse,
  ImageStudioGenerateRequest,
  ImageStudioGenerateResponse,
  ImageStudioListResponse,
  ImageStudioProtocolTestRequest,
  ImageStudioProtocolTestResponse,
  ImageStudioSafeModelEndpoint,
  ImageStudioSettingsPublic,
  ImageStudioSettingsUpdateRequest,
  ImageStudioStyleAnalysisRequest,
  ImageStudioStyleAnalysisResult,
} from './types/imageStudio';

export const imageStudioApi = {
  imageStudioSettings: (): Promise<{
    settings: ImageStudioSettingsPublic;
    modelEndpoints?: ImageStudioSafeModelEndpoint[];
  }> => request('/image-studio/settings'),

  updateImageStudioSettings: (
    body: ImageStudioSettingsUpdateRequest,
  ): Promise<{ settings: ImageStudioSettingsPublic }> =>
    request('/image-studio/settings', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),

  generateImages: (
    body: ImageStudioGenerateRequest,
  ): Promise<ImageStudioGenerateResponse> =>
    request('/image-studio/generate', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  analyzeImageStyle: (
    body: ImageStudioStyleAnalysisRequest,
  ): Promise<ImageStudioStyleAnalysisResult> =>
    request('/image-studio/analyze-style', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  discoverImageStudioModels: (
    body: ImageStudioDiscoverModelsRequest,
  ): Promise<ImageStudioDiscoverModelsResponse> =>
    request('/image-studio/discover-models', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  testImageStudioProtocol: (
    body: ImageStudioProtocolTestRequest,
  ): Promise<ImageStudioProtocolTestResponse> =>
    request('/image-studio/test-protocol', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  listGeneratedImages: (params?: {
    limit?: number;
    offset?: number;
    search?: string;
    category?: string;
  }): Promise<ImageStudioListResponse> => {
    const query = new URLSearchParams();
    if (params?.limit !== undefined) query.set('limit', String(params.limit));
    if (params?.offset !== undefined) query.set('offset', String(params.offset));
    if (params?.search?.trim()) query.set('search', params.search.trim());
    if (params?.category?.trim()) query.set('category', params.category.trim());
    const qs = query.toString();
    return request(`/image-studio/items${qs ? `?${qs}` : ''}`);
  },

  downloadGeneratedImagesArchive: async (
    ids: string[],
    options: {
      signal?: AbortSignal;
      timeoutMs?: number;
      onProgress?: (loadedBytes: number, totalBytes: number) => void;
    } = {},
  ): Promise<ImageStudioArchiveDownload> => {
    const timeoutMs = options.timeoutMs ?? 60_000;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const abortFromCaller = () => controller.abort();
    if (options.signal?.aborted) controller.abort();
    else options.signal?.addEventListener('abort', abortFromCaller, { once: true });

    const send = async (retried = false): Promise<Response> => {
      const headers = new Headers({
        Accept: 'application/zip',
        'Content-Type': 'application/json',
      });
      const csrf = csrfAuthHeaders();
      if (csrf) {
        for (const [key, value] of Object.entries(csrf)) headers.set(key, value);
      }
      const response = await fetchHubStream('/image-studio/items/archive', {
        method: 'POST',
        headers,
        body: JSON.stringify({ ids }),
        signal: controller.signal,
      });
      if (!response.ok) {
        const error = await parseApiError(response);
        if (
          response.status === 403 &&
          (error.payload?.code === 'csrf_token_invalid' || error.code === 'forbidden') &&
          !retried
        ) {
          await fetchCsrfToken();
          return send(true);
        }
        throw error;
      }
      return response;
    };

    try {
      const response = await send();
      const totalHeader = Number(response.headers.get('content-length') ?? '');
      const totalBytes = Number.isFinite(totalHeader) && totalHeader > 0 ? totalHeader : 0;
      options.onProgress?.(0, totalBytes);
      const reader = response.body?.getReader();
      let bytes = 0;
      const chunks: BlobPart[] = [];
      if (reader) {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          bytes += part.value.byteLength;
          chunks.push(part.value as unknown as BlobPart);
          options.onProgress?.(bytes, totalBytes || bytes);
        }
      } else {
        const buffer = await response.arrayBuffer();
        bytes = buffer.byteLength;
        chunks.push(buffer);
        options.onProgress?.(bytes, totalBytes || bytes);
      }

      const disposition = response.headers.get('content-disposition') ?? '';
      const match = disposition.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i);
      const rawFilename = match?.[1]
        ? (() => {
            try {
              return decodeURIComponent(match[1]);
            } catch {
              return match[1];
            }
          })()
        : '';
      const filename =
        rawFilename.replace(/[\u0000-\u001f\u007f/\\]+/g, '_').slice(0, 120) ||
        `image-studio-${ids.length}-images.zip`;
      return {
        blob: new Blob(chunks, { type: 'application/zip' }),
        filename,
        bytes,
      };
    } catch (cause) {
      if (timedOut) {
        throw new ApiError(504, `Image archive download timed out after ${timeoutMs}ms`);
      }
      throw cause;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abortFromCaller);
    }
  },

  deleteGeneratedImage: (id: string): Promise<{ ok: boolean }> =>
    request(`/image-studio/items/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
};
