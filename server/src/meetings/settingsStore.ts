import { db } from "../db/core.js";
import { apiKeyHintOf, encryptMeetingApiKey } from "./crypto.js";
import { ensureMeetingsSchema } from "./store.js";
import {
  isMeetingProviderId,
  MEETING_DEFAULT_BASE_URLS,
  MEETING_DEFAULT_MODELS,
  MEETING_PROVIDERS,
  MeetingError,
  type MeetingProviderId,
  type MeetingProviderSettingsPublic,
  type MeetingProviderSettingsStored,
  type MeetingsSettingsPublic,
  type MeetingsSettingsStored,
} from "./types.js";

const PROVIDER_ACCOUNT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

function cleanSingleLine(raw: unknown, maxLen: number, label: string, fallback = ""): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (trimmed.length > maxLen || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new MeetingError(400, "validation_failed", `${label} contains invalid characters`);
  }
  return trimmed;
}

export function normalizeMeetingProviderAccountId(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") {
    throw new MeetingError(
      400,
      "invalid_provider_account",
      "providerAccountId must be text or null",
    );
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes("..") || !PROVIDER_ACCOUNT_ID_RE.test(trimmed)) {
    throw new MeetingError(400, "invalid_provider_account", "providerAccountId is invalid");
  }
  return trimmed;
}

function defaultProvidersStored(): Record<MeetingProviderId, MeetingProviderSettingsStored> {
  return {
    deepgram: {
      apiBaseUrl: MEETING_DEFAULT_BASE_URLS.deepgram,
      model: MEETING_DEFAULT_MODELS.deepgram,
      apiKeyEnc: null,
      apiKeyHint: null,
      providerAccountId: null,
    },
    "openai-diarize": {
      apiBaseUrl: MEETING_DEFAULT_BASE_URLS["openai-diarize"],
      model: MEETING_DEFAULT_MODELS["openai-diarize"],
      apiKeyEnc: null,
      apiKeyHint: null,
      providerAccountId: null,
    },
    "gemini-audio": {
      apiBaseUrl: MEETING_DEFAULT_BASE_URLS["gemini-audio"],
      model: MEETING_DEFAULT_MODELS["gemini-audio"],
      apiKeyEnc: null,
      apiKeyHint: null,
      providerAccountId: null,
    },
    "local-cli": {
      apiBaseUrl: "",
      model: "",
      apiKeyEnc: null,
      apiKeyHint: null,
      providerAccountId: null,
    },
  };
}

export function getMeetingsSettingsStored(userId: string): MeetingsSettingsStored {
  ensureMeetingsSchema();
  const row = db
    .prepare(
      `SELECT active_provider, language, providers_json, local_cli_path, local_model_path, updated_at
       FROM meetings_settings WHERE user_id = ?`,
    )
    .get(userId) as Record<string, unknown> | undefined;

  const providers = defaultProvidersStored();
  if (!row) {
    return {
      activeProvider: "deepgram",
      language: "auto",
      providers,
      localCliPath: "",
      localModelPath: "",
      updatedAt: null,
    };
  }
  try {
    const parsed = JSON.parse(String(row.providers_json ?? "{}")) as Partial<
      Record<MeetingProviderId, Partial<MeetingProviderSettingsStored>>
    >;
    for (const id of MEETING_PROVIDERS) {
      const entry = parsed[id];
      if (!entry || typeof entry !== "object") continue;
      const rawAccountId =
        id === "local-cli" ? null : entry.providerAccountId;
      const providerAccountId =
        typeof rawAccountId === "string" &&
        !rawAccountId.includes("..") &&
        PROVIDER_ACCOUNT_ID_RE.test(rawAccountId.trim())
          ? rawAccountId.trim()
          : null;
      providers[id] = {
        apiBaseUrl:
          typeof entry.apiBaseUrl === "string"
            ? entry.apiBaseUrl.trim()
            : MEETING_DEFAULT_BASE_URLS[id],
        model:
          typeof entry.model === "string"
            ? entry.model.trim()
            : MEETING_DEFAULT_MODELS[id],
        apiKeyEnc: typeof entry.apiKeyEnc === "string" && entry.apiKeyEnc ? entry.apiKeyEnc : null,
        apiKeyHint:
          typeof entry.apiKeyHint === "string" && entry.apiKeyHint ? entry.apiKeyHint : null,
        providerAccountId,
      };
    }
  } catch {
    /* keep defaults */
  }
  return {
    activeProvider: isMeetingProviderId(row.active_provider) ? row.active_provider : "deepgram",
    language:
      typeof row.language === "string" && row.language.trim() ? row.language.trim() : "auto",
    providers,
    localCliPath: typeof row.local_cli_path === "string" ? row.local_cli_path : "",
    localModelPath: typeof row.local_model_path === "string" ? row.local_model_path : "",
    updatedAt: typeof row.updated_at === "number" ? row.updated_at : null,
  };
}

export function toPublicMeetingsSettings(stored: MeetingsSettingsStored): MeetingsSettingsPublic {
  const providers = {} as Record<MeetingProviderId, MeetingProviderSettingsPublic>;
  for (const id of MEETING_PROVIDERS) {
    const entry = stored.providers[id];
    const providerAccountId = id === "local-cli" ? null : (entry.providerAccountId ?? null);
    providers[id] = {
      provider: id,
      apiBaseUrl: entry.apiBaseUrl,
      model: entry.model,
      apiKeyConfigured: Boolean(entry.apiKeyEnc || providerAccountId),
      apiKeyHint: entry.apiKeyHint,
      providerAccountId,
    };
  }
  return {
    activeProvider: stored.activeProvider,
    language: stored.language,
    providers,
    localCliPath: stored.localCliPath,
    localModelPath: stored.localModelPath,
    autoDownloadDisabled: true,
    updatedAt: stored.updatedAt,
  };
}

export function saveMeetingsSettings(
  userId: string,
  settings: MeetingsSettingsStored,
): MeetingsSettingsPublic {
  ensureMeetingsSchema();
  const updatedAt = Date.now();
  db.prepare(
    `INSERT INTO meetings_settings
       (user_id, active_provider, language, providers_json, local_cli_path, local_model_path, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       active_provider = excluded.active_provider,
       language = excluded.language,
       providers_json = excluded.providers_json,
       local_cli_path = excluded.local_cli_path,
       local_model_path = excluded.local_model_path,
       updated_at = excluded.updated_at`,
  ).run(
    userId,
    settings.activeProvider,
    settings.language,
    JSON.stringify(settings.providers),
    settings.localCliPath,
    settings.localModelPath,
    updatedAt,
  );
  return toPublicMeetingsSettings({ ...settings, updatedAt });
}

export function applyMeetingApiKeyUpdate(
  current: MeetingProviderSettingsStored,
  input: { apiKey?: unknown; clearApiKey?: unknown },
  masterSecret?: Buffer,
): MeetingProviderSettingsStored {
  if (input.clearApiKey === true) {
    return { ...current, apiKeyEnc: null, apiKeyHint: null };
  }
  if (typeof input.apiKey === "string" && input.apiKey.trim().length > 0) {
    const cleaned = cleanSingleLine(input.apiKey, 512, "apiKey");
    return {
      ...current,
      apiKeyEnc: encryptMeetingApiKey(cleaned, masterSecret),
      apiKeyHint: apiKeyHintOf(cleaned),
    };
  }
  return current;
}
