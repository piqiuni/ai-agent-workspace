import fs from "node:fs";
import net from "node:net";
import path from "node:path";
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
const MAX_GEMINI_INLINE_BYTES = 20 * 1024 * 1024;

export interface ParsedDiarizationResult {
  speakers: MeetingSpeaker[];
  segments: MeetingSegment[];
  durationMs: number;
}

export interface DiarizationDeps {
  fetchImpl?: typeof fetch;
  masterSecret?: Buffer;
  envPath?: string;
}

export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

function isBlockedPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function isBlockedPrivateIpv6(rawIp: string): boolean {
  const ip = rawIp.replace(/^\[|\]$/g, "").toLowerCase();
  if (ip === "::" || ip === "::1") return true;
  if (ip.startsWith("::ffff:")) {
    const mapped = ip.slice(7);
    return net.isIPv4(mapped) ? isBlockedPrivateIpv4(mapped) : true;
  }
  if (ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("ff")) return true;
  if (/^fe[89ab]/.test(ip)) return true;
  return false;
}

/**
 * Validates outbound meeting provider URLs to block SSRF against cloud metadata,
 * RFC1918 private networks, and non-HTTP schemes while permitting explicit loopback.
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
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!isLoopbackHostname(host)) {
    if (net.isIPv4(host) && isBlockedPrivateIpv4(host)) {
      throw new MeetingError(400, "ssrf_blocked", "Private or link-local IP endpoints are blocked");
    }
    if (net.isIPv6(host) && isBlockedPrivateIpv6(host)) {
      throw new MeetingError(400, "ssrf_blocked", "Private or link-local IPv6 endpoints are blocked");
    }
    if (host.endsWith(".local") || host.endsWith(".internal")) {
      throw new MeetingError(400, "ssrf_blocked", "Internal hostnames are blocked for cloud providers");
    }
  }
  return trimmed;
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
  const baseUrl = assertSafeProviderBaseUrl(cfg.apiBaseUrl);
  const apiKey = decryptMeetingApiKey(cfg.apiKeyEnc, deps.masterSecret);
  if (!apiKey && !isLoopbackHostname(new URL(baseUrl).hostname)) {
    throw new MeetingError(400, "missing_api_key", `API key is required for ${provider} endpoints`);
  }

  const fetchFn = deps.fetchImpl ?? fetch;
  const audioBuffer = fs.readFileSync(audioPath);

  if (provider === "deepgram") {
    const params = new URLSearchParams({
      model: cfg.model || "nova-2",
      smart_format: "true",
      diarize: "true",
      utterances: "true",
    });
    if (language && language !== "auto") params.set("language", language);
    const headers: Record<string, string> = { "Content-Type": mimeType };
    if (apiKey) headers.Authorization = `Token ${apiKey}`;

    const res = await fetchFn(`${baseUrl}/listen?${params.toString()}`, {
      method: "POST",
      headers,
      body: audioBuffer,
      redirect: "error",
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    if (!res.ok) {
      const detail = redactMeetingSecret((await res.text().catch(() => "")).slice(0, 300), apiKey);
      throw new MeetingError(502, "deepgram_failed", `Deepgram returned ${res.status}: ${detail || res.statusText}`);
    }
    return parseDeepgramResponse(await res.json());
  }

  if (provider === "openai-diarize") {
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

  if (audioBuffer.byteLength > MAX_GEMINI_INLINE_BYTES) {
    throw new MeetingError(
      413,
      "gemini_audio_too_large",
      `Gemini inline audio exceeds ${MAX_GEMINI_INLINE_BYTES} bytes; choose Deepgram or OpenAI diarize for longer recordings`,
    );
  }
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
}
