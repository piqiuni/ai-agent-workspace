import {
  resolveRelayStationCredential,
  type RelayStationsOptions,
} from "../accounts/relayStations.js";
import { ProviderAccountError } from "../accounts/types.js";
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

const PROVIDER_ACCOUNT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

function normalizeProviderAccountId(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") {
    throw new VoiceError(400, "invalid_provider_account", "ttsProviderAccountId must be text or null");
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes("..") || !PROVIDER_ACCOUNT_ID_RE.test(trimmed)) {
    throw new VoiceError(400, "invalid_provider_account", "ttsProviderAccountId is invalid");
  }
  return trimmed;
}

function resolveTtsRelayAccount(
  userId: string,
  accountId: string,
  relayOptions?: RelayStationsOptions,
) {
  try {
    return resolveRelayStationCredential(accountId, {
      ...relayOptions,
      userId,
      requiredScope: "audio",
    });
  } catch (error) {
    if (error instanceof ProviderAccountError) {
      throw new VoiceError(error.status, error.code, error.message);
    }
    throw error;
  }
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
    ttsProviderAccountId: stored.ttsProviderAccountId ?? null,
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
    ttsProviderAccountId: stored.ttsProviderAccountId ?? null,
    ttsApiKeyConfigured: Boolean(
      stored.ttsApiKeyEnc || stored.ttsApiKey.trim() || stored.ttsProviderAccountId,
    ),
    ttsApiKeyHint: stored.ttsApiKeyHint ?? voiceApiKeyHintOf(stored.ttsApiKey),
    voiceAutoApproveAllowed: false,
  };
}

interface RawDuplexSettings {
  base: Omit<VoiceDuplexSettingsStored, "ttsApiKey" | "ttsApiKeyEnc" | "ttsApiKeyHint">;
  enc: string | null;
  hint: string | null;
  hasLegacyField: boolean;
  legacyApiKey: string | null | undefined;
}

function readRawDuplexSettings(userId: string): RawDuplexSettings {
  const defaultsBase: RawDuplexSettings["base"] = {
    enabled: DEFAULT_VOICE_DUPLEX_SETTINGS.enabled,
    autoSendEnabled: DEFAULT_VOICE_DUPLEX_SETTINGS.autoSendEnabled,
    bargeInEnabled: DEFAULT_VOICE_DUPLEX_SETTINGS.bargeInEnabled,
    vadSilenceMs: DEFAULT_VOICE_DUPLEX_SETTINGS.vadSilenceMs,
    vadThreshold: DEFAULT_VOICE_DUPLEX_SETTINGS.vadThreshold,
    maxTurnDurationSec: DEFAULT_VOICE_DUPLEX_SETTINGS.maxTurnDurationSec,
    idleAutoStopSec: DEFAULT_VOICE_DUPLEX_SETTINGS.idleAutoStopSec,
    maxSessionDurationMin: DEFAULT_VOICE_DUPLEX_SETTINGS.maxSessionDurationMin,
    maxTurnsPerSession: DEFAULT_VOICE_DUPLEX_SETTINGS.maxTurnsPerSession,
    ttsEnabled: DEFAULT_VOICE_DUPLEX_SETTINGS.ttsEnabled,
    ttsBackend: DEFAULT_VOICE_DUPLEX_SETTINGS.ttsBackend,
    ttsApiBaseUrl: DEFAULT_VOICE_DUPLEX_SETTINGS.ttsApiBaseUrl,
    ttsAllowLoopbackEndpoint: DEFAULT_VOICE_DUPLEX_SETTINGS.ttsAllowLoopbackEndpoint,
    ttsModel: DEFAULT_VOICE_DUPLEX_SETTINGS.ttsModel,
    ttsVoice: DEFAULT_VOICE_DUPLEX_SETTINGS.ttsVoice,
    ttsFormat: DEFAULT_VOICE_DUPLEX_SETTINGS.ttsFormat,
    ttsSpeed: DEFAULT_VOICE_DUPLEX_SETTINGS.ttsSpeed,
    ttsFallbackToBrowser: DEFAULT_VOICE_DUPLEX_SETTINGS.ttsFallbackToBrowser,
    ttsProviderAccountId: null,
    voiceAutoApproveAllowed: false,
  };
  const raw = getUserSetting(userId, VOICE_DUPLEX_SETTINGS_KEY);
  if (!raw) {
    return { base: defaultsBase, enc: null, hint: null, hasLegacyField: false, legacyApiKey: undefined };
  }
  let parsed: Record<string, unknown>;
  try {
    const json = JSON.parse(raw);
    parsed = json && typeof json === "object" ? (json as Record<string, unknown>) : {};
  } catch {
    return { base: defaultsBase, enc: null, hint: null, hasLegacyField: false, legacyApiKey: undefined };
  }

  return {
    base: {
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
      ttsProviderAccountId:
        typeof parsed.ttsProviderAccountId === "string" &&
        !parsed.ttsProviderAccountId.includes("..") &&
        PROVIDER_ACCOUNT_ID_RE.test(parsed.ttsProviderAccountId.trim())
          ? parsed.ttsProviderAccountId.trim()
          : null,
      // Always fail-closed regardless of stored payload.
      voiceAutoApproveAllowed: false,
    },
    enc: typeof parsed.ttsApiKeyEnc === "string" && parsed.ttsApiKeyEnc.trim()
      ? parsed.ttsApiKeyEnc.trim()
      : null,
    hint: typeof parsed.ttsApiKeyHint === "string" && parsed.ttsApiKeyHint.trim()
      ? parsed.ttsApiKeyHint.trim()
      : null,
    hasLegacyField: "ttsApiKey" in parsed,
    legacyApiKey: "ttsApiKey" in parsed
      ? (typeof parsed.ttsApiKey === "string" ? parsed.ttsApiKey : null)
      : undefined,
  };
}

export function getUserVoiceDuplexSettingsStored(userId: string): VoiceDuplexSettingsStored {
  const raw = readRawDuplexSettings(userId);
  const migratedKey = readVoiceApiKeyWithMigration({
    apiKeyEnc: raw.enc,
    apiKey: raw.legacyApiKey,
  });

  const stored: VoiceDuplexSettingsStored = {
    ...raw.base,
    ttsApiKey: migratedKey.plaintext,
    ttsApiKeyEnc: migratedKey.apiKeyEnc,
    ttsApiKeyHint: migratedKey.apiKeyHint,
    voiceAutoApproveAllowed: false,
  };

  if (migratedKey.migrated) {
    setUserSetting(userId, VOICE_DUPLEX_SETTINGS_KEY, JSON.stringify(toPersisted(stored)));
  }

  return stored;
}

export function getUserVoiceDuplexSettingsPublic(userId: string): VoiceDuplexSettingsPublic {
  const raw = readRawDuplexSettings(userId);
  if (!raw.enc && raw.hasLegacyField) {
    try {
      return toPublicVoiceDuplexSettings(getUserVoiceDuplexSettingsStored(userId));
    } catch {
      /* surface non-secret fields without locking user out of recovery */
    }
  }
  return {
    ...raw.base,
    ttsApiKeyConfigured: Boolean(raw.enc || raw.base.ttsProviderAccountId),
    ttsApiKeyHint: raw.hint,
    voiceAutoApproveAllowed: false,
  };
}

export function setUserVoiceDuplexSettings(
  userId: string,
  input: unknown,
  opts: { relayOptions?: RelayStationsOptions } = {},
): VoiceDuplexSettingsPublic {
  const raw = readRawDuplexSettings(userId);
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
      : raw.base.ttsAllowLoopbackEndpoint;

  const nextTtsProviderAccountId = obj.ttsProviderAccountId !== undefined
    ? normalizeProviderAccountId(obj.ttsProviderAccountId)
    : raw.base.ttsProviderAccountId;
  const hasManualKey = typeof obj.ttsApiKey === "string" && obj.ttsApiKey.trim().length > 0;
  if (nextTtsProviderAccountId && hasManualKey) {
    throw new VoiceError(
      400,
      "invalid_request",
      "Cannot combine ttsProviderAccountId with a manual TTS API key",
    );
  }

  const rawBaseUrl = obj.ttsApiBaseUrl !== undefined
    ? cleanSingleLine(obj.ttsApiBaseUrl, 2_048, "ttsApiBaseUrl", raw.base.ttsApiBaseUrl)
    : raw.base.ttsApiBaseUrl;
  let normalizedBaseUrl = (rawBaseUrl || DEFAULT_VOICE_DUPLEX_SETTINGS.ttsApiBaseUrl).replace(
    /\/+$/,
    "",
  );
  // Always validate base URL when explicitly changing URL/loopback flag or enabling OpenAI-compatible TTS.
  const nextTtsBackend = validateEnum(
    obj.ttsBackend,
    VOICE_TTS_BACKENDS,
    "ttsBackend",
    raw.base.ttsBackend,
  );
  let nextKeyEnc = raw.enc;
  let nextKeyHint = raw.hint;
  if (nextTtsProviderAccountId) {
    const resolved = resolveTtsRelayAccount(userId, nextTtsProviderAccountId, opts.relayOptions);
    if (obj.ttsApiBaseUrl !== undefined) {
      assertSafeTtsBaseUrl(normalizedBaseUrl, nextAllowLoopback);
      if (new URL(normalizedBaseUrl).origin !== new URL(resolved.station.codexUrl).origin) {
        throw new VoiceError(
          400,
          "origin_mismatch",
          "ttsApiBaseUrl origin must match the linked provider account origin",
        );
      }
    } else {
      normalizedBaseUrl = resolved.station.codexUrl.replace(/\/+$/, "");
      assertSafeTtsBaseUrl(normalizedBaseUrl, nextAllowLoopback);
    }
    nextKeyEnc = null;
    nextKeyHint = null;
  } else {
    if (
      obj.ttsApiBaseUrl !== undefined ||
      obj.ttsAllowLoopbackEndpoint !== undefined ||
      nextTtsBackend === "openai-compatible"
    ) {
      assertSafeTtsBaseUrl(normalizedBaseUrl, nextAllowLoopback);
    }
    // Allow replacing or clearing a corrupted/tampered envelope without decrypting it first.
    if (obj.clearTtsApiKey === true) {
      nextKeyEnc = null;
      nextKeyHint = null;
    } else if (hasManualKey) {
      const cleaned = cleanSingleLine(obj.ttsApiKey, 512, "ttsApiKey", "");
      nextKeyEnc = encryptVoiceApiKey(cleaned);
      nextKeyHint = voiceApiKeyHintOf(cleaned);
    } else if (!raw.enc && raw.hasLegacyField) {
      const migrated = readVoiceApiKeyWithMigration({
        apiKeyEnc: null,
        apiKey: raw.legacyApiKey,
      });
      nextKeyEnc = migrated.apiKeyEnc;
      nextKeyHint = migrated.apiKeyHint;
    }
  }

  const nextPersisted: VoiceDuplexSettingsPersisted = {
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : raw.base.enabled,
    autoSendEnabled:
      typeof obj.autoSendEnabled === "boolean" ? obj.autoSendEnabled : raw.base.autoSendEnabled,
    bargeInEnabled:
      typeof obj.bargeInEnabled === "boolean" ? obj.bargeInEnabled : raw.base.bargeInEnabled,
    vadSilenceMs: validateInt(
      obj.vadSilenceMs,
      VOICE_DUPLEX_LIMITS.vadSilenceMs,
      "vadSilenceMs",
      raw.base.vadSilenceMs,
    ),
    vadThreshold: validateFloat(
      obj.vadThreshold,
      VOICE_DUPLEX_LIMITS.vadThreshold,
      "vadThreshold",
      raw.base.vadThreshold,
    ),
    maxTurnDurationSec: validateInt(
      obj.maxTurnDurationSec,
      VOICE_DUPLEX_LIMITS.maxTurnDurationSec,
      "maxTurnDurationSec",
      raw.base.maxTurnDurationSec,
    ),
    idleAutoStopSec: validateInt(
      obj.idleAutoStopSec,
      VOICE_DUPLEX_LIMITS.idleAutoStopSec,
      "idleAutoStopSec",
      raw.base.idleAutoStopSec,
    ),
    maxSessionDurationMin: validateInt(
      obj.maxSessionDurationMin,
      VOICE_DUPLEX_LIMITS.maxSessionDurationMin,
      "maxSessionDurationMin",
      raw.base.maxSessionDurationMin,
    ),
    maxTurnsPerSession: validateInt(
      obj.maxTurnsPerSession,
      VOICE_DUPLEX_LIMITS.maxTurnsPerSession,
      "maxTurnsPerSession",
      raw.base.maxTurnsPerSession,
    ),
    ttsEnabled: typeof obj.ttsEnabled === "boolean" ? obj.ttsEnabled : raw.base.ttsEnabled,
    ttsBackend: nextTtsBackend,
    ttsApiBaseUrl: normalizedBaseUrl,
    ttsAllowLoopbackEndpoint: nextAllowLoopback,
    ttsModel: cleanSingleLine(obj.ttsModel, 128, "ttsModel", raw.base.ttsModel)
      || DEFAULT_VOICE_DUPLEX_SETTINGS.ttsModel,
    ttsVoice: cleanSingleLine(obj.ttsVoice, 64, "ttsVoice", raw.base.ttsVoice)
      || DEFAULT_VOICE_DUPLEX_SETTINGS.ttsVoice,
    ttsFormat: validateEnum(
      obj.ttsFormat,
      VOICE_TTS_FORMATS,
      "ttsFormat",
      raw.base.ttsFormat,
    ),
    ttsSpeed: validateFloat(
      obj.ttsSpeed,
      VOICE_DUPLEX_LIMITS.ttsSpeed,
      "ttsSpeed",
      raw.base.ttsSpeed,
    ),
    ttsFallbackToBrowser:
      typeof obj.ttsFallbackToBrowser === "boolean"
        ? obj.ttsFallbackToBrowser
        : raw.base.ttsFallbackToBrowser,
    ttsProviderAccountId: nextTtsProviderAccountId,
    ttsApiKeyEnc: nextKeyEnc,
    ttsApiKeyHint: nextKeyHint,
    voiceAutoApproveAllowed: false,
  };

  setUserSetting(userId, VOICE_DUPLEX_SETTINGS_KEY, JSON.stringify(nextPersisted));
  const { ttsApiKeyEnc: _omitEnc, ...publicFields } = nextPersisted;
  void _omitEnc;
  return {
    ...publicFields,
    ttsApiKeyConfigured: Boolean(nextPersisted.ttsApiKeyEnc || nextPersisted.ttsProviderAccountId),
    voiceAutoApproveAllowed: false,
  };
}
