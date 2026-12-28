import {
  csrfAuthHeaders,
  fetchCsrfToken,
  fetchHubStream,
  hubUrl,
  parseApiError,
  request,
} from './core';

export type MeetingProviderId =
  | 'deepgram'
  | 'openai-diarize'
  | 'gemini-audio'
  | 'local-cli';

export type MeetingStatus =
  | 'draft'
  | 'uploading'
  | 'ready'
  | 'transcribing'
  | 'transcribed'
  | 'analyzed'
  | 'error';

export type MeetingSourceKind = 'upload' | 'mic';
export type MeetingActionPriority = 'high' | 'medium' | 'low';

export interface MeetingProviderSettingsPublic {
  provider: MeetingProviderId;
  apiBaseUrl: string;
  model: string;
  apiKeyConfigured: boolean;
  apiKeyHint: string | null;
  providerAccountId?: string | null;
}

export interface MeetingsSettingsPublic {
  activeProvider: MeetingProviderId;
  language: string;
  providers: Record<MeetingProviderId, MeetingProviderSettingsPublic>;
  localCliPath: string;
  localModelPath: string;
  autoDownloadDisabled: true;
  updatedAt: number | null;
}

export interface MeetingsSettingsUpdateInput {
  activeProvider?: MeetingProviderId;
  language?: string;
  localCliPath?: string;
  localModelPath?: string;
  providers?: Partial<
    Record<
      MeetingProviderId,
      {
        apiBaseUrl?: string;
        model?: string;
        apiKey?: string;
        clearApiKey?: boolean;
        providerAccountId?: string | null;
      }
    >
  >;
}

export interface MeetingSpeaker {
  id: string;
  label: string;
  colorIndex: number;
}

export interface MeetingSegment {
  id: string;
  seq: number;
  speakerId: string;
  startMs: number;
  endMs: number;
  text: string;
  confidence: number | null;
}

export interface MeetingSpeakerStat {
  speakerId: string;
  label: string;
  segmentCount: number;
  durationMs: number;
  charCount: number;
  sharePercent: number;
}

export interface MeetingDecision {
  id: string;
  text: string;
  speakerId: string | null;
  timestampMs: number;
}

export interface MeetingActionItem {
  id: string;
  title: string;
  detail: string;
  ownerSpeakerId: string | null;
  ownerLabel: string | null;
  timestampMs: number;
  priority: MeetingActionPriority;
}

export interface MeetingAnalysis {
  summary: string;
  topics: string[];
  speakerStats: MeetingSpeakerStat[];
  decisions: MeetingDecision[];
  actionItems: MeetingActionItem[];
  analyzedAt: number;
}

export interface MeetingUploadStatusPublic {
  uploadId: string;
  meetingId: string;
  filename: string;
  mimeType: string;
  totalBytes: number;
  chunkSizeBytes: number;
  totalChunks: number;
  bytesReceived: number;
  receivedChunks: number[];
  missingChunks: number[];
  status: 'active' | 'completed' | 'aborted';
}

export interface MeetingSummaryPublic {
  id: string;
  title: string;
  status: MeetingStatus;
  sourceKind: MeetingSourceKind;
  consentAcknowledged: boolean;
  consentAcknowledgedAt: number | null;
  consentNote: string;
  mimeType: string | null;
  filename: string | null;
  audioBytes: number;
  audioSha256: string | null;
  hasAudio: boolean;
  audioUrl: string | null;
  durationMs: number;
  language: string;
  provider: MeetingProviderId | null;
  errorCode: string | null;
  errorMessage: string | null;
  speakerCount: number;
  segmentCount: number;
  hasAnalysis: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface MeetingDetailPublic extends MeetingSummaryPublic {
  speakers: MeetingSpeaker[];
  segments: MeetingSegment[];
  analysis: MeetingAnalysis | null;
  activeUpload: MeetingUploadStatusPublic | null;
}

export interface MeetingByoProbeResult {
  detectedCliPath: string | null;
  availableBinaries: string[];
  modelPath: string;
  modelExists: boolean;
  canRunOffline: boolean;
  autoDownloadDisabled: true;
  note: string;
}

export interface MeetingPromoteToPlanPayload {
  operationId: string;
  projectId: string | null;
  mode: 'inbox' | 'new';
  title: string;
  snapshot: string;
  source: {
    kind: 'meeting';
    meetingId: string;
    actionItemId: string;
    speakerLabel: string | null;
    timestampMs: number;
    confirmedAt: string;
  };
  intakeEndpoint: string | null;
}

export const DEFAULT_MEETING_CHUNK_SIZE = 4 * 1024 * 1024;

export function meetingAudioUrl(meetingId: string): string {
  return hubUrl(`/meetings/${encodeURIComponent(meetingId)}/audio`);
}

async function sha256Hex(buffer: ArrayBuffer): Promise<string | null> {
  if (!globalThis.crypto?.subtle) return null;
  const digest = await globalThis.crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function putChunkStream(
  path: string,
  body: Blob,
  chunkSha256: string | null,
  signal?: AbortSignal,
  retried = false,
): Promise<{ upload: MeetingUploadStatusPublic }> {
  const headers = new Headers({
    Accept: 'application/json',
    'Content-Type': 'application/octet-stream',
  });
  if (chunkSha256) headers.set('X-Chunk-Sha256', chunkSha256);
  const csrf = csrfAuthHeaders();
  if (csrf) {
    for (const [k, v] of Object.entries(csrf)) headers.set(k, v);
  }
  const response = await fetchHubStream(path, {
    method: 'PUT',
    headers,
    body,
    signal,
  });
  if (!response.ok) {
    const error = await parseApiError(response);
    if (
      response.status === 403 &&
      (error.payload?.code === 'csrf_token_invalid' || error.code === 'forbidden') &&
      !retried
    ) {
      await fetchCsrfToken();
      return putChunkStream(path, body, chunkSha256, signal, true);
    }
    throw error;
  }
  return (await response.json()) as { upload: MeetingUploadStatusPublic };
}

export interface ChunkedUploadProgress {
  uploadId: string;
  chunkIndex: number;
  chunksDone: number;
  totalChunks: number;
  bytesDone: number;
  totalBytes: number;
}

export async function uploadMeetingFileChunked(
  meetingId: string,
  file: Blob & { name?: string },
  options: {
    filename?: string;
    mimeType?: string;
    chunkSizeBytes?: number;
    signal?: AbortSignal;
    onProgress?: (progress: ChunkedUploadProgress) => void;
    onUploadStarted?: (uploadId: string) => void;
  } = {},
): Promise<MeetingDetailPublic> {
  const chunkSizeBytes = Math.max(
    1,
    Math.min(options.chunkSizeBytes ?? DEFAULT_MEETING_CHUNK_SIZE, 8 * 1024 * 1024),
  );
  const mimeType = (options.mimeType || file.type || 'audio/webm').split(';')[0]!.trim();
  const filename = options.filename || file.name || 'meeting-audio.webm';
  const totalBytes = file.size;

  const initRes = await meetingsApi.initUpload(meetingId, {
    filename,
    mimeType,
    totalBytes,
    chunkSizeBytes,
  });
  const uploadId = initRes.upload.uploadId;
  const totalChunks = initRes.upload.totalChunks;
  options.onUploadStarted?.(uploadId);

  let bytesDone = 0;
  for (let index = 0; index < totalChunks; index += 1) {
    if (options.signal?.aborted) {
      throw new DOMException('Upload aborted', 'AbortError');
    }
    const start = index * initRes.upload.chunkSizeBytes;
    const end = Math.min(start + initRes.upload.chunkSizeBytes, totalBytes);
    const slice = file.slice(start, end);
    const chunkBuf = await slice.arrayBuffer();
    const digest = await sha256Hex(chunkBuf);
    await putChunkStream(
      `/meetings/${encodeURIComponent(meetingId)}/upload/${encodeURIComponent(uploadId)}/chunks/${index}`,
      slice,
      digest,
      options.signal,
    );
    bytesDone += end - start;
    options.onProgress?.({
      uploadId,
      chunkIndex: index,
      chunksDone: index + 1,
      totalChunks,
      bytesDone,
      totalBytes,
    });
  }

  const completed = await meetingsApi.completeUpload(meetingId, uploadId);
  return completed.meeting;
}

export const meetingsApi = {
  getSettings: (): Promise<{ settings: MeetingsSettingsPublic }> =>
    request('/meetings/settings'),

  updateSettings: (
    input: MeetingsSettingsUpdateInput,
  ): Promise<{ settings: MeetingsSettingsPublic }> =>
    request('/meetings/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }),

  probeLocal: (params?: {
    cliPath?: string;
    modelPath?: string;
  }): Promise<{ probe: MeetingByoProbeResult }> => {
    const query = new URLSearchParams();
    if (params?.cliPath) query.set('cliPath', params.cliPath);
    if (params?.modelPath) query.set('modelPath', params.modelPath);
    const qs = query.toString();
    return request(`/meetings/probe-local${qs ? `?${qs}` : ''}`);
  },

  list: (): Promise<{ meetings: MeetingSummaryPublic[] }> => request('/meetings'),

  create: (input: {
    title: string;
    sourceKind?: MeetingSourceKind;
    language?: string;
    consentAcknowledged?: boolean;
    consentNote?: string;
  }): Promise<{ meeting: MeetingDetailPublic }> =>
    request('/meetings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }),

  get: (id: string): Promise<{ meeting: MeetingDetailPublic }> =>
    request(`/meetings/${encodeURIComponent(id)}`),

  update: (
    id: string,
    patch: {
      title?: string;
      language?: string;
      consentAcknowledged?: boolean;
      consentNote?: string;
    },
  ): Promise<{ meeting: MeetingDetailPublic }> =>
    request(`/meetings/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }),

  initUpload: (
    meetingId: string,
    input: {
      filename: string;
      mimeType: string;
      totalBytes: number;
      chunkSizeBytes?: number;
      expectedSha256?: string;
    },
  ): Promise<{ upload: MeetingUploadStatusPublic }> =>
    request(`/meetings/${encodeURIComponent(meetingId)}/upload/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }),

  completeUpload: (
    meetingId: string,
    uploadId: string,
  ): Promise<{ meeting: MeetingDetailPublic }> =>
    request(
      `/meetings/${encodeURIComponent(meetingId)}/upload/${encodeURIComponent(uploadId)}/complete`,
      { method: 'POST' },
    ),

  abortUpload: (meetingId: string, uploadId: string): Promise<{ ok: true }> =>
    request(
      `/meetings/${encodeURIComponent(meetingId)}/upload/${encodeURIComponent(uploadId)}`,
      { method: 'DELETE' },
    ),

  transcribe: (
    meetingId: string,
    options?: { provider?: MeetingProviderId; language?: string },
  ): Promise<{ meeting: MeetingDetailPublic }> =>
    request(`/meetings/${encodeURIComponent(meetingId)}/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(options ?? {}),
    }),

  renameSpeaker: (
    meetingId: string,
    speakerId: string,
    label: string,
  ): Promise<{ meeting: MeetingDetailPublic }> =>
    request(
      `/meetings/${encodeURIComponent(meetingId)}/speakers/${encodeURIComponent(speakerId)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label }),
      },
    ),

  analyze: (meetingId: string): Promise<{ meeting: MeetingDetailPublic }> =>
    request(`/meetings/${encodeURIComponent(meetingId)}/analyze`, {
      method: 'POST',
    }),

  exportMarkdown: (meetingId: string): Promise<{ filename: string; markdown: string }> =>
    request(`/meetings/${encodeURIComponent(meetingId)}/export/markdown`),

  promoteToPlan: (
    meetingId: string,
    input: {
      actionItemId: string;
      confirmed: true;
      projectId?: string | null;
      mode?: 'inbox' | 'new';
    },
  ): Promise<{ payload: MeetingPromoteToPlanPayload }> =>
    request(`/meetings/${encodeURIComponent(meetingId)}/promote-to-plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }),

  hardDelete: (
    meetingId: string,
  ): Promise<{ ok: true; id: string; bytesFreed: number; diskRemoved: true }> =>
    request(`/meetings/${encodeURIComponent(meetingId)}`, {
      method: 'DELETE',
    }),
};
