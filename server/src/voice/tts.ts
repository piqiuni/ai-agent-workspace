import {
  resolveRelayStationCredential,
  type RelayStationsOptions,
} from "../accounts/relayStations.js";
import { ProviderAccountError } from "../accounts/types.js";
import { redactVoiceSecret } from "./crypto.js";
import { getUserVoiceDuplexSettingsStored } from "./duplexConfig.js";
import {
  MAX_TTS_AUDIO_BYTES,
  MAX_TTS_TEXT_CHARS,
  TTS_TIMEOUT_MS,
  VOICE_DUPLEX_LIMITS,
  VOICE_TTS_BACKENDS,
  VOICE_TTS_FORMATS,
  VoiceError,
  type VoiceTtsBackend,
  type VoiceTtsFormat,
  type VoiceTtsRequest,
  type VoiceTtsResult,
} from "./types.js";
import {
  assertResolvedTtsAddresses,
  assertSafeTtsBaseUrl,
  isVoiceLoopbackHostname,
  type TtsDnsLookupFn,
} from "./urlPolicy.js";

const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const ALLOWED_AUDIO_MIME_PREFIXES = [
  "audio/",
  "application/octet-stream",
];

const MIME_BY_FORMAT: Record<VoiceTtsFormat, string> = {
  mp3: "audio/mpeg",
  opus: "audio/opus",
  wav: "audio/wav",
  aac: "audio/aac",
  flac: "audio/flac",
};

export interface VoiceTtsDeps {
  fetchImpl?: typeof fetch;
  lookupFn?: TtsDnsLookupFn;
  relayOptions?: RelayStationsOptions;
  timeoutMs?: number;
  maxAudioBytes?: number;
  signal?: AbortSignal;
}

function sanitizeTtsText(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new VoiceError(400, "invalid_tts_text", "text is required");
  }
  if (CONTROL_CHARS_RE.test(raw)) {
    throw new VoiceError(400, "invalid_tts_text", "text contains disallowed control characters");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new VoiceError(400, "invalid_tts_text", "text cannot be empty");
  }
  if (trimmed.length > MAX_TTS_TEXT_CHARS) {
    throw new VoiceError(
      400,
      "tts_text_too_long",
      `text exceeds maximum length of ${MAX_TTS_TEXT_CHARS} characters`,
    );
  }
  return trimmed;
}

function resolveCombinedSignal(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!external) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([timeoutSignal, external]);
  }
  return external;
}

async function readAudioBodyWithLimit(response: Response, maxBytes: number): Promise<Buffer> {
  const rawLength = response.headers.get("content-length");
  if (rawLength) {
    const parsed = Number(rawLength);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      throw new VoiceError(
        502,
        "tts_audio_too_large",
        `TTS audio payload exceeds maximum size of ${maxBytes} bytes`,
      );
    }
  }
  if (!response.body) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new VoiceError(
        502,
        "tts_audio_too_large",
        `TTS audio payload exceeds maximum size of ${maxBytes} bytes`,
      );
    }
    return buf;
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new VoiceError(
          502,
          "tts_audio_too_large",
          `TTS audio payload exceeds maximum size of ${maxBytes} bytes`,
        );
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

/**
 * Synthesizes assistant reply text using either the browser fallback contract
 * or an SSRF-guarded, size- and timeout-bounded OpenAI-compatible
 * `/audio/speech` proxy.
 */
export async function synthesizeVoiceSpeech(
  userId: string,
  input: VoiceTtsRequest,
  deps: VoiceTtsDeps = {},
): Promise<VoiceTtsResult> {
  const settings = getUserVoiceDuplexSettingsStored(userId);
  if (!settings.ttsEnabled) {
    throw new VoiceError(
      409,
      "tts_disabled",
      "Text-to-speech is disabled (opt-in setting is OFF). Enable TTS in Voice Settings first.",
    );
  }

  const text = sanitizeTtsText(input.text);
  const language = typeof input.language === "string" && input.language.trim()
    ? input.language.trim().slice(0, 32)
    : "auto";
  const voice = typeof input.voice === "string" && input.voice.trim()
    ? input.voice.trim().slice(0, 64)
    : settings.ttsVoice;
  const speed = input.speed !== undefined
    ? Number(input.speed)
    : settings.ttsSpeed;
  if (
    !Number.isFinite(speed) ||
    speed < VOICE_DUPLEX_LIMITS.ttsSpeed.min ||
    speed > VOICE_DUPLEX_LIMITS.ttsSpeed.max
  ) {
    throw new VoiceError(
      400,
      "validation_failed",
      `speed must be between ${VOICE_DUPLEX_LIMITS.ttsSpeed.min} and ${VOICE_DUPLEX_LIMITS.ttsSpeed.max}`,
    );
  }
  const format: VoiceTtsFormat = input.format ?? settings.ttsFormat;
  if (!(VOICE_TTS_FORMATS as readonly string[]).includes(format)) {
    throw new VoiceError(400, "validation_failed", "Unsupported TTS audio format");
  }
  const backend: VoiceTtsBackend = input.backend ?? settings.ttsBackend;
  if (!(VOICE_TTS_BACKENDS as readonly string[]).includes(backend)) {
    throw new VoiceError(400, "validation_failed", "Unsupported TTS backend");
  }

  const startedAt = Date.now();
  if (backend === "browser") {
    return {
      mode: "browser",
      backend: "browser",
      text,
      language,
      voice,
      speed,
      audioBase64: null,
      mimeType: null,
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  }

  let targetBaseUrl = settings.ttsApiBaseUrl;
  let effectiveApiKey = settings.ttsApiKey.trim();
  if (settings.ttsProviderAccountId) {
    let resolved;
    try {
      resolved = resolveRelayStationCredential(settings.ttsProviderAccountId, {
        ...deps.relayOptions,
        userId,
        requiredScope: "audio",
      });
    } catch (error) {
      if (error instanceof ProviderAccountError) {
        throw new VoiceError(error.status, error.code, error.message, settings.ttsFallbackToBrowser);
      }
      throw error;
    }
    const candidate = assertSafeTtsBaseUrl(
      settings.ttsApiBaseUrl || resolved.station.codexUrl,
      settings.ttsAllowLoopbackEndpoint,
    );
    if (candidate.origin !== new URL(resolved.station.codexUrl).origin) {
      throw new VoiceError(
        400,
        "origin_mismatch",
        "ttsApiBaseUrl origin does not match the linked provider account origin",
        false,
      );
    }
    targetBaseUrl = resolved.station.codexUrl;
    effectiveApiKey = resolved.apiKey.trim();
  }

  const baseUrl = assertSafeTtsBaseUrl(
    targetBaseUrl,
    settings.ttsAllowLoopbackEndpoint,
  );
  await assertResolvedTtsAddresses(
    baseUrl,
    settings.ttsAllowLoopbackEndpoint,
    deps.lookupFn,
  );

  const isLoopback = isVoiceLoopbackHostname(baseUrl.hostname);
  if (!effectiveApiKey && !isLoopback) {
    throw new VoiceError(
      400,
      "missing_tts_api_key",
      "TTS API key is required for non-loopback endpoints",
      settings.ttsFallbackToBrowser,
    );
  }

  const endpoint = `${baseUrl.toString().replace(/\/+$/, "")}/audio/speech`;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: MIME_BY_FORMAT[format],
  };
  if (effectiveApiKey) {
    headers.authorization = `Bearer ${effectiveApiKey}`;
  }

  const fetchFn = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? TTS_TIMEOUT_MS;
  const maxAudioBytes = deps.maxAudioBytes ?? MAX_TTS_AUDIO_BYTES;
  let response: Response;
  try {
    response = await fetchFn(endpoint, {
      method: "POST",
      headers,
      redirect: "manual",
      body: JSON.stringify({
        model: settings.ttsModel,
        input: text,
        voice,
        response_format: format,
        speed,
      }),
      signal: resolveCombinedSignal(timeoutMs, deps.signal),
    });
  } catch (error) {
    const isAbort = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    throw new VoiceError(
      isAbort ? 504 : 502,
      isAbort ? "tts_timeout" : "tts_upstream_error",
      redactVoiceSecret(
        isAbort ? "TTS upstream request timed out" : (error instanceof Error ? error.message : "TTS request failed"),
        effectiveApiKey,
      ),
      settings.ttsFallbackToBrowser,
    );
  }

  if (response.status >= 300 && response.status < 400) {
    throw new VoiceError(
      502,
      "tts_redirect_blocked",
      "TTS upstream redirects are disallowed",
      false,
    );
  }

  if (!response.ok) {
    const rawDetail = (await response.text().catch(() => "")).slice(0, 300);
    const safeDetail = redactVoiceSecret(rawDetail || response.statusText, effectiveApiKey);
    throw new VoiceError(
      502,
      "tts_api_failed",
      `TTS API returned ${response.status}: ${safeDetail}`,
      settings.ttsFallbackToBrowser,
    );
  }

  const rawContentType = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (
    !rawContentType ||
    !ALLOWED_AUDIO_MIME_PREFIXES.some((prefix) => rawContentType.startsWith(prefix))
  ) {
    throw new VoiceError(
      502,
      "invalid_tts_content_type",
      `TTS endpoint returned unexpected content-type: ${rawContentType || "missing"}`,
      false,
    );
  }

  const audioBuffer = await readAudioBodyWithLimit(response, maxAudioBytes);
  if (audioBuffer.byteLength === 0) {
    throw new VoiceError(
      502,
      "tts_empty_audio",
      "TTS endpoint returned an empty audio response",
      settings.ttsFallbackToBrowser,
    );
  }

  const mimeType = rawContentType && rawContentType.startsWith("audio/")
    ? rawContentType
    : MIME_BY_FORMAT[format];

  return {
    mode: "audio",
    backend: "openai-compatible",
    text,
    language,
    voice,
    speed,
    audioBase64: audioBuffer.toString("base64"),
    mimeType,
    durationMs: Math.max(0, Date.now() - startedAt),
  };
}
