export type VoiceBackend = 'api' | 'local-cli' | 'browser';

export interface VoiceSettingsPublic {
  enabled: boolean;
  backend: VoiceBackend;
  language: string;
  apiBaseUrl: string;
  apiModel: string;
  apiKeyConfigured: boolean;
  localCliPath: string;
  localModelPath: string;
  localExtraArgs: string;
}

export interface VoiceSettingsUpdateRequest {
  enabled?: boolean;
  backend?: VoiceBackend;
  language?: string;
  apiBaseUrl?: string;
  apiModel?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  localCliPath?: string;
  localModelPath?: string;
  localExtraArgs?: string;
}

export interface VoiceCliProbeResult {
  detectedCliPath: string | null;
  availableBinaries: string[];
  modelExists: boolean;
  modelPath: string;
  canRunOffline: boolean;
  autoDownloadDisabled: true;
}

export interface VoiceTranscribeRequest {
  audioBase64: string;
  mimeType?: string;
  language?: string;
}

export interface VoiceTranscribeResponse {
  text: string;
  backend: VoiceBackend;
  durationMs: number;
}
