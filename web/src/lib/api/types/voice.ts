export type VoiceBackend = 'api' | 'local-cli' | 'browser';

export type VoiceTtsBackend = 'browser' | 'openai-compatible';

export type VoiceTtsFormat = 'mp3' | 'opus' | 'wav' | 'aac' | 'flac';

export interface VoiceSettingsPublic {
  enabled: boolean;
  backend: VoiceBackend;
  language: string;
  apiBaseUrl: string;
  apiModel: string;
  apiKeyConfigured: boolean;
  apiKeyHint?: string | null;
  providerAccountId?: string | null;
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
  providerAccountId?: string | null;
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

export interface VoiceDuplexSettingsPublic {
  enabled: boolean;
  autoSendEnabled: boolean;
  bargeInEnabled: boolean;
  vadSilenceMs: number;
  vadThreshold: number;
  maxTurnDurationSec: number;
  idleAutoStopSec: number;
  maxSessionDurationMin: number;
  maxTurnsPerSession: number;
  ttsEnabled: boolean;
  ttsBackend: VoiceTtsBackend;
  ttsApiBaseUrl: string;
  ttsAllowLoopbackEndpoint: boolean;
  ttsModel: string;
  ttsVoice: string;
  ttsFormat: VoiceTtsFormat;
  ttsSpeed: number;
  ttsFallbackToBrowser: boolean;
  ttsProviderAccountId?: string | null;
  ttsApiKeyConfigured: boolean;
  ttsApiKeyHint: string | null;
  voiceAutoApproveAllowed: false;
}

export interface VoiceDuplexSettingsUpdateRequest {
  enabled?: boolean;
  autoSendEnabled?: boolean;
  bargeInEnabled?: boolean;
  vadSilenceMs?: number;
  vadThreshold?: number;
  maxTurnDurationSec?: number;
  idleAutoStopSec?: number;
  maxSessionDurationMin?: number;
  maxTurnsPerSession?: number;
  ttsEnabled?: boolean;
  ttsBackend?: VoiceTtsBackend;
  ttsApiBaseUrl?: string;
  ttsAllowLoopbackEndpoint?: boolean;
  ttsModel?: string;
  ttsVoice?: string;
  ttsFormat?: VoiceTtsFormat;
  ttsSpeed?: number;
  ttsFallbackToBrowser?: boolean;
  ttsProviderAccountId?: string | null;
  ttsApiKey?: string;
  clearTtsApiKey?: boolean;
}

export interface VoiceTtsRequest {
  text: string;
  language?: string;
  voice?: string;
  speed?: number;
  format?: VoiceTtsFormat;
  backend?: VoiceTtsBackend;
}

export interface VoiceTtsResponse {
  mode: 'audio' | 'browser';
  backend: VoiceTtsBackend;
  text: string;
  language: string;
  voice: string;
  speed: number;
  audioBase64: string | null;
  mimeType: string | null;
  durationMs: number;
}
