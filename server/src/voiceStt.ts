import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  resolveRelayStationCredential,
  type RelayStationsOptions,
} from "./accounts/relayStations.js";
import { ProviderAccountError } from "./accounts/types.js";
import { getUserSetting, setUserSetting } from "./db.js";
import {
  encryptVoiceApiKey,
  readVoiceApiKeyWithMigration,
  redactVoiceSecret,
  voiceApiKeyHintOf,
} from "./voice/crypto.js";
import { VoiceError } from "./voice/types.js";

const execFileAsync = promisify(execFile);

export type VoiceBackend = "api" | "local-cli" | "browser";

export interface VoiceSettingsPublic {
  enabled: boolean;
  backend: VoiceBackend;
  language: string;
  apiBaseUrl: string;
  apiModel: string;
  apiKeyConfigured: boolean;
  apiKeyHint?: string | null;
  providerAccountId: string | null;
  localCliPath: string;
  localModelPath: string;
  localExtraArgs: string;
}

export interface VoiceSettingsStored extends Omit<VoiceSettingsPublic, "apiKeyConfigured" | "apiKeyHint"> {
  apiKey: string;
  apiKeyEnc?: string | null;
  apiKeyHint?: string | null;
  providerAccountId: string | null;
}

interface VoiceSettingsPersisted extends Omit<VoiceSettingsPublic, "apiKeyConfigured"> {
  apiKeyEnc: string | null;
  apiKeyHint: string | null;
}

export interface VoiceCliProbeResult {
  detectedCliPath: string | null;
  availableBinaries: string[];
  modelExists: boolean;
  modelPath: string;
  canRunOffline: boolean;
  autoDownloadDisabled: true;
}

export interface VoiceTranscribeInput {
  audioBase64: string;
  mimeType?: string;
  language?: string;
}

export interface VoiceTranscribeResult {
  text: string;
  backend: VoiceBackend;
  durationMs: number;
}

export const VOICE_STT_SETTINGS_KEY = "voice_stt_settings";
export const MAX_VOICE_AUDIO_BYTES = 15 * 1024 * 1024;
const LOCAL_CLI_TIMEOUT_MS = 60_000;
const API_TIMEOUT_MS = 45_000;

export const DEFAULT_VOICE_SETTINGS_STORED: VoiceSettingsStored = {
  enabled: false,
  backend: "api",
  language: "auto",
  apiBaseUrl: "https://api.openai.com/v1",
  apiModel: "whisper-1",
  apiKey: "",
  providerAccountId: null,
  localCliPath: "",
  localModelPath: "",
  localExtraArgs: "",
};

export class VoiceSttError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "VoiceSttError";
  }
}

export function toPublicVoiceSettings(stored: VoiceSettingsStored): VoiceSettingsPublic {
  return {
    enabled: stored.enabled,
    backend: stored.backend,
    language: stored.language,
    apiBaseUrl: stored.apiBaseUrl,
    apiModel: stored.apiModel,
    apiKeyConfigured: Boolean(stored.apiKeyEnc || stored.apiKey.trim() || stored.providerAccountId),
    apiKeyHint: stored.apiKeyHint ?? voiceApiKeyHintOf(stored.apiKey),
    providerAccountId: stored.providerAccountId ?? null,
    localCliPath: stored.localCliPath,
    localModelPath: stored.localModelPath,
    localExtraArgs: stored.localExtraArgs,
  };
}

function toPersistedVoiceSettings(stored: VoiceSettingsStored): VoiceSettingsPersisted {
  return {
    enabled: stored.enabled,
    backend: stored.backend,
    language: stored.language,
    apiBaseUrl: stored.apiBaseUrl,
    apiModel: stored.apiModel,
    apiKeyEnc: stored.apiKeyEnc ?? null,
    apiKeyHint: stored.apiKeyHint ?? voiceApiKeyHintOf(stored.apiKey),
    providerAccountId: stored.providerAccountId ?? null,
    localCliPath: stored.localCliPath,
    localModelPath: stored.localModelPath,
    localExtraArgs: stored.localExtraArgs,
  };
}

function validateUrl(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return fallback;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new VoiceSttError(400, "invalid_api_url", "apiBaseUrl must be a valid HTTP or HTTPS URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new VoiceSttError(400, "invalid_api_url", "apiBaseUrl protocol must be http or https");
  }
  return trimmed;
}

const PROVIDER_ACCOUNT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

function normalizeProviderAccountId(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") {
    throw new VoiceSttError(400, "invalid_provider_account", "providerAccountId must be text or null");
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes("..") || !PROVIDER_ACCOUNT_ID_RE.test(trimmed)) {
    throw new VoiceSttError(400, "invalid_provider_account", "providerAccountId is invalid");
  }
  return trimmed;
}

function resolveAudioRelayAccount(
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
      throw new VoiceSttError(error.status, error.code, error.message);
    }
    throw error;
  }
}

function cleanSingleLine(raw: unknown, maxLen: number, label: string, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (trimmed.length > maxLen || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new VoiceSttError(400, "validation_failed", `${label} contains invalid characters`);
  }
  return trimmed;
}

export function parseLocalExtraArgs(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (/[;&|`$<>]/.test(trimmed)) {
    throw new VoiceSttError(400, "invalid_args", "localExtraArgs cannot contain shell metacharacters");
  }
  const tokens: string[] = [];
  const matcher = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = matcher.exec(trimmed)) !== null) {
    tokens.push(match[1] ?? match[2] ?? match[3] ?? "");
  }
  return tokens.filter(Boolean);
}

interface RawVoiceSettingsRecord {
  base: Omit<VoiceSettingsStored, "apiKey" | "apiKeyEnc" | "apiKeyHint">;
  enc: string | null;
  hint: string | null;
  hasLegacyField: boolean;
  legacyApiKey: string | null | undefined;
}

function readRawVoiceSettings(userId: string): RawVoiceSettingsRecord {
  const defaultsBase: RawVoiceSettingsRecord["base"] = {
    enabled: DEFAULT_VOICE_SETTINGS_STORED.enabled,
    backend: DEFAULT_VOICE_SETTINGS_STORED.backend,
    language: DEFAULT_VOICE_SETTINGS_STORED.language,
    apiBaseUrl: DEFAULT_VOICE_SETTINGS_STORED.apiBaseUrl,
    apiModel: DEFAULT_VOICE_SETTINGS_STORED.apiModel,
    providerAccountId: null,
    localCliPath: DEFAULT_VOICE_SETTINGS_STORED.localCliPath,
    localModelPath: DEFAULT_VOICE_SETTINGS_STORED.localModelPath,
    localExtraArgs: DEFAULT_VOICE_SETTINGS_STORED.localExtraArgs,
  };
  const raw = getUserSetting(userId, VOICE_STT_SETTINGS_KEY);
  if (!raw) {
    return { base: defaultsBase, enc: null, hint: null, hasLegacyField: false, legacyApiKey: undefined };
  }
  let parsed: Partial<VoiceSettingsStored> & { apiKeyEnc?: string | null; apiKeyHint?: string | null };
  try {
    parsed = JSON.parse(raw) as Partial<VoiceSettingsStored> & {
      apiKeyEnc?: string | null;
      apiKeyHint?: string | null;
    };
  } catch {
    return { base: defaultsBase, enc: null, hint: null, hasLegacyField: false, legacyApiKey: undefined };
  }

  return {
    base: {
      enabled: parsed.enabled === true,
      backend:
        parsed.backend === "api" || parsed.backend === "local-cli" || parsed.backend === "browser"
          ? parsed.backend
          : DEFAULT_VOICE_SETTINGS_STORED.backend,
      language: typeof parsed.language === "string" && parsed.language.trim() ? parsed.language.trim() : "auto",
      apiBaseUrl: typeof parsed.apiBaseUrl === "string" && parsed.apiBaseUrl.trim()
        ? parsed.apiBaseUrl.trim()
        : DEFAULT_VOICE_SETTINGS_STORED.apiBaseUrl,
      apiModel: typeof parsed.apiModel === "string" && parsed.apiModel.trim()
        ? parsed.apiModel.trim()
        : DEFAULT_VOICE_SETTINGS_STORED.apiModel,
      providerAccountId:
        typeof parsed.providerAccountId === "string" &&
        !parsed.providerAccountId.includes("..") &&
        PROVIDER_ACCOUNT_ID_RE.test(parsed.providerAccountId.trim())
          ? parsed.providerAccountId.trim()
          : null,
      localCliPath: typeof parsed.localCliPath === "string" ? parsed.localCliPath : "",
      localModelPath: typeof parsed.localModelPath === "string" ? parsed.localModelPath : "",
      localExtraArgs: typeof parsed.localExtraArgs === "string" ? parsed.localExtraArgs : "",
    },
    enc: typeof parsed.apiKeyEnc === "string" && parsed.apiKeyEnc.trim()
      ? parsed.apiKeyEnc.trim()
      : null,
    hint: typeof parsed.apiKeyHint === "string" && parsed.apiKeyHint.trim()
      ? parsed.apiKeyHint.trim()
      : null,
    hasLegacyField: "apiKey" in parsed,
    legacyApiKey: "apiKey" in parsed
      ? (typeof parsed.apiKey === "string" ? parsed.apiKey : null)
      : undefined,
  };
}

export function getUserVoiceSettingsStored(userId: string): VoiceSettingsStored {
  const raw = readRawVoiceSettings(userId);
  let migratedKey: ReturnType<typeof readVoiceApiKeyWithMigration>;
  try {
    migratedKey = readVoiceApiKeyWithMigration({
      apiKeyEnc: raw.enc,
      apiKey: raw.legacyApiKey,
    });
  } catch (error) {
    if (error instanceof VoiceError) {
      throw new VoiceSttError(error.status, error.code, error.message);
    }
    throw error;
  }

  const stored: VoiceSettingsStored = {
    ...raw.base,
    apiKey: migratedKey.plaintext,
    apiKeyEnc: migratedKey.apiKeyEnc,
    apiKeyHint: migratedKey.apiKeyHint,
  };

  if (migratedKey.migrated) {
    setUserSetting(userId, VOICE_STT_SETTINGS_KEY, JSON.stringify(toPersistedVoiceSettings(stored)));
  }
  return stored;
}

export function getUserVoiceSettingsPublic(userId: string): VoiceSettingsPublic {
  const raw = readRawVoiceSettings(userId);
  if (!raw.enc && raw.hasLegacyField) {
    try {
      return toPublicVoiceSettings(getUserVoiceSettingsStored(userId));
    } catch {
      /* surface non-secret fields without locking user out of recovery */
    }
  }
  return {
    ...raw.base,
    apiKeyConfigured: Boolean(raw.enc || raw.base.providerAccountId),
    apiKeyHint: raw.hint,
  };
}

export function setUserVoiceSettings(
  userId: string,
  input: unknown,
  opts: { relayOptions?: RelayStationsOptions } = {},
): VoiceSettingsPublic {
  const raw = readRawVoiceSettings(userId);
  const obj = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;

  let backend = raw.base.backend;
  if (obj.backend !== undefined) {
    if (obj.backend !== "api" && obj.backend !== "local-cli" && obj.backend !== "browser") {
      throw new VoiceSttError(400, "invalid_backend", "backend must be api, local-cli, or browser");
    }
    backend = obj.backend;
  }

  const nextProviderAccountId = obj.providerAccountId !== undefined
    ? normalizeProviderAccountId(obj.providerAccountId)
    : raw.base.providerAccountId;
  const hasManualKey = typeof obj.apiKey === "string" && obj.apiKey.trim().length > 0;
  if (nextProviderAccountId && hasManualKey) {
    throw new VoiceSttError(
      400,
      "invalid_request",
      "Cannot combine providerAccountId with a manual API key",
    );
  }

  let nextApiBaseUrl = obj.apiBaseUrl !== undefined
    ? validateUrl(obj.apiBaseUrl, DEFAULT_VOICE_SETTINGS_STORED.apiBaseUrl)
    : raw.base.apiBaseUrl;
  let apiKeyEnc = raw.enc;
  let apiKeyHint = raw.hint;

  if (nextProviderAccountId) {
    const resolved = resolveAudioRelayAccount(userId, nextProviderAccountId, opts.relayOptions);
    if (obj.apiBaseUrl !== undefined) {
      if (new URL(nextApiBaseUrl).origin !== new URL(resolved.station.codexUrl).origin) {
        throw new VoiceSttError(
          400,
          "origin_mismatch",
          "apiBaseUrl origin must match the linked provider account origin",
        );
      }
    } else {
      nextApiBaseUrl = resolved.station.codexUrl;
    }
    apiKeyEnc = null;
    apiKeyHint = null;
  } else if (obj.clearApiKey === true) {
    // Allow clearing or replacing a corrupted/tampered envelope without decrypting it first.
    apiKeyEnc = null;
    apiKeyHint = null;
  } else if (hasManualKey) {
    const cleaned = cleanSingleLine(obj.apiKey, 512, "apiKey", "");
    apiKeyEnc = encryptVoiceApiKey(cleaned);
    apiKeyHint = voiceApiKeyHintOf(cleaned);
  } else if (!raw.enc && raw.hasLegacyField) {
    const migrated = readVoiceApiKeyWithMigration({
      apiKeyEnc: null,
      apiKey: raw.legacyApiKey,
    });
    apiKeyEnc = migrated.apiKeyEnc;
    apiKeyHint = migrated.apiKeyHint;
  }

  const nextExtraArgs = cleanSingleLine(obj.localExtraArgs, 400, "localExtraArgs", raw.base.localExtraArgs);
  parseLocalExtraArgs(nextExtraArgs);

  const nextPersisted: VoiceSettingsPersisted = {
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : raw.base.enabled,
    backend,
    language: cleanSingleLine(obj.language, 32, "language", raw.base.language) || "auto",
    apiBaseUrl: nextApiBaseUrl,
    apiModel: cleanSingleLine(obj.apiModel, 128, "apiModel", raw.base.apiModel) || "whisper-1",
    providerAccountId: nextProviderAccountId,
    apiKeyEnc,
    apiKeyHint,
    localCliPath: cleanSingleLine(obj.localCliPath, 512, "localCliPath", raw.base.localCliPath),
    localModelPath: cleanSingleLine(obj.localModelPath, 512, "localModelPath", raw.base.localModelPath),
    localExtraArgs: nextExtraArgs,
  };

  setUserSetting(userId, VOICE_STT_SETTINGS_KEY, JSON.stringify(nextPersisted));
  const { apiKeyEnc: _omitEnc, ...publicFields } = nextPersisted;
  void _omitEnc;
  return {
    ...publicFields,
    apiKeyConfigured: Boolean(nextPersisted.apiKeyEnc || nextPersisted.providerAccountId),
  };
}

function findExecutableOnPath(
  names: readonly string[],
  envPath = process.env.PATH ?? "",
): string[] {
  const found: string[] = [];
  const dirs = envPath.split(path.delimiter).map((d) => d.trim()).filter(Boolean);
  const exts =
    process.platform === "win32"
      ? (process.env.PATHEXT || ".EXE;.CMD;.BAT").split(";").filter(Boolean)
      : [""];

  for (const name of names) {
    for (const dir of dirs) {
      for (const ext of exts) {
        const candidate = path.join(dir, name.endsWith(ext) ? name : `${name}${ext}`);
        try {
          if (fs.statSync(candidate).isFile()) {
            found.push(candidate);
            break;
          }
        } catch {
          /* continue scanning */
        }
      }
      if (found.some((p) => path.basename(p).toLowerCase().startsWith(name.toLowerCase()))) {
        break;
      }
    }
  }
  return found;
}

/**
 * Strictly read-only probe of already-installed local Whisper CLIs & model files.
 * Never downloads models, weights, or binaries automatically.
 */
export function probeLocalVoiceCli(settings?: {
  localCliPath?: string;
  localModelPath?: string;
  envPath?: string;
}): VoiceCliProbeResult {
  const configuredCli = (settings?.localCliPath ?? "").trim();
  const configuredExists = Boolean(
    configuredCli &&
      (() => {
        try {
          return fs.statSync(configuredCli).isFile();
        } catch {
          return false;
        }
      })(),
  );

  const availableBinaries = findExecutableOnPath(
    ["whisper-cli", "whisper", "faster-whisper"],
    settings?.envPath,
  );

  const detectedCliPath = configuredExists
    ? configuredCli
    : (availableBinaries[0] ?? null);

  const modelPath = (settings?.localModelPath ?? "").trim();
  const modelExists = Boolean(
    modelPath &&
      (() => {
        try {
          return fs.statSync(modelPath).isFile();
        } catch {
          return false;
        }
      })(),
  );

  return {
    detectedCliPath,
    availableBinaries: configuredExists
      ? [configuredCli, ...availableBinaries.filter((b) => b !== configuredCli)]
      : availableBinaries,
    modelExists,
    modelPath,
    canRunOffline: Boolean(detectedCliPath && (!modelPath || modelExists)),
    autoDownloadDisabled: true,
  };
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1";
  } catch {
    return false;
  }
}

function fileExtensionForMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes("wav")) return "wav";
  if (lower.includes("ogg")) return "ogg";
  if (lower.includes("mp4") || lower.includes("m4a")) return "m4a";
  if (lower.includes("mpeg") || lower.includes("mp3")) return "mp3";
  return "webm";
}

export type VoiceExecFileFn = (
  file: string,
  args: string[],
) => Promise<{ stdout: string; stderr: string }>;

export interface VoiceTranscribeDeps {
  fetchImpl?: typeof fetch;
  execFileFn?: VoiceExecFileFn;
  envPath?: string;
  relayOptions?: RelayStationsOptions;
}

export async function transcribeVoiceAudio(
  userId: string,
  input: VoiceTranscribeInput,
  deps: VoiceTranscribeDeps = {},
): Promise<VoiceTranscribeResult> {
  const settings = getUserVoiceSettingsStored(userId);
  if (!settings.enabled) {
    throw new VoiceSttError(
      409,
      "voice_disabled",
      "Voice input is disabled (opt-in setting is OFF). Enable Voice Input in Settings first.",
    );
  }

  if (settings.backend === "browser") {
    throw new VoiceSttError(
      400,
      "browser_backend_client_only",
      "Browser Web Speech runs client-side; switch backend to API or Local CLI for server transcription.",
    );
  }

  const rawB64 = String(input.audioBase64 ?? "").replace(/^data:[^;]+;base64,/, "").trim();
  if (!rawB64) {
    throw new VoiceSttError(400, "invalid_audio", "audioBase64 is required");
  }
  const buffer = Buffer.from(rawB64, "base64");
  if (buffer.byteLength === 0 || buffer.byteLength > MAX_VOICE_AUDIO_BYTES) {
    throw new VoiceSttError(
      400,
      "invalid_audio_size",
      `Audio payload must be between 1 byte and ${MAX_VOICE_AUDIO_BYTES} bytes`,
    );
  }

  const mimeType = (input.mimeType ?? "audio/webm").trim() || "audio/webm";
  const ext = fileExtensionForMime(mimeType);
  const lang = (input.language ?? settings.language).trim();
  const startedAt = Date.now();

  if (settings.backend === "api") {
    let effectiveBaseUrl = settings.apiBaseUrl;
    let effectiveApiKey = settings.apiKey.trim();
    if (settings.providerAccountId) {
      const resolved = resolveAudioRelayAccount(
        userId,
        settings.providerAccountId,
        deps.relayOptions,
      );
      if (new URL(effectiveBaseUrl).origin !== new URL(resolved.station.codexUrl).origin) {
        throw new VoiceSttError(
          400,
          "origin_mismatch",
          "apiBaseUrl origin does not match the linked provider account origin",
        );
      }
      effectiveBaseUrl = resolved.station.codexUrl;
      effectiveApiKey = resolved.apiKey.trim();
    }
    if (!effectiveApiKey && !isLoopbackUrl(effectiveBaseUrl)) {
      throw new VoiceSttError(
        400,
        "missing_api_key",
        "STT API key is required for non-local endpoints",
      );
    }
    const fetchFn = deps.fetchImpl ?? fetch;
    const form = new FormData();
    form.append("file", new Blob([buffer], { type: mimeType }), `recording.${ext}`);
    form.append("model", settings.apiModel);
    if (lang && lang !== "auto") {
      form.append("language", lang);
    }

    const headers: Record<string, string> = {};
    if (effectiveApiKey) {
      headers.Authorization = `Bearer ${effectiveApiKey}`;
    }

    const endpoint = `${effectiveBaseUrl.replace(/\/+$/, "")}/audio/transcriptions`;
    const response = await fetchFn(endpoint, {
      method: "POST",
      headers,
      body: form,
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });

    if (!response.ok) {
      const detail = redactVoiceSecret(
        (await response.text().catch(() => "")).slice(0, 300),
        effectiveApiKey,
      );
      throw new VoiceSttError(
        502,
        "stt_api_failed",
        `STT API returned ${response.status}: ${detail || response.statusText}`,
      );
    }

    const payload = (await response.json()) as { text?: unknown };
    const text = typeof payload.text === "string" ? payload.text.trim() : "";
    return {
      text,
      backend: "api",
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  }

  const probe = probeLocalVoiceCli({
    localCliPath: settings.localCliPath,
    localModelPath: settings.localModelPath,
    envPath: deps.envPath,
  });
  if (!probe.detectedCliPath) {
    throw new VoiceSttError(
      409,
      "local_cli_missing",
      "No installed local Whisper CLI found (automatic model downloads are disabled).",
    );
  }
  if (settings.localModelPath.trim() && !probe.modelExists) {
    throw new VoiceSttError(
      409,
      "local_model_missing",
      "Configured local STT model file does not exist (automatic model downloads are disabled).",
    );
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-voice-"));
  const audioFile = path.join(tempDir, `input.${ext}`);
  try {
    fs.writeFileSync(audioFile, buffer);
    const baseName = path.basename(probe.detectedCliPath).toLowerCase();
    const extra = parseLocalExtraArgs(settings.localExtraArgs);
    const args: string[] = [];

    if (baseName.includes("whisper-cli")) {
      if (settings.localModelPath.trim()) args.push("-m", settings.localModelPath.trim());
      if (lang && lang !== "auto") args.push("-l", lang);
      args.push("-nt", "-f", audioFile, ...extra);
    } else {
      args.push(audioFile, "--output_format", "txt", "--output_dir", tempDir);
      if (settings.localModelPath.trim()) args.push("--model", settings.localModelPath.trim());
      if (lang && lang !== "auto") args.push("--language", lang);
      args.push(...extra);
    }

    const runner: VoiceExecFileFn =
      deps.execFileFn ??
      (async (file, cmdArgs) => {
        const res = await execFileAsync(file, cmdArgs, {
          encoding: "utf8",
          timeout: LOCAL_CLI_TIMEOUT_MS,
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true,
        });
        return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
      });

    const out = await runner(probe.detectedCliPath, args);
    const txtPath = path.join(tempDir, "input.txt");
    const transcript = fs.existsSync(txtPath)
      ? fs.readFileSync(txtPath, "utf8").trim()
      : out.stdout.trim();

    return {
      text: transcript,
      backend: "local-cli",
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup */
    }
  }
}
