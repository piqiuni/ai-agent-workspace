import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  deleteImageStudioItemRow,
  getImageStudioCategoryCounts,
  getImageStudioItemRow,
  getImageStudioSettingsRow,
  insertImageStudioItem,
  listImageStudioItemRows,
  saveImageStudioSettingsRow,
  type ImageStudioItemRow,
} from "../db/imageStudio.js";
import { env } from "../env.js";
import {
  apiKeyHintOf,
  decryptImageStudioApiKey,
  encryptImageStudioApiKey,
  redactSecret,
} from "./crypto.js";
import { invokeImageProvider, isLoopbackHostname } from "./providers.js";
import { readImageDimensions, readImageDimensionsFromFile } from "./imageMetadata.js";
import { buildStoredZip } from "./zip.js";
import {
  IMAGE_STUDIO_ALLOWED_EXTRA_KEYS,
  IMAGE_STUDIO_MAX_CATEGORY_CHARS,
  IMAGE_STUDIO_DEFAULT_BASE_URLS,
  IMAGE_STUDIO_DEFAULT_MODELS,
  IMAGE_STUDIO_DEFAULT_PARAMS,
  IMAGE_STUDIO_MAX_COUNT,
  IMAGE_STUDIO_MAX_NEGATIVE_PROMPT_CHARS,
  IMAGE_STUDIO_MAX_PROMPT_CHARS,
  IMAGE_STUDIO_PROVIDERS,
  ImageStudioError,
  isImageStudioProviderId,
  type ImageStudioDefaults,
  type ImageStudioExtraParams,
  type ImageStudioGenerateInput,
  type ImageStudioItemPublic,
  type ImageStudioListResponse,
  type ImageStudioNormalizedParams,
  type ImageStudioProviderId,
  type ImageStudioProviderSettingsPublic,
  type ImageStudioQuality,
  type ImageStudioResponseFormat,
  type ImageStudioSettingsPublic,
  type ImageStudioSettingsStored,
  type ImageStudioSettingsUpdateInput,
  type ImageStudioStyle,
} from "./types.js";

const VALID_QUALITIES = new Set<ImageStudioQuality>([
  "auto",
  "standard",
  "hd",
  "low",
  "medium",
  "high",
]);

const IMAGE_STUDIO_ARCHIVE_MAX_ITEMS = 24;
const IMAGE_STUDIO_ARCHIVE_MAX_BYTES = 200 * 1024 * 1024;

function safeUserSegment(userId: string): string {
  const cleaned = userId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
  return cleaned || "user";
}

function userImagesDir(userId: string, dataDir = env.dataDir): string {
  const root = path.resolve(dataDir, "image-studio");
  const dir = path.join(root, safeUserSegment(userId));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return fs.realpathSync(dir);
}

function assertPathWithinDir(baseDir: string, candidate: string): string {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(candidate);
  const prefix = resolvedBase.endsWith(path.sep) ? resolvedBase : `${resolvedBase}${path.sep}`;
  if (!resolvedTarget.startsWith(prefix)) {
    throw new ImageStudioError(403, "invalid_media_path", "Image path escapes storage root");
  }
  return resolvedTarget;
}

function cleanSingleLine(raw: unknown, maxLen: number, label: string, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (trimmed.length > maxLen || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new ImageStudioError(400, "validation_failed", `${label} contains invalid characters`);
  }
  return trimmed;
}

function validateBaseUrl(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return fallback;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ImageStudioError(400, "invalid_api_url", "apiBaseUrl must be a valid HTTP/HTTPS URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ImageStudioError(
      400,
      "invalid_api_url",
      "apiBaseUrl protocol must be http or https",
    );
  }
  if (parsed.username || parsed.password) {
    throw new ImageStudioError(
      400,
      "invalid_api_url",
      "apiBaseUrl cannot include embedded credentials",
    );
  }
  return trimmed;
}

function sanitizeQuality(raw: unknown, fallback: ImageStudioQuality): ImageStudioQuality {
  if (typeof raw === "string" && VALID_QUALITIES.has(raw as ImageStudioQuality)) {
    return raw as ImageStudioQuality;
  }
  return fallback;
}

function sanitizeStyle(raw: unknown, fallback: string): string {
  if (raw === undefined) return fallback;
  if (typeof raw !== "string") return fallback;
  return cleanSingleLine(raw, 64, "style", fallback);
}

function sanitizeCategory(raw: unknown, fallback: string): string {
  if (raw === undefined) return fallback;
  if (typeof raw !== "string") return fallback;
  return cleanSingleLine(raw, IMAGE_STUDIO_MAX_CATEGORY_CHARS, "category", fallback);
}

function sanitizeResponseFormat(
  raw: unknown,
  fallback: ImageStudioResponseFormat,
): ImageStudioResponseFormat {
  if (raw === "b64_json" || raw === "url") return raw;
  return fallback;
}

function sanitizeCount(raw: unknown, fallback: number): number {
  if (raw === undefined) return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    throw new ImageStudioError(400, "invalid_count", "Image count must be a number");
  }
  return Math.min(IMAGE_STUDIO_MAX_COUNT, Math.max(1, Math.trunc(num)));
}

function sanitizeOptionalInt(
  raw: unknown,
  fallback: number | null,
  min: number,
  max: number,
  label: string,
): number | null {
  if (raw === undefined) return fallback;
  if (raw === null || raw === "") return null;
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    throw new ImageStudioError(400, "validation_failed", `${label} must be a valid integer`);
  }
  const intVal = Math.trunc(num);
  if (intVal < min || intVal > max) {
    throw new ImageStudioError(
      400,
      "validation_failed",
      `${label} must be between ${min} and ${max}`,
    );
  }
  return intVal;
}

function sanitizeOptionalFloat(
  raw: unknown,
  fallback: number | null,
  min: number,
  max: number,
  label: string,
): number | null {
  if (raw === undefined) return fallback;
  if (raw === null || raw === "") return null;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < min || num > max) {
    throw new ImageStudioError(
      400,
      "validation_failed",
      `${label} must be between ${min} and ${max}`,
    );
  }
  return Math.round(num * 100) / 100;
}

function sanitizeSize(raw: unknown, fallback: string): string {
  if (raw === undefined) return fallback;
  const value = cleanSingleLine(raw, 32, "size", fallback);
  if (!value) return "";
  if (!/^\d{2,4}x\d{2,4}$/i.test(value) && value !== "auto") {
    throw new ImageStudioError(
      400,
      "invalid_size",
      'size must be "auto" or dimensions like "1024x1024"',
    );
  }
  return value.toLowerCase();
}

function sanitizeAspectRatio(raw: unknown, fallback: string): string {
  if (raw === undefined) return fallback;
  const value = cleanSingleLine(raw, 16, "aspectRatio", fallback);
  if (!value) return "";
  if (!/^\d{1,2}:\d{1,2}$/.test(value)) {
    throw new ImageStudioError(
      400,
      "invalid_aspect_ratio",
      'aspectRatio must look like "1:1" or "16:9"',
    );
  }
  return value;
}

export function sanitizeExtraParams(raw: unknown): ImageStudioExtraParams {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: ImageStudioExtraParams = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!IMAGE_STUDIO_ALLOWED_EXTRA_KEYS.has(key)) {
      throw new ImageStudioError(
        400,
        "unsupported_extra_param",
        `Extra parameter "${key}" is not allowed`,
      );
    }
    if (
      value === null ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value)) ||
      (typeof value === "string" && value.length <= 200)
    ) {
      out[key] = value;
    } else {
      throw new ImageStudioError(
        400,
        "invalid_extra_param",
        `Extra parameter "${key}" must be a primitive value`,
      );
    }
  }
  return out;
}

function toPublicSettings(stored: ImageStudioSettingsStored): ImageStudioSettingsPublic {
  const providers = {} as Record<ImageStudioProviderId, ImageStudioProviderSettingsPublic>;
  for (const id of IMAGE_STUDIO_PROVIDERS) {
    const entry = stored.providers[id];
    providers[id] = {
      provider: id,
      apiBaseUrl: entry.apiBaseUrl,
      model: entry.model,
      apiKeyConfigured: Boolean(entry.apiKeyEnc),
      apiKeyHint: entry.apiKeyEnc ? entry.apiKeyHint : null,
    };
  }
  return {
    activeProvider: stored.activeProvider,
    providers,
    defaults: { ...stored.defaults },
    updatedAt: stored.updatedAt,
  };
}

function toPublicItem(row: ImageStudioItemRow, dataDir = env.dataDir): ImageStudioItemPublic {
  let params: ImageStudioItemPublic["params"] = {
    category: row.category,
    size: IMAGE_STUDIO_DEFAULT_PARAMS.size,
    aspectRatio: IMAGE_STUDIO_DEFAULT_PARAMS.aspectRatio,
    quality: IMAGE_STUDIO_DEFAULT_PARAMS.quality,
    style: IMAGE_STUDIO_DEFAULT_PARAMS.style,
    n: 1,
    seed: null,
    responseFormat: IMAGE_STUDIO_DEFAULT_PARAMS.responseFormat,
    steps: null,
    guidanceScale: null,
    extraParams: {},
  };
  try {
    const parsed = JSON.parse(row.paramsJson) as Partial<ImageStudioItemPublic["params"]>;
    params = { ...params, ...parsed };
  } catch {
    /* keep defaults */
  }
  params.category = row.category || params.category || "";

  let dimensions =
    row.width && row.height ? { width: row.width, height: row.height } : null;
  if (!dimensions) {
    try {
      const root = path.resolve(dataDir, "image-studio");
      const candidate = path.resolve(root, row.relPath);
      const checked = assertPathWithinDir(path.join(root, safeUserSegment(row.userId)), candidate);
      if (fs.existsSync(checked)) dimensions = readImageDimensionsFromFile(checked);
    } catch {
      /* metadata is optional for legacy rows */
    }
  }

  const encodedId = encodeURIComponent(row.id);
  return {
    id: row.id,
    batchId: row.batchId,
    provider: row.provider,
    model: row.model,
    prompt: row.prompt,
    negativePrompt: row.negativePrompt,
    revisedPrompt: row.revisedPrompt,
    params,
    filename: path.basename(row.relPath),
    mime: row.mime,
    bytes: row.bytes,
    width: dimensions?.width ?? null,
    height: dimensions?.height ?? null,
    url: `/api/image-studio/items/${encodedId}/file`,
    downloadUrl: `/api/image-studio/items/${encodedId}/file?download=1`,
    createdAt: row.createdAt,
  };
}

export function getImageStudioSettingsPublic(userId: string): ImageStudioSettingsPublic {
  return toPublicSettings(getImageStudioSettingsRow(userId));
}

export function updateImageStudioSettings(
  userId: string,
  input: unknown,
  masterSecret?: Buffer,
): ImageStudioSettingsPublic {
  const current = getImageStudioSettingsRow(userId);
  const obj = (input && typeof input === "object" ? input : {}) as ImageStudioSettingsUpdateInput;

  const activeProvider =
    obj.activeProvider !== undefined
      ? (() => {
          if (!isImageStudioProviderId(obj.activeProvider)) {
            throw new ImageStudioError(400, "invalid_provider", "Unsupported image provider");
          }
          return obj.activeProvider;
        })()
      : current.activeProvider;

  const providers = {
    "openai-compatible": { ...current.providers["openai-compatible"] },
    "gemini-imagen": { ...current.providers["gemini-imagen"] },
    "gemini-generate": { ...current.providers["gemini-generate"] },
  };

  const applyProviderPatch = (
    id: ImageStudioProviderId,
    patch: { apiBaseUrl?: unknown; model?: unknown; apiKey?: unknown; clearApiKey?: unknown },
  ) => {
    const target = providers[id];
    if (patch.apiBaseUrl !== undefined) {
      target.apiBaseUrl = validateBaseUrl(patch.apiBaseUrl, IMAGE_STUDIO_DEFAULT_BASE_URLS[id]);
    }
    if (patch.model !== undefined) {
      target.model =
        cleanSingleLine(patch.model, 160, "model", target.model) || IMAGE_STUDIO_DEFAULT_MODELS[id];
    }
    if (patch.clearApiKey === true) {
      target.apiKeyEnc = null;
      target.apiKeyHint = null;
    } else if (typeof patch.apiKey === "string" && patch.apiKey.trim().length > 0) {
      const cleaned = cleanSingleLine(patch.apiKey, 512, "apiKey", "");
      target.apiKeyEnc = encryptImageStudioApiKey(cleaned, masterSecret);
      target.apiKeyHint = apiKeyHintOf(cleaned);
    }
  };

  if (obj.providers && typeof obj.providers === "object") {
    for (const id of IMAGE_STUDIO_PROVIDERS) {
      const patch = obj.providers[id];
      if (patch && typeof patch === "object") {
        applyProviderPatch(id, patch);
      }
    }
  }

  // Convenience single-provider patch on top-level fields.
  const singleTarget =
    obj.provider && isImageStudioProviderId(obj.provider) ? obj.provider : activeProvider;
  if (
    obj.apiBaseUrl !== undefined ||
    obj.model !== undefined ||
    obj.apiKey !== undefined ||
    obj.clearApiKey !== undefined
  ) {
    applyProviderPatch(singleTarget, {
      apiBaseUrl: obj.apiBaseUrl,
      model: obj.model,
      apiKey: obj.apiKey,
      clearApiKey: obj.clearApiKey,
    });
  }

  const defaultsPatch =
    obj.defaults && typeof obj.defaults === "object" ? obj.defaults : {};
  const defaults: ImageStudioDefaults = {
    model:
      cleanSingleLine(defaultsPatch.model, 160, "model", current.defaults.model) ||
      providers[activeProvider].model,
    size: sanitizeSize(defaultsPatch.size, current.defaults.size),
    aspectRatio: sanitizeAspectRatio(defaultsPatch.aspectRatio, current.defaults.aspectRatio),
    quality: sanitizeQuality(defaultsPatch.quality, current.defaults.quality),
    style: sanitizeStyle(defaultsPatch.style, current.defaults.style) as ImageStudioStyle,
    n: sanitizeCount(defaultsPatch.n, current.defaults.n),
    responseFormat: sanitizeResponseFormat(
      defaultsPatch.responseFormat,
      current.defaults.responseFormat,
    ),
    steps: sanitizeOptionalInt(defaultsPatch.steps, current.defaults.steps, 1, 150, "steps"),
    guidanceScale: sanitizeOptionalFloat(
      defaultsPatch.guidanceScale,
      current.defaults.guidanceScale,
      0,
      30,
      "guidanceScale",
    ),
  };

  const saved = saveImageStudioSettingsRow(userId, {
    activeProvider,
    providers,
    defaults,
    updatedAt: null,
  });
  return toPublicSettings(saved);
}

export interface ImageStudioGenerateDeps {
  fetchImpl?: typeof fetch;
  dataDir?: string;
  masterSecret?: Buffer;
}

export function normalizeGenerateParams(
  stored: ImageStudioSettingsStored,
  input: unknown,
): ImageStudioNormalizedParams {
  const obj = (input && typeof input === "object" ? input : {}) as Partial<ImageStudioGenerateInput>;
  const provider: ImageStudioProviderId =
    obj.provider !== undefined
      ? (() => {
          if (!isImageStudioProviderId(obj.provider)) {
            throw new ImageStudioError(400, "invalid_provider", "Unsupported image provider");
          }
          return obj.provider;
        })()
      : stored.activeProvider;

  const providerCfg = stored.providers[provider];
  const prompt = typeof obj.prompt === "string" ? obj.prompt.trim() : "";
  if (!prompt) {
    throw new ImageStudioError(400, "prompt_required", "Prompt is required");
  }
  if (prompt.length > IMAGE_STUDIO_MAX_PROMPT_CHARS) {
    throw new ImageStudioError(
      400,
      "prompt_too_long",
      `Prompt must be ${IMAGE_STUDIO_MAX_PROMPT_CHARS} characters or fewer`,
    );
  }

  const negativePrompt = typeof obj.negativePrompt === "string" ? obj.negativePrompt.trim() : "";
  if (negativePrompt.length > IMAGE_STUDIO_MAX_NEGATIVE_PROMPT_CHARS) {
    throw new ImageStudioError(
      400,
      "negative_prompt_too_long",
      `Negative prompt must be ${IMAGE_STUDIO_MAX_NEGATIVE_PROMPT_CHARS} characters or fewer`,
    );
  }

  const apiBaseUrl =
    obj.apiBaseUrl !== undefined
      ? validateBaseUrl(obj.apiBaseUrl, providerCfg.apiBaseUrl)
      : providerCfg.apiBaseUrl;
  const model =
    obj.model !== undefined
      ? cleanSingleLine(obj.model, 160, "model", providerCfg.model) || providerCfg.model
      : providerCfg.model || stored.defaults.model || IMAGE_STUDIO_DEFAULT_MODELS[provider];

  return {
    provider,
    apiBaseUrl,
    model,
    prompt,
    negativePrompt,
    category: sanitizeCategory(obj.category, ""),
    size: sanitizeSize(obj.size, stored.defaults.size),
    aspectRatio: sanitizeAspectRatio(obj.aspectRatio, stored.defaults.aspectRatio),
    quality: sanitizeQuality(obj.quality, stored.defaults.quality),
    style: sanitizeStyle(obj.style, stored.defaults.style),
    n: sanitizeCount(obj.n, stored.defaults.n),
    seed: sanitizeOptionalInt(obj.seed, null, 0, 2_147_483_647, "seed"),
    responseFormat: sanitizeResponseFormat(obj.responseFormat, stored.defaults.responseFormat),
    steps: sanitizeOptionalInt(obj.steps, stored.defaults.steps, 1, 150, "steps"),
    guidanceScale: sanitizeOptionalFloat(
      obj.guidanceScale,
      stored.defaults.guidanceScale,
      0,
      30,
      "guidanceScale",
    ),
    extraParams: sanitizeExtraParams(obj.extraParams),
  };
}

export async function generateStudioImages(
  userId: string,
  input: unknown,
  deps: ImageStudioGenerateDeps = {},
): Promise<{ batchId: string; items: ImageStudioItemPublic[] }> {
  const stored = getImageStudioSettingsRow(userId);
  const params = normalizeGenerateParams(stored, input);
  const providerCfg = stored.providers[params.provider];
  const apiKey = decryptImageStudioApiKey(providerCfg.apiKeyEnc, deps.masterSecret);

  const parsedBase = new URL(params.apiBaseUrl);
  if (!apiKey.trim() && !isLoopbackHostname(parsedBase.hostname)) {
    throw new ImageStudioError(
      400,
      "missing_api_key",
      "API key is required for non-local image generation endpoints",
    );
  }

  let produced;
  try {
    produced = await invokeImageProvider(params, apiKey, deps.fetchImpl ?? fetch);
  } catch (error) {
    if (error instanceof ImageStudioError) throw error;
    const msg = error instanceof Error ? error.message : "Image generation request failed";
    throw new ImageStudioError(502, "provider_request_failed", redactSecret(msg, apiKey));
  }

  const batchId = crypto.randomUUID();
  const dir = userImagesDir(userId, deps.dataDir);
  const paramsJson = JSON.stringify({
    category: params.category,
    size: params.size,
    aspectRatio: params.aspectRatio,
    quality: params.quality,
    style: params.style,
    n: params.n,
    seed: params.seed,
    responseFormat: params.responseFormat,
    steps: params.steps,
    guidanceScale: params.guidanceScale,
    extraParams: params.extraParams,
  });

  const created: ImageStudioItemPublic[] = [];
  const baseTime = Date.now();
  produced.forEach((img, index) => {
    const id = crypto.randomUUID();
    const filename = `${id}.${img.ext}`;
    const targetPath = assertPathWithinDir(dir, path.join(dir, filename));
    const tmpPath = `${targetPath}.tmp`;
    fs.writeFileSync(tmpPath, img.data, { mode: 0o600 });
    fs.renameSync(tmpPath, targetPath);
    const dimensions = readImageDimensions(img.data);

    const row: ImageStudioItemRow = {
      id,
      userId,
      batchId,
      provider: params.provider,
      model: params.model,
      prompt: params.prompt,
      negativePrompt: params.negativePrompt,
      category: params.category,
      revisedPrompt: img.revisedPrompt,
      paramsJson,
      relPath: path.join(safeUserSegment(userId), filename),
      mime: img.mime,
      bytes: img.data.byteLength,
      width: dimensions?.width ?? null,
      height: dimensions?.height ?? null,
      createdAt: baseTime + index,
    };
    insertImageStudioItem(row);
    created.push(toPublicItem(row, deps.dataDir));
  });

  return { batchId, items: created };
}

export function listImageStudioItems(
  userId: string,
  options: { limit?: number; offset?: number; search?: string; category?: string } = {},
): ImageStudioListResponse {
  const limit = Math.min(100, Math.max(1, Math.trunc(Number(options.limit) || 24)));
  const offset = Math.max(0, Math.trunc(Number(options.offset) || 0));
  const search = typeof options.search === "string" ? options.search.trim().slice(0, 200) : "";
  const category =
    typeof options.category === "string"
      ? options.category.trim().slice(0, IMAGE_STUDIO_MAX_CATEGORY_CHARS)
      : "";
  const { rows, total } = listImageStudioItemRows(userId, { limit, offset, search, category });
  return {
    items: rows.map((row) => toPublicItem(row)),
    total,
    limit,
    offset,
    categories: getImageStudioCategoryCounts(userId, { search }),
  };
}

export function resolveImageStudioFile(
  userId: string,
  id: string,
  dataDir = env.dataDir,
): { row: ImageStudioItemRow; absolutePath: string; filename: string } | null {
  const row = getImageStudioItemRow(userId, id);
  if (!row) return null;
  const root = path.resolve(dataDir, "image-studio");
  const candidate = path.resolve(root, row.relPath);
  const checked = assertPathWithinDir(path.join(root, safeUserSegment(userId)), candidate);
  if (!fs.existsSync(checked)) return null;
  return {
    row,
    absolutePath: fs.realpathSync(checked),
    filename: path.basename(checked),
  };
}

export function deleteImageStudioItem(
  userId: string,
  id: string,
  dataDir = env.dataDir,
): boolean {
  const removed = deleteImageStudioItemRow(userId, id);
  if (!removed) return false;
  try {
    const root = path.resolve(dataDir, "image-studio");
    const candidate = path.resolve(root, removed.relPath);
    const checked = assertPathWithinDir(path.join(root, safeUserSegment(userId)), candidate);
    fs.rmSync(checked, { force: true });
  } catch {
    /* file may already be gone */
  }
  return true;
}

export interface ImageStudioArchiveResult {
  filename: string;
  buffer: Buffer;
  itemCount: number;
}

export function buildImageStudioArchive(
  userId: string,
  rawIds: unknown,
  dataDir = env.dataDir,
): ImageStudioArchiveResult {
  if (!Array.isArray(rawIds) || rawIds.length === 0) {
    throw new ImageStudioError(
      400,
      "archive_empty",
      "Select at least one generated image before downloading a ZIP archive",
    );
  }
  if (rawIds.length > IMAGE_STUDIO_ARCHIVE_MAX_ITEMS) {
    throw new ImageStudioError(
      400,
      "archive_too_many",
      `A ZIP archive can contain at most ${IMAGE_STUDIO_ARCHIVE_MAX_ITEMS} images`,
    );
  }
  if (rawIds.some((id) => typeof id !== "string" || !id.trim())) {
    throw new ImageStudioError(400, "archive_invalid_ids", "Image IDs must be non-empty strings");
  }

  const ids = Array.from(new Set((rawIds as string[]).map((id) => id.trim())));
  if (ids.length !== rawIds.length) {
    throw new ImageStudioError(400, "archive_invalid_ids", "Image IDs must be unique");
  }

  const missingIds: string[] = [];
  const resolved: Array<{
    row: ImageStudioItemRow;
    absolutePath: string;
    filename: string;
  }> = [];
  for (const id of ids) {
    const row = getImageStudioItemRow(userId, id);
    if (!row) {
      missingIds.push(id);
      continue;
    }
    const found = resolveImageStudioFile(userId, id, dataDir);
    if (!found) {
      missingIds.push(id);
      continue;
    }
    resolved.push(found);
  }

  if (missingIds.length > 0) {
    throw new ImageStudioError(
      404,
      "archive_files_missing",
      `${missingIds.length} of ${ids.length} image file(s) could not be found`,
      {
        requestedCount: ids.length,
        missingIds,
        missingCount: missingIds.length,
      },
    );
  }

  const entries: Array<{ name: string; data: Buffer }> = [];
  let totalBytes = 0;
  const batchIds = new Set<string>();
  for (let index = 0; index < resolved.length; index += 1) {
    const item = resolved[index]!;
    let data: Buffer;
    try {
      data = fs.readFileSync(item.absolutePath);
    } catch {
      missingIds.push(item.row.id);
      continue;
    }
    totalBytes += data.byteLength;
    if (totalBytes > IMAGE_STUDIO_ARCHIVE_MAX_BYTES) {
      throw new ImageStudioError(
        413,
        "archive_too_large",
        "The selected images exceed the 200 MiB ZIP download limit",
      );
    }
    batchIds.add(item.row.batchId);
    entries.push({
      name: `${String(index + 1).padStart(2, "0")}-${path.basename(item.filename)}`,
      data,
    });
  }

  if (missingIds.length > 0) {
    throw new ImageStudioError(
      404,
      "archive_files_missing",
      `${missingIds.length} of ${ids.length} image file(s) could not be read`,
      {
        requestedCount: ids.length,
        missingIds,
        missingCount: missingIds.length,
      },
    );
  }

  const batchId = batchIds.size === 1 ? resolved[0]?.row.batchId : null;
  const filename = batchId
    ? `image-studio-${batchId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 8) || "batch"}.zip`
    : `image-studio-${entries.length}-images.zip`;
  return {
    filename,
    buffer: buildStoredZip(entries),
    itemCount: entries.length,
  };
}
