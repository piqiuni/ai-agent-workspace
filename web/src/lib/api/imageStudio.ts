import { request } from './core';
import type {
  ImageStudioGenerateRequest,
  ImageStudioGenerateResponse,
  ImageStudioListResponse,
  ImageStudioSettingsPublic,
  ImageStudioSettingsUpdateRequest,
} from './types/imageStudio';

export const imageStudioApi = {
  imageStudioSettings: (): Promise<{ settings: ImageStudioSettingsPublic }> =>
    request('/image-studio/settings'),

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

  listGeneratedImages: (params?: {
    limit?: number;
    offset?: number;
    search?: string;
  }): Promise<ImageStudioListResponse> => {
    const query = new URLSearchParams();
    if (params?.limit !== undefined) query.set('limit', String(params.limit));
    if (params?.offset !== undefined) query.set('offset', String(params.offset));
    if (params?.search?.trim()) query.set('search', params.search.trim());
    const qs = query.toString();
    return request(`/image-studio/items${qs ? `?${qs}` : ''}`);
  },

  deleteGeneratedImage: (id: string): Promise<{ ok: boolean }> =>
    request(`/image-studio/items/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
};
