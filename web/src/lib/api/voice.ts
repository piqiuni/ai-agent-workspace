import { request } from './core';
import type {
  VoiceCliProbeResult,
  VoiceSettingsPublic,
  VoiceSettingsUpdateRequest,
  VoiceTranscribeRequest,
  VoiceTranscribeResponse,
} from './types/voice';

export const voiceApi = {
  voiceSettings: (): Promise<{ settings: VoiceSettingsPublic }> =>
    request('/settings/voice'),

  updateVoiceSettings: (
    body: VoiceSettingsUpdateRequest,
  ): Promise<{ settings: VoiceSettingsPublic }> =>
    request('/settings/voice', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),

  probeVoiceCli: (params?: {
    localCliPath?: string;
    localModelPath?: string;
  }): Promise<{ probe: VoiceCliProbeResult }> => {
    const query = new URLSearchParams();
    if (params?.localCliPath) query.set('localCliPath', params.localCliPath);
    if (params?.localModelPath) query.set('localModelPath', params.localModelPath);
    const qs = query.toString();
    return request(`/voice/probe${qs ? `?${qs}` : ''}`);
  },

  transcribeVoice: (
    body: VoiceTranscribeRequest,
  ): Promise<VoiceTranscribeResponse> =>
    request('/voice/transcribe', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
};
