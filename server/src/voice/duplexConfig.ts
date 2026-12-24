import { getUserSetting, setUserSetting } from "../db.js";
import {
  encryptVoiceApiKey,
  readVoiceApiKeyWithMigration,
  voiceApiKeyHintOf,
} from "./crypto.js";
import {
  DEFAULT_VOICE_DUPLEX_SETTINGS,
  VOICE_DUPLEX_LIMITS,
  VOICE_DUPLEX_SETTINGS_KEY,
  VOICE_TTS_BACKENDS,
  VOICE_TTS_FORMATS,
  VoiceError,
  type VoiceDuplexSettingsPersisted,
  type VoiceDuplexSettingsPublic,
  type VoiceDuplexSettingsStored,
  type VoiceTtsBackend,
  type VoiceTtsFormat,
} from "./types.js";
import { assertSafeTtsBaseUrl } from "./urlPolicy.js";

function cleanSingleLine(raw: unknown, maxLen: number, label: string, fallback: string): string {
  if (raw === undefined) return fallback;
  if (typeof raw !== "string") {
    throw new VoiceError(400, "validation_failed", `${label} must be a string`);
  }
  const trimmed = raw.trim();
  if (trimmed.length > maxLen || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new VoiceError(400, "validation_failed", `${label} contains invalid characters`);
  }
  return trimmed;
}

function validateInt(
  raw: unknown,
  range: { min: number; max: number },
  label: string,
  fallback: number,
): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < range.min || raw > range.max) {
    throw new VoiceError(
      400,
      "validation_failed",
      `${label} must be an integer between ${range.min} and ${range.max}`,
    );
  }
  return raw;
}

function validateFloat(
  raw: unknown,
  range: { min: number; max: number },
  label: string,
  fallback: number,
): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < range.min || raw > range.max) {
    throw new VoiceError(
      400,
      "validation_failed",
      `${label} must be a number between ${range.min} and ${range.max}`,
    );
  }
  return Math.round(raw * 1000) / 1000;
}

function validateEnum<T extends string>(
  raw: unknown,
  allowed: readonly T[],
  label: string,
  fallback: T,
): T {
  if (raw === undefined) return fallback;
  if (typeof raw !== "string" || !(allowed as readonly string[]).includes(raw)) {
    throw new VoiceError(
      400,
      "validation_failed",
      `${label} must be one of: ${allowed.join(", ")}`,
    );
  }
  return raw as T;
}

function clampStoredInt(
  raw: unknown,
  range: { min: number; max: number },
  fallback: number,
): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.min(range.max, Math.max(range.min, Math.round(raw)));
}

function clampStoredFloat(
  raw: unknown,
  range: { min: number; max: number },
  fallback: number,
): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.round(Math.min(range.max, Math.max(range.min, raw)) * 1000) / 1000;
}

function toPersisted(
  stored: Omit<VoiceDuplexSettingsStored, "ttsApiKey">,
): VoiceDuplexSettingsPersisted {
  return {
    enabled: stored.enabled,
    autoSendEnabled: stored.autoSendEnabled,
    bargeInEnabled: stored.bargeInEnabled,
    vadSilenceMs: stored.vadSilenceMs,
    vadThreshold: stored.vadThreshold,
    maxTurnDurationSec: stored.maxTurnDurationSec,
    idleAutoStopSec: stored.idleAutoStopSec,
    maxSessionDurationMin: stored.maxSessionDurationMin,
    maxTurnsPerSession: stored.maxTurnsPerSession,
    ttsEnabled: stored.ttsEnabled,
    ttsBackend: stored.ttsBackend,
    ttsApiBaseUrl: stored.ttsApiBaseUrl,
    ttsAllowLoopbackEndpoint: stored.ttsAllowLoopbackEndpoint,
    ttsModel: stored.ttsModel,
    ttsVoice: stored.ttsVoice,
    ttsFormat: stored.ttsFormat,
    ttsSpeed: stored.ttsSpeed,
    ttsFallbackToBrowser: stored.ttsFallbackToBrowser,
    ttsApiKeyEnc: stored.ttsApiKeyEnc,
    ttsApiKeyHint: stored.ttsApiKeyHint,
    voiceAutoApproveAllowed: false,
  };
}

export function toPublicVoiceDuplexSettings(
  stored: VoiceDuplexSettingsStored,
): VoiceDuplexSettingsPublic {
  return {
    enabled: stored.enabled,
    autoSendEnabled: stored.autoSendEnabled,
    bargeInEnabled: stored.bargeInEnabled,
    vadSilenceMs: stored.vadSilenceMs,
    vadThreshold: stored.vadThreshold,
    maxTurnDurationSec: stored.maxTurnDurationSec,
    idleAutoStopSec: stored.idleAutoStopSec,
    maxSessionDurationMin: stored.maxSessionDurationMin,
    maxTurnsPerSession: stored.maxTurnsPerSession,
    ttsEnabled: stored.ttsEnabled,
    ttsBackend: stored.ttsBackend,
    ttsApiBaseUrl: stored.ttsApiBaseUrl,
    ttsAllowLoopbackEndpoint: stored.ttsAllowLoopbackEndpoint,
    ttsModel: stored.ttsModel,
    ttsVoice: stored.ttsVoice,
    ttsFormat: stored.ttsFormat,
    ttsSpeed: stored.ttsSpeed,
    ttsFallbackToBrowser: stored.ttsFallbackToBrowser,
    ttsApiKeyConfigured: Boolean(stored.ttsApiKeyEnc || stored.ttsApiKey.trim()),
    ttsApiKeyHint: stored.ttsApiKeyHint ?? voiceApiKeyHintOf(stored.ttsApiKey),
    voiceAutoApproveAllowed: false,
  };
}

export function getUserVoiceDuplexSettingsStored(userId: string): VoiceDuplexSettingsStored {
  const raw = getUserSetting(userId, VOICE_DUPLEX_SETTINGS_KEY);
  if (!raw) {
    return {
      ...DEFAULT_VOICE_DUPLEX_SETTINGS,
      ttsApiKey: "",
      ttsApiKeyEnc: null,
      ttsApiKeyHint: null,
      voiceAutoApproveAllowed: false,
    };
  }
  let parsed: Record<string, unknown>;
  try {
    const json = JSON.parse(raw);
    parsed = json && typeof json === "object" ? (json as Record<string, unknown>) : {};
  } catch {
    return {
      ...DEFAULT_VOICE_DUPLEX_SETTINGS,
      ttsApiKey: "",
      ttsApiKeyEnc: null,
      ttsApiKeyHint: null,
      voiceAutoApproveAllowed: false,
    };
  }

  const migratedKey = readVoiceApiKeyWithMigration({
    apiKeyEnc: typeof parsed.ttsApiKeyEnc === "string" ? parsed.ttsApiKeyEnc : null,
    apiKey: "ttsApiKey" in parsed
      ? (typeof parsed.ttsApiKey === "string" ? parsed.ttsApiKey : null)
      : undefined,
  });

  const stored: VoiceDuplexSettingsStored = {
    enabled: parsed.enabled === true,
    autoSendEnabled: parsed.autoSendEnabled === true,
    bargeInEnabled: parsed.bargeInEnabled !== false,
    vadSilenceMs: clampStoredInt(
      parsed.vadSilenceMs,
      VOICE_DUPLEX_LIMITS.vadSilenceMs,
      DEFAULT_VOICE_DUPLEX_SETTINGS.vadSilenceMs,
    ),
    vadThreshold: clampStoredFloat(
      parsed.vadThreshold,
      VOICE_DUPLEX_LIMITS.vadThreshold,
      DEFAULT_VOICE_DUPLEX_SETTINGS.vadThreshold,
    ),
    maxTurnDurationSec: clampStoredInt(
      parsed.maxTurnDurationSec,
      VOICE_DUPLEX_LIMITS.maxTurnDurationSec,
      DEFAULT_VOICE_DUPLEX_SETTINGS.maxTurnDurationSec,
    ),
    idleAutoStopSec: clampStoredInt(
      parsed.idleAutoStopSec,
      VOICE_DUPLEX_LIMITS.idleAutoStopSec,
      DEFAULT_VOICE_DUPLEX_SETTINGS.idleAutoStopSec,
    ),
    maxSessionDurationMin: clampStoredInt(
      parsed.maxSessionDurationMin,
      VOICE_DUPLEX_LIMITS.maxSessionDurationMin,
      DEFAULT_VOICE_DUPLEX_SETTINGS.maxSessionDurationMin,
    ),
    maxTurnsPerSession: clampStoredInt(
      parsed.maxTurnsPerSession,
      VOICE_DUPLEX_LIMITS.maxTurnsPerSession,
      DEFAULT_VOICE_DUPLEX_SETTINGS.maxTurnsPerSession,
    ),
    ttsEnabled: parsed.ttsEnabled === true,
    ttsBackend: (VOICE_TTS_BACKENDS as readonly string[]).includes(String(parsed.ttsBackend))
      ? (parsed.ttsBackend as VoiceTtsBackend)
      : DEFAULT_VOICE_DUPLEX_SETTINGS.ttsBackend,
    ttsApiBaseUrl: typeof parsed.ttsApiBaseUrl === "string" && parsed.ttsApiBaseUrl.trim()
      ? parsed.ttsApiBaseUrl.trim().replace(/\/+$/, "")
      : DEFAULT_VOICE_DUPLEX_SETTINGS.ttsApiBaseUrl,
    ttsAllowLoopbackEndpoint: parsed.ttsAllowLoopbackEndpoint === true,
    ttsModel: typeof parsed.ttsModel === "string" && parsed.ttsModel.trim()
      ? parsed.ttsModel.trim()
      : DEFAULT_VOICE_DUPLEX_SETTINGS.ttsModel,
    ttsVoice: typeof parsed.ttsVoice === "string" && parsed.ttsVoice.trim()
      ? parsed.ttsVoice.trim()
      : DEFAULT_VOICE_DUPLEX_SETTINGS.ttsVoice,
    ttsFormat: (VOICE_TTS_FORMATS as readonly string[]).includes(String(parsed.ttsFormat))
      ? (parsed.ttsFormat as VoiceTtsFormat)
      : DEFAULT_VOICE_DUPLEX_SETTINGS.ttsFormat,
    ttsSpeed: clampStoredFloat(
      parsed.ttsSpeed,
      VOICE_DUPLEX_LIMITS.ttsSpeed,
      DEFAULT_VOICE_DUPLEX_SETTINGS.ttsSpeed,
    ),
    ttsFallbackToBrowser: parsed.ttsFallbackToBrowser !== false,
    ttsApiKey: migratedKey.plaintext,
    ttsApiKeyEnc: migratedKey.apiKeyEnc,
    ttsApiKeyHint: migratedKey.apiKeyHint,
    // Always fail-closed regardless of stored payload.
    voiceAutoApproveAllowed: false,
  };

  if (migratedKey.migrated) {
    setUserSetting(userId, VOICE_DUPLEX_SETTINGS_KEY, JSON.stringify(toPersisted(stored)));
  }

  return stored;
}

export function getUserVoiceDuplexSettingsPublic(userId: string): VoiceDuplexSettingsPublic {
  return toPublicVoiceDuplexSettings(getUserVoiceDuplexSettingsStored(userId));
}

export function setUserVoiceDuplexSettings(
  userId: string,
  input: unknown,
): VoiceDuplexSettingsPublic {
  const current = getUserVoiceDuplexSettingsStored(userId);
  const obj = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;

  if (obj.voiceAutoApproveAllowed === true) {
    throw new VoiceError(
      400,
      "voice_auto_approve_forbidden",
      "Voice input may never auto-approve writes, tool executions, or code merges",
    );
  }

  const nextAllowLoopback =
    typeof obj.ttsAllowLoopbackEndpoint === "boolean"
      ? obj.ttsAllowLoopbackEndpoint
      : current.ttsAllowLoopbackEndpoint;

  const rawBaseUrl = obj.ttsApiBaseUrl !== undefined
    ? cleanSingleLine(obj.ttsApiBaseUrl, 2_048, "ttsApiBaseUrl", current.ttsApiBaseUrl)
    : current.ttsApiBaseUrl;
  const normalizedBaseUrl = (rawBaseUrl || DEFAULT_VOICE_DUPLEX_SETTINGS.ttsApiBaseUrl).replace(
    /\/+$/,
    "",
  );
  // Always validate base URL when explicitly changing URL/loopback flag or enabling OpenAI-compatible TTS.
  const nextTtsBackend = validateEnum(
    obj.ttsBackend,
    VOICE_TTS_BACKENDS,
    "ttsBackend",
    current.ttsBackend,
  );
  if (
    obj.ttsApiBaseUrl !== undefined ||
    obj.ttsAllowLoopbackEndpoint !== undefined ||
    nextTtsBackend === "openai-compatible"
  ) {
    assertSafeTtsBaseUrl(normalizedBaseUrl, nextAllowLoopback);
  }

  let nextKeyPlaintext = current.ttsApiKey;
  let nextKeyEnc = current.ttsApiKeyEnc;
  let nextKeyHint = current.ttsApiKeyHint;
  if (obj.clearTtsApiKey === true) {
    nextKeyPlaintext = "";
    nextKeyEnc = null;
    nextKeyHint = null;
  } else if (typeof obj.ttsApiKey === "string" && obj.ttsApiKey.trim().length > 0) {
    const cleaned = cleanSingleLine(obj.ttsApiKey, 512, "ttsApiKey", "");
    nextKeyPlaintext = cleaned;
    nextKeyEnc = encryptVoiceApiKey(cleaned);
    nextKeyHint = voiceApiKeyHintOf(cleaned);
  }

  const next: VoiceDuplexSettingsStored = {
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : current.enabled,
    autoSendEnabled:
      typeof obj.autoSendEnabled === "boolean" ? obj.autoSendEnabled : current.autoSendEnabled,
    bargeInEnabled:
      typeof obj.bargeInEnabled === "boolean" ? obj.bargeInEnabled : current.bargeInEnabled,
    vadSilenceMs: validateInt(
      obj.vadSilenceMs,
      VOICE_DUPLEX_LIMITS.vadSilenceMs,
      "vadSilenceMs",
      current.vadSilenceMs,
    ),
    vadThreshold: validateFloat(
      obj.vadThreshold,
      VOICE_DUPLEX_LIMITS.vadThreshold,
      "vadThreshold",
      current.vadThreshold,
    ),
    maxTurnDurationSec: validateInt(
      obj.maxTurnDurationSec,
      VOICE_DUPLEX_LIMITS.maxTurnDurationSec,
      "maxTurnDurationSec",
      current.maxTurnDurationSec,
    ),
    idleAutoStopSec: validateInt(
      obj.idleAutoStopSec,
      VOICE_DUPLEX_LIMITS.idleAutoStopSec,
      "idleAutoStopSec",
      current.idleAutoStopSec,
    ),
    maxSessionDurationMin: validateInt(
      obj.maxSessionDurationMin,
      VOICE_DUPLEX_LIMITS.maxSessionDurationMin,
      "maxSessionDurationMin",
      current.maxSessionDurationMin,
    ),
    maxTurnsPerSession: validateInt(
      obj.maxTurnsPerSession,
      VOICE_DUPLEX_LIMITS.maxTurnsPerSession,
      "maxTurnsPerSession",
      current.maxTurnsPerSession,
    ),
    ttsEnabled: typeof obj.ttsEnabled === "boolean" ? obj.ttsEnabled : current.ttsEnabled,
    ttsBackend: nextTtsBackend,
    ttsApiBaseUrl: normalizedBaseUrl,
    ttsAllowLoopbackEndpoint: nextAllowLoopback,
    ttsModel: cleanSingleLine(obj.ttsModel, 128, "ttsModel", current.ttsModel)
      || DEFAULT_VOICE_DUPLEX_SETTINGS.ttsModel,
    ttsVoice: cleanSingleLine(obj.ttsVoice, 64, "ttsVoice", current.ttsVoice)
      || DEFAULT_VOICE_DUPLEX_SETTINGS.ttsVoice,
    ttsFormat: validateEnum(
      obj.ttsFormat,
      VOICE_TTS_FORMATS,
      "ttsFormat",
      current.ttsFormat,
    ),
    ttsSpeed: validateFloat(
      obj.ttsSpeed,
      VOICE_DUPLEX_LIMITS.ttsSpeed,
      "ttsSpeed",
      current.ttsSpeed,
    ),
    ttsFallbackToBrowser:
      typeof obj.ttsFallbackToBrowser === "boolean"
        ? obj.ttsFallbackToBrowser
        : current.ttsFallbackToBrowser,
    ttsApiKey: nextKeyPlaintext,
    ttsApiKeyEnc: nextKeyEnc,
    ttsApiKeyHint: nextKeyHint,
    voiceAutoApproveAllowed: false,
  };

  setUserSetting(userId, VOICE_DUPLEX_SETTINGS_KEY, JSON.stringify(toPersisted(next)));
  return toPublicVoiceDuplexSettings(next);
}
