import net from "node:net";
import { redactSecret } from "./crypto.js";
import {
  IMAGE_STUDIO_MAX_IMAGE_BYTES,
  IMAGE_STUDIO_MAX_REDIRECTS,
  IMAGE_STUDIO_REQUEST_TIMEOUT_MS,
  ImageStudioError,
  type ImageStudioNormalizedParams,
} from "./types.js";

export interface ProviderGeneratedImage {
  data: Buffer;
  mime: string;
  ext: string;
  revisedPrompt: string | null;
}

export interface DetectedImageFormat {
  mime: string;
  ext: string;
}

/** Validates image binary magic bytes so spoofed MIME types are never saved. */
export function detectImageFormat(data: Buffer): DetectedImageFormat | null {
  if (data.byteLength < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[4] === 0x0d &&
    data[5] === 0x0a &&
    data[6] === 0x1a &&
    data[7] === 0x0a
  ) {
    return { mime: "image/png", ext: "png" };
  }
  // JPEG: FF D8 FF
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return { mime: "image/jpeg", ext: "jpg" };
  }
  // GIF: GIF87a / GIF89a
  if (
    data[0] === 0x47 &&
    data[1] === 0x49 &&
    data[2] === 0x46 &&
    data[3] === 0x38 &&
    (data[4] === 0x37 || data[4] === 0x39) &&
    data[5] === 0x61
  ) {
    return { mime: "image/gif", ext: "gif" };
  }
  // WEBP: RIFF....WEBP
  if (
    data[0] === 0x52 &&
    data[1] === 0x49 &&
    data[2] === 0x46 &&
    data[3] === 0x46 &&
    data[8] === 0x57 &&
    data[9] === 0x45 &&
    data[10] === 0x42 &&
    data[11] === 0x50
  ) {
    return { mime: "image/webp", ext: "webp" };
  }
  return null;
}

export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

function isBlockedPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map((segment) => Number(segment));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isBlockedPrivateIpv6(rawIp: string): boolean {
  const ip = rawIp.replace(/^\[|\]$/g, "").toLowerCase();
  if (ip === "::" || ip === "::1") return true;
  if (ip.startsWith("::ffff:")) {
    const mapped = ip.slice(7);
    if (net.isIPv4(mapped)) return isBlockedPrivateIpv4(mapped);
    return true;
  }
  if (ip.startsWith("fc") || ip.startsWith("fd")) return true; // ULA fc00::/7
  if (
    ip.startsWith("fe8") ||
    ip.startsWith("fe9") ||
    ip.startsWith("fea") ||
    ip.startsWith("feb")
  ) {
    return true; // link-local fe80::/10
  }
  if (ip.startsWith("ff")) return true; // multicast
  return false;
}

export function assertSafeDownloadUrl(rawUrl: string, apiBaseUrl: string): URL {
  let target: URL;
  try {
    target = new URL(rawUrl);
  } catch {
    throw new ImageStudioError(502, "invalid_image_url", "Provider returned an invalid image URL");
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    throw new ImageStudioError(
      502,
      "blocked_image_url",
      "Provider image URL must use http or https protocol",
    );
  }
  if (target.username || target.password) {
    throw new ImageStudioError(
      502,
      "blocked_image_url",
      "Provider image URL cannot embed credentials",
    );
  }

  let baseHost = "";
  let baseIsLoopback = false;
  try {
    const base = new URL(apiBaseUrl);
    baseHost = base.hostname.toLowerCase();
    baseIsLoopback = isLoopbackHostname(baseHost);
  } catch {
    baseIsLoopback = false;
  }

  const hostname = target.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const sameConfiguredLoopback = baseIsLoopback && hostname === baseHost.replace(/^\[|\]$/g, "");

  if (sameConfiguredLoopback) {
    return target;
  }

  if (
    isLoopbackHostname(hostname) ||
    hostname === "metadata.google.internal" ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal")
  ) {
    throw new ImageStudioError(
      502,
      "blocked_image_url",
      "Blocked image download from private or loopback host",
    );
  }

  const ipVersion = net.isIP(hostname);
  if (ipVersion === 4 && isBlockedPrivateIpv4(hostname)) {
    throw new ImageStudioError(
      502,
      "blocked_image_url",
      "Blocked image download from private or metadata IPv4 address",
    );
  }
  if (ipVersion === 6 && isBlockedPrivateIpv6(hostname)) {
    throw new ImageStudioError(
      502,
      "blocked_image_url",
      "Blocked image download from private or loopback IPv6 address",
    );
  }

  return target;
}

async function readResponseWithLimit(response: Response, maxBytes: number): Promise<Buffer> {
  const rawLength = response.headers.get("content-length");
  if (rawLength) {
    const parsed = Number(rawLength);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      throw new ImageStudioError(
        502,
        "image_too_large",
        `Generated image exceeds maximum allowed size of ${maxBytes} bytes`,
      );
    }
  }
  if (!response.body) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new ImageStudioError(
        502,
        "image_too_large",
        `Generated image exceeds maximum allowed size of ${maxBytes} bytes`,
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
        await reader.cancel().catch(() => {});
        throw new ImageStudioError(
          502,
          "image_too_large",
          `Generated image exceeds maximum allowed size of ${maxBytes} bytes`,
        );
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

export async function downloadSafeImage(
  rawUrl: string,
  apiBaseUrl: string,
  fetchImpl: typeof fetch,
  apiKey?: string,
): Promise<ProviderGeneratedImage> {
  let currentUrl = assertSafeDownloadUrl(rawUrl, apiBaseUrl).toString();
  for (let redirects = 0; redirects <= IMAGE_STUDIO_MAX_REDIRECTS; redirects += 1) {
    const response = await fetchImpl(currentUrl, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(IMAGE_STUDIO_REQUEST_TIMEOUT_MS),
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location || redirects >= IMAGE_STUDIO_MAX_REDIRECTS) {
        throw new ImageStudioError(
          502,
          "image_redirect_limit",
          "Provider image URL exceeded allowed redirect limit",
        );
      }
      const nextUrl = new URL(location, currentUrl).toString();
      currentUrl = assertSafeDownloadUrl(nextUrl, apiBaseUrl).toString();
      continue;
    }

    if (!response.ok) {
      throw new ImageStudioError(
        502,
        "image_download_failed",
        `Failed to download generated image (HTTP ${response.status})`,
      );
    }

    const data = await readResponseWithLimit(response, IMAGE_STUDIO_MAX_IMAGE_BYTES);
    const format = detectImageFormat(data);
    if (!format) {
      throw new ImageStudioError(
        502,
        "invalid_image_format",
        "Downloaded image failed magic-byte format validation (PNG, JPEG, WEBP, GIF only)",
      );
    }
    return { data, mime: format.mime, ext: format.ext, revisedPrompt: null };
  }

  throw new ImageStudioError(
    502,
    "image_download_failed",
    redactSecret("Unable to download generated image", apiKey),
  );
}

function decodeAndValidateBase64Image(
  rawBase64: string,
  revisedPrompt: string | null,
): ProviderGeneratedImage {
  const cleaned = rawBase64.replace(/^data:[^;]+;base64,/, "").trim();
  if (!cleaned) {
    throw new ImageStudioError(502, "invalid_image_data", "Provider returned empty image data");
  }
  const data = Buffer.from(cleaned, "base64");
  if (data.byteLength === 0 || data.byteLength > IMAGE_STUDIO_MAX_IMAGE_BYTES) {
    throw new ImageStudioError(
      502,
      "image_too_large",
      `Generated image must be between 1 byte and ${IMAGE_STUDIO_MAX_IMAGE_BYTES} bytes`,
    );
  }
  const format = detectImageFormat(data);
  if (!format) {
    throw new ImageStudioError(
      502,
      "invalid_image_format",
      "Generated image failed magic-byte format validation (PNG, JPEG, WEBP, GIF only)",
    );
  }
  return { data, mime: format.mime, ext: format.ext, revisedPrompt };
}

function providerError(status: number, detail: string, apiKey: string): ImageStudioError {
  const cleanDetail = redactSecret(detail, apiKey).slice(0, 320);
  return new ImageStudioError(
    502,
    "provider_api_failed",
    `Image provider returned HTTP ${status}${cleanDetail ? `: ${cleanDetail}` : ""}`,
  );
}

export function buildOpenAiImagePayload(
  params: ImageStudioNormalizedParams,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: params.model,
    prompt: params.prompt,
    n: params.n,
  };
  if (params.size) body.size = params.size;
  if (params.quality && params.quality !== "auto") body.quality = params.quality;
  if (params.style) body.style = params.style;
  if (params.responseFormat) body.response_format = params.responseFormat;
  if (params.negativePrompt) body.negative_prompt = params.negativePrompt;
  if (params.seed !== null) body.seed = params.seed;
  if (params.steps !== null) body.steps = params.steps;
  if (params.guidanceScale !== null) body.guidance_scale = params.guidanceScale;
  for (const [k, v] of Object.entries(params.extraParams)) {
    if (v !== undefined) body[k] = v;
  }
  return body;
}

export function buildGeminiImagenPayload(
  params: ImageStudioNormalizedParams,
): Record<string, unknown> {
  const parameters: Record<string, unknown> = {
    sampleCount: params.n,
  };
  if (params.aspectRatio) parameters.aspectRatio = params.aspectRatio;
  if (params.negativePrompt) parameters.negativePrompt = params.negativePrompt;
  if (params.seed !== null) parameters.seed = params.seed;
  if (params.guidanceScale !== null) parameters.guidanceScale = params.guidanceScale;
  for (const [k, v] of Object.entries(params.extraParams)) {
    if (v !== undefined) parameters[k] = v;
  }
  return {
    instances: [{ prompt: params.prompt }],
    parameters,
  };
}

export function buildGeminiGenerateContentPayload(
  params: ImageStudioNormalizedParams,
): Record<string, unknown> {
  const textParts = [params.prompt];
  if (params.negativePrompt) {
    textParts.push(`Avoid: ${params.negativePrompt}`);
  }
  const generationConfig: Record<string, unknown> = {
    responseModalities: ["IMAGE", "TEXT"],
  };
  if (params.seed !== null) generationConfig.seed = params.seed;
  if (params.n > 1) generationConfig.candidateCount = params.n;
  for (const [k, v] of Object.entries(params.extraParams)) {
    if (v !== undefined) generationConfig[k] = v;
  }
  const parts: Array<Record<string, unknown>> = (params.referenceImages ?? []).map((img) => ({
    inlineData: {
      mimeType: img.mime,
      data: img.bytes.toString("base64"),
    },
  }));
  parts.push({ text: textParts.join("\n\n") });
  return {
    contents: [{ parts }],
    generationConfig,
  };
}

export async function invokeImageProvider(
  params: ImageStudioNormalizedParams,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ProviderGeneratedImage[]> {
  const baseUrl = params.apiBaseUrl.replace(/\/+$/, "");

  if (params.provider === "openai-compatible") {
    const hasRefs = (params.referenceImages?.length ?? 0) > 0;
    const endpoint = `${baseUrl}${hasRefs ? "/images/edits" : "/images/generations"}`;
    const headers: Record<string, string> = hasRefs ? {} : { "Content-Type": "application/json" };
    if (apiKey.trim()) headers.Authorization = `Bearer ${apiKey.trim()}`;

    let body: FormData | string;
    if (hasRefs) {
      const form = new FormData();
      form.append("model", params.model);
      form.append("prompt", params.prompt);
      form.append("n", String(params.n));
      if (params.size) form.append("size", params.size);
      if (params.quality && params.quality !== "auto") form.append("quality", params.quality);
      const fieldName = params.referenceImages.length > 1 ? "image[]" : "image";
      params.referenceImages.forEach((img, idx) => {
        const filename = img.name || `ref-${idx + 1}.${img.ext}`;
        form.append(fieldName, new Blob([new Uint8Array(img.bytes)], { type: img.mime }), filename);
      });
      body = form;
    } else {
      body = JSON.stringify(buildOpenAiImagePayload(params));
    }

    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(IMAGE_STUDIO_REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw providerError(response.status, detail || response.statusText, apiKey);
    }

    const payload = (await response.json()) as {
      data?: Array<{ b64_json?: unknown; url?: unknown; revised_prompt?: unknown }>;
    };
    const entries = Array.isArray(payload.data) ? payload.data : [];
    if (entries.length === 0) {
      throw new ImageStudioError(502, "empty_provider_response", "Provider returned no images");
    }

    const images: ProviderGeneratedImage[] = [];
    for (const entry of entries.slice(0, params.n)) {
      const revisedPrompt =
        typeof entry.revised_prompt === "string" && entry.revised_prompt.trim()
          ? entry.revised_prompt.trim()
          : null;
      if (typeof entry.b64_json === "string" && entry.b64_json.trim()) {
        images.push(decodeAndValidateBase64Image(entry.b64_json, revisedPrompt));
      } else if (typeof entry.url === "string" && entry.url.trim()) {
        const downloaded = await downloadSafeImage(entry.url.trim(), baseUrl, fetchImpl, apiKey);
        images.push({ ...downloaded, revisedPrompt });
      }
    }
    if (images.length === 0) {
      throw new ImageStudioError(
        502,
        "empty_provider_response",
        "Provider response did not include b64_json or url image entries",
      );
    }
    return images;
  }

  if (params.provider === "gemini-imagen") {
    const endpoint = `${baseUrl}/models/${encodeURIComponent(params.model)}:predict`;
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (apiKey.trim()) headers["x-goog-api-key"] = apiKey.trim();

    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(buildGeminiImagenPayload(params)),
      signal: AbortSignal.timeout(IMAGE_STUDIO_REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw providerError(response.status, detail || response.statusText, apiKey);
    }

    const payload = (await response.json()) as {
      predictions?: Array<{ bytesBase64Encoded?: unknown; prompt?: unknown }>;
    };
    const predictions = Array.isArray(payload.predictions) ? payload.predictions : [];
    const images: ProviderGeneratedImage[] = [];
    for (const entry of predictions.slice(0, params.n)) {
      if (typeof entry.bytesBase64Encoded === "string" && entry.bytesBase64Encoded.trim()) {
        const revised = typeof entry.prompt === "string" ? entry.prompt.trim() || null : null;
        images.push(decodeAndValidateBase64Image(entry.bytesBase64Encoded, revised));
      }
    }
    if (images.length === 0) {
      throw new ImageStudioError(
        502,
        "empty_provider_response",
        "Gemini Imagen response did not contain any generated images",
      );
    }
    return images;
  }

  const endpoint = `${baseUrl}/models/${encodeURIComponent(params.model)}:generateContent`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey.trim()) headers["x-goog-api-key"] = apiKey.trim();

  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(buildGeminiGenerateContentPayload(params)),
    signal: AbortSignal.timeout(IMAGE_STUDIO_REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw providerError(response.status, detail || response.statusText, apiKey);
  }

  const payload = (await response.json()) as {
    candidates?: Array<{
      content?: {
        parts?: Array<{
          text?: unknown;
          inlineData?: { data?: unknown; mimeType?: unknown };
          inline_data?: { data?: unknown; mime_type?: unknown };
        }>;
      };
    }>;
  };
  const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
  const images: ProviderGeneratedImage[] = [];
  for (const candidate of candidates) {
    const parts = Array.isArray(candidate.content?.parts) ? candidate.content!.parts! : [];
    let note: string | null = null;
    for (const part of parts) {
      if (typeof part.text === "string" && part.text.trim()) {
        note = part.text.trim();
      }
      const inline = part.inlineData ?? part.inline_data;
      if (inline && typeof inline.data === "string" && inline.data.trim()) {
        images.push(decodeAndValidateBase64Image(inline.data, note));
        if (images.length >= params.n) return images;
      }
    }
  }
  if (images.length === 0) {
    throw new ImageStudioError(
      502,
      "empty_provider_response",
      "Gemini generateContent response did not contain any image parts",
    );
  }
  return images;
}
