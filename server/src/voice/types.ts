export type VoiceTtsBackend = "browser" | "openai-compatible";

export type VoiceTtsFormat = "mp3" | "opus" | "wav" | "aac" | "flac";

export const VOICE_TTS_BACKENDS: readonly VoiceTtsBackend[] = Object.freeze([
  "browser",
  "openai-compatible",
]);

export const VOICE_TTS_FORMATS: readonly VoiceTtsFormat[] = Object.freeze([
  "mp3",
  "opus",
  "wav",
  "aac",
  "flac",
]);

export const VOICE_DUPLEX_SETTINGS_KEY = "voice_duplex_settings";
export const MAX_TTS_TEXT_CHARS = 2_000;
export const MAX_TTS_AUDIO_BYTES = 5 * 1024 * 1024;
export const TTS_TIMEOUT_MS = 20_000;

export const VOICE_DUPLEX_LIMITS = Object.freeze({
  vadSilenceMs: { min: 300, max: 5_000 },
  vadThreshold: { min: 0.01, max: 0.5 },
  maxTurnDurationSec: { min: 5, max: 180 },
  idleAutoStopSec: { min: 15, max: 600 },
  maxSessionDurationMin: { min: 1, max: 60 },
  maxTurnsPerSession: { min: 1, max: 100 },
  ttsSpeed: { min: 0.25, max: 4.0 },
});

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
  ttsProviderAccountId: string | null;
  ttsApiKeyConfigured: boolean;
  ttsApiKeyHint: string | null;
  /** Hard invariant: voice input may NEVER auto-approve writes, tools, or merges. */
  voiceAutoApproveAllowed: false;
}

export interface VoiceDuplexSettingsStored
  extends Omit<VoiceDuplexSettingsPublic, "ttsApiKeyConfigured" | "ttsApiKeyHint"> {
  ttsApiKey: string;
  ttsApiKeyEnc: string | null;
  ttsApiKeyHint: string | null;
}

export interface VoiceDuplexSettingsPersisted
  extends Omit<VoiceDuplexSettingsPublic, "ttsApiKeyConfigured"> {
  ttsApiKeyEnc: string | null;
  ttsApiKeyHint: string | null;
}

export const DEFAULT_VOICE_DUPLEX_SETTINGS: VoiceDuplexSettingsPublic = Object.freeze({
  enabled: false,
  autoSendEnabled: false,
  bargeInEnabled: true,
  vadSilenceMs: 900,
  vadThreshold: 0.035,
  maxTurnDurationSec: 45,
  idleAutoStopSec: 90,
  maxSessionDurationMin: 15,
  maxTurnsPerSession: 30,
  ttsEnabled: false,
  ttsBackend: "browser",
  ttsApiBaseUrl: "https://api.openai.com/v1",
  ttsAllowLoopbackEndpoint: false,
  ttsModel: "gpt-4o-mini-tts",
  ttsVoice: "alloy",
  ttsFormat: "mp3",
  ttsSpeed: 1.0,
  ttsFallbackToBrowser: true,
  ttsProviderAccountId: null,
  ttsApiKeyConfigured: false,
  ttsApiKeyHint: null,
  voiceAutoApproveAllowed: false,
});

export interface VoiceTtsRequest {
  text: string;
  language?: string;
  voice?: string;
  speed?: number;
  format?: VoiceTtsFormat;
  backend?: VoiceTtsBackend;
}

export interface VoiceTtsResult {
  mode: "audio" | "browser";
  backend: VoiceTtsBackend;
  text: string;
  language: string;
  voice: string;
  speed: number;
  audioBase64: string | null;
  mimeType: string | null;
  durationMs: number;
}

export class VoiceError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly fallbackRecommended?: boolean,
  ) {
    super(message);
    this.name = "VoiceError";
  }
}
