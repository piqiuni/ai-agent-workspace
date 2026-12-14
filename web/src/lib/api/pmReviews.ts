import type { ReviewSummary } from '../../../../server/src/pm/reviews/summary';
import { jsonBody, request } from './core';

export interface ReviewInput { startDate: string; endDate: string; timeZone: string; notes?: string }
export interface ReviewPreview {
  previewId: string;
  previewDigest: string;
  path: string;
  content: string;
  notes: string;
  changed: boolean;
  expectedDigest: string | null;
  comparison: { before: string | null; after: string };
  summary: ReviewSummary;
}
const base = (projectId: string) => `/projects/${encodeURIComponent(projectId)}/pm/reviews`;
export const reviewApi = {
  preview: (projectId: string, input: ReviewInput): Promise<ReviewPreview> =>
    request(`${base(projectId)}/preview`, jsonBody(input)),
  save: (projectId: string, preview: ReviewPreview): Promise<{ saved: true; path: string; digest: string; changed: boolean }> =>
    request(`${base(projectId)}/save`, jsonBody({
      previewId: preview.previewId, previewDigest: preview.previewDigest, confirm: true,
    })),
};
