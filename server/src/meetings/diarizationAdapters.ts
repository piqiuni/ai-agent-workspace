import dns from "node:dns/promises";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import {
  resolveRelayStationCredential,
  type RelayStationsOptions,
} from "../accounts/relayStations.js";
import { ProviderAccountError } from "../accounts/types.js";
import { classifyIpAddress } from "../modelGateway/urlPolicy.js";
import { decryptMeetingApiKey, redactMeetingSecret } from "./crypto.js";
import {
  MAX_MEETING_SEGMENTS,
  MAX_MEETING_TRANSCRIPT_CHARS,
  MeetingError,
  type MeetingByoProbeResult,
  type MeetingProviderId,
  type MeetingSegment,
  type MeetingSpeaker,
  type MeetingsSettingsStored,
} from "./types.js";

const API_TIMEOUT_MS = 120_000;
export const MAX_DEEPGRAM_AUDIO_BYTES = 200 * 1024 * 1024;
export const MAX_OPENAI_DIARIZE_BYTES = 25 * 1024 * 1024;
export const MAX_GEMINI_INLINE_BYTES = 20 * 1024 * 1024;

const METADATA_HOSTNAMES = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.google.com",
  "instance-data",
  "instance-data.ec2.internal",
]);

const PRIVATE_DNS_SUFFIXES = [
  ".internal",
  ".lan",
  ".local",
  ".home",
  ".home.arpa",
  ".corp",
  ".intranet",
];

export type MeetingDnsLookupFn = (hostname: string) => Promise<Array<{ address: string }>>;

export interface ParsedDiarizationResult {
  speakers: MeetingSpeaker[];
  segments: MeetingSegment[];
  durationMs: number;
}

export interface DiarizationDeps {
  userId?: string;
  relayOptions?: RelayStationsOptions;
  fetchImpl?: typeof fetch;
  lookupFn?: MeetingDnsLookupFn;
  masterSecret?: Buffer;
  envPath?: string;
}

function normalizeHostname(rawHostname: string): string {
  return rawHostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
}

export function isLoopbackHostname(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

/**
 * Validates outbound meeting provider URLs to block SSRF and cleartext API key
 * exposure. Requires HTTPS for non-loopback hosts, rejects query/hash fragments,
 * blocks metadata/private suffixes, and delegates IP checks to classifyIpAddress.
 */
export function assertSafeProviderBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  if (!trimmed) {
    throw new MeetingError(400, "invalid_api_url", "Provider apiBaseUrl is required");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new MeetingError(400, "invalid_api_url", "apiBaseUrl must be a valid HTTP or HTTPS URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new MeetingError(400, "invalid_api_url", "apiBaseUrl protocol must be http or https");
  }
  if (parsed.username || parsed.password) {
    throw new MeetingError(400, "invalid_api_url", "apiBaseUrl cannot include embedded credentials");
  }
  if (parsed.search || parsed.hash) {
    throw new MeetingError(400, "invalid_api_url", "apiBaseUrl cannot include query or hash components");
  }
  const host = normalizeHostname(parsed.hostname);
  if (!host) {
    throw new MeetingError(400, "invalid_api_url", "apiBaseUrl hostname is missing");
  }
  const loopback = isLoopbackHostname(host);
  if (parsed.protocol !== "https:" && !loopback) {
    throw new MeetingError(
      400,
      "insecure_provider_url",
      "HTTPS is required for non-loopback diarization endpoints",
    );
  }
  if (
    METADATA_HOSTNAMES.has(host) ||
    PRIVATE_DNS_SUFFIXES.some((suffix) => host.endsWith(suffix))
  ) {
    throw new MeetingError(400, "ssrf_blocked", "Internal or metadata hostnames are blocked");
  }
  const ipScope = classifyIpAddress(host);
  if (ipScope !== "invalid") {
    const allowed = loopback ? ipScope === "loopback" : ipScope === "public";
    if (!allowed) {
      throw new MeetingError(400, "ssrf_blocked", "Private, reserved, or link-local IP endpoints are blocked");
    }
  }
  return trimmed;
}

/**
 * Pre-flight DNS verification before dialing a provider host so DNS rebinding
 * or private/metadata A/AAAA records cannot bypass assertSafeProviderBaseUrl.
 */
export async function assertResolvedProviderHost(
  rawUrl: string,
  lookupFn?: MeetingDnsLookupFn,
): Promise<string> {
  const safeBaseUrl = assertSafeProviderBaseUrl(rawUrl);
  const host = normalizeHostname(new URL(safeBaseUrl).hostname);
  if (classifyIpAddress(host) !== "invalid") {
    return safeBaseUrl;
  }
  const loopback = isLoopbackHostname(host);
  const resolver: MeetingDnsLookupFn =
    lookupFn ?? (async (hostname) => dns.lookup(hostname, { all: true, verbatim: true }));
  let addresses: Array<{ address: string }>;
  try {
    addresses = await resolver(host);
  } catch {
    throw new MeetingError(502, "dns_lookup_failed", "Could not resolve provider hostname");
  }
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new MeetingError(400, "ssrf_blocked", "Provider hostname did not resolve to any permitted address");
  }
  for (const entry of addresses) {
    const scope = classifyIpAddress(entry?.address ?? "");
    const allowed = loopback ? scope === "loopback" : scope === "public";
    if (!allowed) {
      throw new MeetingError(400, "ssrf_blocked", "Provider hostname resolved to a blocked IP address");
    }
  }
  return safeBaseUrl;
}

function normalizeSpeakerKey(raw: unknown, fallbackIndex = 0): string {
  const value = String(raw ?? fallbackIndex).trim();
  const cleaned = value.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 32);
  if (!cleaned) return `speaker_${fallbackIndex}`;
  return cleaned.startsWith("speaker_") ? cleaned : `speaker_${cleaned}`;
}

function finalizeParsedSegments(
  rawSegments: Array<{
    speakerKey: string;
    speakerLabel?: string;
    startMs: number;
    endMs: number;
    text: string;
    confidence?: number | null;
  }>,
  explicitDurationMs = 0,
): ParsedDiarizationResult {
  const speakerMap = new Map<string, MeetingSpeaker>();
  const segments: MeetingSegment[] = [];
  let totalChars = 0;

  for (const item of rawSegments) {
    if (segments.length >= MAX_MEETING_SEGMENTS) break;
    const text = item.text.trim();
    if (!text) continue;
    if (totalChars + text.length > MAX_MEETING_TRANSCRIPT_CHARS) break;
    totalChars += text.length;

    const speakerId = normalizeSpeakerKey(item.speakerKey, speakerMap.size);
    if (!speakerMap.has(speakerId)) {
      const idx = speakerMap.size;
      const defaultLabel = item.speakerLabel?.trim() || `Speaker ${idx + 1}`;
      speakerMap.set(speakerId, {
        id: speakerId,
        label: defaultLabel.slice(0, 64),
        colorIndex: idx % 6,
      });
    }
    const startMs = Math.max(0, Math.round(Number.isFinite(item.startMs) ? item.startMs : 0));
    const endMs = Math.max(startMs, Math.round(Number.isFinite(item.endMs) ? item.endMs : startMs));
    segments.push({
      id: `seg_${segments.length}`,
      seq: segments.length,
      speakerId,
      startMs,
      endMs,
      text,
      confidence: typeof item.confidence === "number" && Number.isFinite(item.confidence)
        ? Math.max(0, Math.min(1, item.confidence))
        : null,
    });
  }

  const maxEndMs = segments.reduce((acc, s) => Math.max(acc, s.endMs), 0);
  const durationMs = Math.max(Math.round(explicitDurationMs || 0), maxEndMs);
  return {
    speakers: [...speakerMap.values()],
    segments,
    durationMs,
  };
}

/** Parses Deepgram `/v1/listen?diarize=true` JSON responses (utterances or words fallback). */
export function parseDeepgramResponse(payload: unknown): ParsedDiarizationResult {
  const root = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  const metadata = (root.metadata && typeof root.metadata === "object" ? root.metadata : {}) as Record<string, unknown>;
  const durationMs = typeof metadata.duration === "number" ? metadata.duration * 1000 : 0;
  const results = (root.results && typeof root.results === "object" ? root.results : {}) as Record<string, unknown>;

  if (Array.isArray(results.utterances) && results.utterances.length > 0) {
    const items = results.utterances
      .filter((u): u is Record<string, unknown> => Boolean(u) && typeof u === "object")
      .map((u) => ({
        speakerKey: String(u.speaker ?? 0),
        startMs: Number(u.start ?? 0) * 1000,
        endMs: Number(u.end ?? 0) * 1000,
        text: String(u.transcript ?? ""),
        confidence: typeof u.confidence === "number" ? u.confidence : null,
      }));
    return finalizeParsedSegments(items, durationMs);
  }

  const channels = Array.isArray(results.channels) ? results.channels : [];
  const firstChannel = (channels[0] && typeof channels[0] === "object" ? channels[0] : {}) as Record<string, unknown>;
  const alternatives = Array.isArray(firstChannel.alternatives) ? firstChannel.alternatives : [];
  const alt = (alternatives[0] && typeof alternatives[0] === "object" ? alternatives[0] : {}) as Record<string, unknown>;
  const words = Array.isArray(alt.words) ? alt.words : [];

  if (words.length > 0) {
    const grouped: Array<{
      speakerKey: string;
      startMs: number;
      endMs: number;
      text: string;
      confidence: number | null;
    }> = [];
    for (const raw of words) {
      if (!raw || typeof raw !== "object") continue;
      const w = raw as Record<string, unknown>;
      const speakerKey = String(w.speaker ?? 0);
      const token = String(w.punctuated_word ?? w.word ?? "").trim();
      if (!token) continue;
      const startMs = Number(w.start ?? 0) * 1000;
      const endMs = Number(w.end ?? startMs / 1000) * 1000;
      const last = grouped[grouped.length - 1];
      if (last && last.speakerKey === speakerKey) {
        last.text = `${last.text} ${token}`;
        last.endMs = Math.max(last.endMs, endMs);
      } else {
        grouped.push({
          speakerKey,
          startMs,
          endMs,
          text: token,
          confidence: typeof w.confidence === "number" ? w.confidence : null,
        });
      }
    }
    return finalizeParsedSegments(grouped, durationMs);
  }

  const transcript = typeof alt.transcript === "string" ? alt.transcript.trim() : "";
  if (transcript) {
    return finalizeParsedSegments(
      [{ speakerKey: "0", startMs: 0, endMs: durationMs, text: transcript, confidence: null }],
      durationMs,
    );
  }
  return { speakers: [], segments: [], durationMs: Math.round(durationMs) };
}

/** Parses OpenAI `/v1/audio/transcriptions` `diarized_json` / `verbose_json` responses. */
export function parseOpenAiDiarizeResponse(payload: unknown): ParsedDiarizationResult {
  const root = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  const durationMs = typeof root.duration === "number" ? root.duration * 1000 : 0;

  if (Array.isArray(root.segments) && root.segments.length > 0) {
    const items = root.segments
      .filter((s): s is Record<string, unknown> => Boolean(s) && typeof s === "object")
      .map((s) => {
        const rawSpeaker = typeof s.speaker === "string" && s.speaker.trim() ? s.speaker.trim() : "0";
        return {
          speakerKey: rawSpeaker,
          speakerLabel: /[A-Za-z\u4e00-\u9fff]/.test(rawSpeaker) ? rawSpeaker : undefined,
          startMs: Number(s.start ?? 0) * 1000,
          endMs: Number(s.end ?? 0) * 1000,
          text: String(s.text ?? ""),
          confidence: null,
        };
      });
    return finalizeParsedSegments(items, durationMs);
  }

  const text = typeof root.text === "string" ? root.text.trim() : "";
  if (text) {
    return finalizeParsedSegments(
      [{ speakerKey: "0", startMs: 0, endMs: durationMs, text, confidence: null }],
      durationMs,
    );
  }
  return { speakers: [], segments: [], durationMs: Math.round(durationMs) };
}

/** Parses Gemini `generateContent` responses containing a JSON array of diarized turns. */
export function parseGeminiAudioResponse(payload: unknown): ParsedDiarizationResult {
  const root = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  const candidates = Array.isArray(root.candidates) ? root.candidates : [];
  const first = (candidates[0] && typeof candidates[0] === "object" ? candidates[0] : {}) as Record<string, unknown>;
  const content = (first.content && typeof first.content === "object" ? first.content : {}) as Record<string, unknown>;
  const parts = Array.isArray(content.parts) ? content.parts : [];
  const combinedText = parts
    .filter((p): p is Record<string, unknown> => Boolean(p) && typeof p === "object")
    .map((p) => (typeof p.text === "string" ? p.text : ""))
    .join("\n")
    .trim();

  if (!combinedText) {
    throw new MeetingError(502, "diarization_empty_response", "Gemini returned no transcript text");
  }
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(combinedText);
  const candidateJson = (fenced?.[1] ?? combinedText).trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidateJson);
  } catch {
    throw new MeetingError(502, "diarization_parse_failed", "Gemini diarization output was not valid JSON");
  }
  const list = Array.isArray(parsed)
    ? parsed
    : (parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).segments)
        ? (parsed as Record<string, unknown>).segments as unknown[]
        : null);
  if (!list) {
    throw new MeetingError(502, "diarization_parse_failed", "Gemini diarization JSON must be an array or { segments: [] }");
  }

  const items = list
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    .map((item, idx) => {
      const speakerRaw = String(item.speaker ?? `Speaker ${idx + 1}`).trim();
      const startMs =
        typeof item.startMs === "number"
          ? item.startMs
          : typeof item.start === "number"
            ? item.start * 1000
            : 0;
      const endMs =
        typeof item.endMs === "number"
          ? item.endMs
          : typeof item.end === "number"
            ? item.end * 1000
            : startMs;
      return {
        speakerKey: speakerRaw,
        speakerLabel: speakerRaw,
        startMs,
        endMs,
        text: String(item.text ?? ""),
        confidence: null,
      };
    });
  return finalizeParsedSegments(items, 0);
}

function findExecutablesOnPath(names: readonly string[], envPath = process.env.PATH ?? ""): string[] {
  const found: string[] = [];
  const dirs = envPath.split(path.delimiter).map((d) => d.trim()).filter(Boolean);
  const exts =
    process.platform === "win32"
      ? (process.env.PATHEXT || ".EXE;.CMD;.BAT").split(";").filter(Boolean)
      : [""];

  for (const name of names) {
    for (const dir of dirs) {
      let matched = false;
      for (const ext of exts) {
        const candidate = path.join(dir, name.toLowerCase().endsWith(ext.toLowerCase()) ? name : `${name}${ext}`);
        try {
          if (fs.statSync(candidate).isFile()) {
            found.push(candidate);
            matched = true;
            break;
          }
        } catch {
          /* continue scanning */
        }
      }
      if (matched) break;
    }
  }
  return found;
}

/**
 * Strictly read-only BYO probe for user-installed local diarization CLIs
 * (WhisperX / sherpa-onnx / Whisper). Never downloads binaries or models.
 */
export function probeLocalDiarizationCli(options: {
  localCliPath?: string;
  localModelPath?: string;
  envPath?: string;
} = {}): MeetingByoProbeResult {
  const configuredCli = (options.localCliPath ?? "").trim();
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
  const availableBinaries = findExecutablesOnPath(
    ["whisperx", "sherpa-onnx-offline-speaker-diarization", "sherpa-onnx", "whisper-cli", "whisper"],
    options.envPath,
  );
  const detectedCliPath = configuredExists ? configuredCli : (availableBinaries[0] ?? null);
  const modelPath = (options.localModelPath ?? "").trim();
  const modelExists = Boolean(
    modelPath &&
      (() => {
        try {
          const stat = fs.statSync(modelPath);
          return stat.isFile() || stat.isDirectory();
        } catch {
          return false;
        }
      })(),
  );
  const canRunOffline = Boolean(detectedCliPath && (!modelPath || modelExists));
  return {
    detectedCliPath,
    availableBinaries: configuredExists
      ? [configuredCli, ...availableBinaries.filter((b) => b !== configuredCli)]
      : availableBinaries,
    modelPath,
    modelExists,
    canRunOffline,
    autoDownloadDisabled: true,
    note: canRunOffline
      ? "Local BYO CLI detected; automatic model downloads remain disabled (execution runner scheduled for Phase 3)."
      : "No ready local BYO diarization CLI/model detected; automatic downloads are disabled.",
  };
}

export async function runDiarizationAdapter(
  provider: MeetingProviderId,
  settings: MeetingsSettingsStored,
  audioPath: string,
  mimeType: string,
  language: string,
  deps: DiarizationDeps = {},
): Promise<ParsedDiarizationResult> {
  if (provider === "local-cli") {
    const probe = probeLocalDiarizationCli({
      localCliPath: settings.localCliPath,
      localModelPath: settings.localModelPath,
      envPath: deps.envPath,
    });
    throw new MeetingError(
      409,
      "local_cli_phase3_only",
      probe.canRunOffline
        ? "BYO local CLI detected, but offline diarization execution is scheduled for Phase 3 (autoDownloadDisabled: true). Use a cloud provider for Phase 1."
        : "No local BYO WhisperX/sherpa-onnx CLI found (autoDownloadDisabled: true). Configure a cloud provider or install BYO tools manually.",
      { probe },
    );
  }

  const cfg = settings.providers[provider];
  let candidateBaseUrl = cfg.apiBaseUrl;
  let apiKey: string;
  if (cfg.providerAccountId) {
    if (!deps.userId) {
      throw new MeetingError(
        400,
        "missing_user_id",
        "User context is required to resolve linked provider account",
      );
    }
    let resolved;
    try {
      resolved = resolveRelayStationCredential(cfg.providerAccountId, {
        ...deps.relayOptions,
        userId: deps.userId,
        requiredScope: "audio",
      });
    } catch (error) {
      if (error instanceof ProviderAccountError) {
        throw new MeetingError(error.status, error.code, error.message);
      }
      throw error;
    }
    candidateBaseUrl = cfg.apiBaseUrl || resolved.station.codexUrl;
    const safeCandidate = assertSafeProviderBaseUrl(candidateBaseUrl);
    if (new URL(safeCandidate).origin !== new URL(resolved.station.baseUrl).origin) {
      throw new MeetingError(
        400,
        "origin_mismatch",
        "Provider base URL origin does not match linked provider account",
      );
    }
    apiKey = resolved.apiKey;
  } else {
    apiKey = decryptMeetingApiKey(cfg.apiKeyEnc, deps.masterSecret);
  }
  const baseUrl = await assertResolvedProviderHost(candidateBaseUrl, deps.lookupFn);
  if (!apiKey && !isLoopbackHostname(new URL(baseUrl).hostname)) {
    throw new MeetingError(400, "missing_api_key", `API key is required for ${provider} endpoints`);
  }

  const audioSize = fs.statSync(audioPath).size;
  const fetchFn = deps.fetchImpl ?? fetch;

  try {
    if (provider === "deepgram") {
      if (audioSize > MAX_DEEPGRAM_AUDIO_BYTES) {
        throw new MeetingError(
          413,
          "deepgram_audio_too_large",
          `Deepgram audio exceeds ${MAX_DEEPGRAM_AUDIO_BYTES} bytes`,
        );
      }
      const params = new URLSearchParams({
        model: cfg.model || "nova-2",
        smart_format: "true",
        diarize: "true",
        utterances: "true",
      });
      if (language && language !== "auto") params.set("language", language);
      const headers: Record<string, string> = {
        "Content-Type": mimeType,
        "Content-Length": String(audioSize),
      };
      if (apiKey) headers.Authorization = `Token ${apiKey}`;

      const bodyStream = Readable.toWeb(fs.createReadStream(audioPath)) as unknown as NonNullable<RequestInit["body"]>;
      const res = await fetchFn(`${baseUrl}/listen?${params.toString()}`, {
        method: "POST",
        headers,
        body: bodyStream,
        redirect: "error",
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
        ...({ duplex: "half" } as RequestInit),
      });
      if (!res.ok) {
        const detail = redactMeetingSecret((await res.text().catch(() => "")).slice(0, 300), apiKey);
        throw new MeetingError(502, "deepgram_failed", `Deepgram returned ${res.status}: ${detail || res.statusText}`);
      }
      return parseDeepgramResponse(await res.json());
    }

    if (provider === "openai-diarize") {
      if (audioSize > MAX_OPENAI_DIARIZE_BYTES) {
        throw new MeetingError(
          413,
          "openai_audio_too_large",
          `OpenAI diarize audio exceeds ${MAX_OPENAI_DIARIZE_BYTES} bytes; choose Deepgram for longer recordings`,
        );
      }
      const audioBuffer = await fs.promises.readFile(audioPath);
      const form = new FormData();
      form.append("file", new Blob([audioBuffer], { type: mimeType }), path.basename(audioPath));
      form.append("model", cfg.model || "gpt-4o-transcribe-diarize");
      form.append("response_format", "verbose_json");
      if (language && language !== "auto") form.append("language", language);
      const headers: Record<string, string> = {};
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

      const res = await fetchFn(`${baseUrl}/audio/transcriptions`, {
        method: "POST",
        headers,
        body: form,
        redirect: "error",
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
      if (!res.ok) {
        const detail = redactMeetingSecret((await res.text().catch(() => "")).slice(0, 300), apiKey);
        throw new MeetingError(502, "openai_diarize_failed", `OpenAI diarize returned ${res.status}: ${detail || res.statusText}`);
      }
      return parseOpenAiDiarizeResponse(await res.json());
    }

    if (audioSize > MAX_GEMINI_INLINE_BYTES) {
      throw new MeetingError(
        413,
        "gemini_audio_too_large",
        `Gemini inline audio exceeds ${MAX_GEMINI_INLINE_BYTES} bytes; choose Deepgram or OpenAI diarize for longer recordings`,
      );
    }
    const audioBuffer = await fs.promises.readFile(audioPath);
    const model = encodeURIComponent(cfg.model || "gemini-2.0-flash");
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (apiKey) headers["x-goog-api-key"] = apiKey;

    const prompt = [
      "Transcribe this meeting audio with speaker diarization.",
      language && language !== "auto" ? `Language hint: ${language}.` : "",
      'Return ONLY a JSON array of objects: [{"speaker":"Speaker 1","startMs":0,"endMs":1500,"text":"..."}].',
    ].filter(Boolean).join(" ");

    const res = await fetchFn(`${baseUrl}/models/${model}:generateContent`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        contents: [
          {
            role: "user",
            parts: [
              { text: prompt },
              { inline_data: { mime_type: mimeType, data: audioBuffer.toString("base64") } },
            ],
          },
        ],
        generationConfig: { responseMimeType: "application/json" },
      }),
      redirect: "error",
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    if (!res.ok) {
      const detail = redactMeetingSecret((await res.text().catch(() => "")).slice(0, 300), apiKey);
      throw new MeetingError(502, "gemini_audio_failed", `Gemini audio returned ${res.status}: ${detail || res.statusText}`);
    }
    return parseGeminiAudioResponse(await res.json());
  } catch (error) {
    if (error instanceof MeetingError) throw error;
    const raw = error instanceof Error ? error.message : String(error ?? "Provider request failed");
    throw new MeetingError(502, "diarization_network_failed", redactMeetingSecret(raw, apiKey));
  }
}
