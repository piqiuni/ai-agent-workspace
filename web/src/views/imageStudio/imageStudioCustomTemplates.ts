import type { ImageStudioQuality } from '../../lib/api';
import { desktopBridge, type KeyValueStore } from '../../lib/desktop';
import type { ImageStudioComposerDraft } from './ImageStudioComposer';

export const IMAGE_STUDIO_CUSTOM_TEMPLATES_STORAGE_KEY = 'codex.imageStudio.customTemplates.v1';
export const IMAGE_STUDIO_CUSTOM_TEMPLATES_SCHEMA_VERSION = 1;

const VALID_QUALITIES = new Set<ImageStudioQuality>([
  'auto',
  'standard',
  'hd',
  'low',
  'medium',
  'high',
]);

const MAX_CUSTOM_TEMPLATES = 100;
export const IMAGE_STUDIO_MAX_STYLE_PROMPT_CHARS = 2000;
export const IMAGE_STUDIO_MAX_THUMBNAIL_CHARS = 24_000;
const THUMBNAIL_DATA_URL_RE = /^data:image\/(?:webp|jpeg|png);base64,[A-Za-z0-9+/=\s]+$/i;

export interface CustomImageStudioTemplate {
  id: string;
  kind: 'custom';
  name: string;
  description: string;
  category: string;
  prompt: string;
  negativePrompt: string;
  stylePrompt?: string;
  thumbnailDataUrl?: string;
  quality?: ImageStudioQuality;
  style?: string;
  aspectRatio?: string;
  size?: string;
  createdAt: number;
  updatedAt: number;
}

export interface CustomImageStudioTemplateInput {
  name: string;
  description?: string;
  category?: string;
  prompt: string;
  negativePrompt?: string;
  stylePrompt?: string;
  thumbnailDataUrl?: string;
  quality?: ImageStudioQuality | '';
  style?: string;
  includeAspectRatio?: boolean;
  aspectRatio?: string;
  size?: string;
}

interface StoredCustomTemplatesV1 {
  version: typeof IMAGE_STUDIO_CUSTOM_TEMPLATES_SCHEMA_VERSION;
  templates: CustomImageStudioTemplate[];
}

export function isValidTemplateThumbnailDataUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= IMAGE_STUDIO_MAX_THUMBNAIL_CHARS &&
    THUMBNAIL_DATA_URL_RE.test(trimmed)
  );
}

export function isCustomImageStudioTemplate(
  value: unknown,
): value is CustomImageStudioTemplate {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    (value as { kind?: unknown }).kind === 'custom' &&
    typeof (value as { id?: unknown }).id === 'string' &&
    typeof (value as { name?: unknown }).name === 'string' &&
    (typeof (value as { prompt?: unknown }).prompt === 'string' ||
      typeof (value as { stylePrompt?: unknown }).stylePrompt === 'string')
  );
}

function cleanText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().slice(0, maxLen);
}

function cleanThumbnailDataUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return isValidTemplateThumbnailDataUrl(trimmed) ? trimmed : undefined;
}

function cleanQuality(raw: unknown): ImageStudioQuality | undefined {
  if (typeof raw === 'string' && VALID_QUALITIES.has(raw as ImageStudioQuality)) {
    return raw as ImageStudioQuality;
  }
  return undefined;
}

function normalizeCustomTemplate(raw: unknown): CustomImageStudioTemplate | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = cleanText(obj.id, 120);
  const name = cleanText(obj.name, 80);
  const prompt = cleanText(obj.prompt, 4000);
  const stylePrompt = cleanText(obj.stylePrompt, IMAGE_STUDIO_MAX_STYLE_PROMPT_CHARS);
  if (!id || !name || (!prompt && !stylePrompt)) return null;

  const description = cleanText(obj.description, 240);
  const category = cleanText(obj.category, 60);
  const negativePrompt = cleanText(obj.negativePrompt, 2000);
  const thumbnailDataUrl = cleanThumbnailDataUrl(obj.thumbnailDataUrl);
  const quality = cleanQuality(obj.quality);
  const style = typeof obj.style === 'string' ? cleanText(obj.style, 40) : undefined;
  const aspectRatio = cleanText(obj.aspectRatio, 24) || undefined;
  const size = cleanText(obj.size, 32) || undefined;
  const createdAt =
    typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt) ? obj.createdAt : 0;
  const updatedAt =
    typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : createdAt;

  return {
    id,
    kind: 'custom',
    name,
    description,
    category,
    prompt,
    negativePrompt,
    ...(stylePrompt ? { stylePrompt } : {}),
    ...(thumbnailDataUrl ? { thumbnailDataUrl } : {}),
    ...(quality ? { quality } : {}),
    ...(style !== undefined && style !== '' ? { style } : {}),
    ...(aspectRatio ? { aspectRatio } : {}),
    ...(size ? { size } : {}),
    createdAt,
    updatedAt,
  };
}

export function loadCustomImageTemplates(
  storage: KeyValueStore = desktopBridge.storage,
): CustomImageStudioTemplate[] {
  try {
    const raw = storage.getItem(IMAGE_STUDIO_CUSTOM_TEMPLATES_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    let list: unknown[] = [];
    if (Array.isArray(parsed)) {
      list = parsed;
    } else if (
      parsed &&
      typeof parsed === 'object' &&
      (parsed as { version?: unknown }).version === IMAGE_STUDIO_CUSTOM_TEMPLATES_SCHEMA_VERSION &&
      Array.isArray((parsed as { templates?: unknown }).templates)
    ) {
      list = (parsed as { templates: unknown[] }).templates;
    } else {
      return [];
    }
    const seen = new Set<string>();
    const out: CustomImageStudioTemplate[] = [];
    for (const item of list) {
      const normalized = normalizeCustomTemplate(item);
      if (!normalized || seen.has(normalized.id)) continue;
      seen.add(normalized.id);
      out.push(normalized);
      if (out.length >= MAX_CUSTOM_TEMPLATES) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function saveCustomImageTemplates(
  templates: readonly CustomImageStudioTemplate[],
  storage: KeyValueStore = desktopBridge.storage,
): void {
  const sanitized: CustomImageStudioTemplate[] = [];
  const seen = new Set<string>();
  for (const item of templates) {
    const normalized = normalizeCustomTemplate(item);
    if (!normalized || seen.has(normalized.id)) continue;
    seen.add(normalized.id);
    sanitized.push(normalized);
    if (sanitized.length >= MAX_CUSTOM_TEMPLATES) break;
  }
  const payload: StoredCustomTemplatesV1 = {
    version: IMAGE_STUDIO_CUSTOM_TEMPLATES_SCHEMA_VERSION,
    templates: sanitized,
  };
  try {
    storage.setItem(IMAGE_STUDIO_CUSTOM_TEMPLATES_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    /* private mode or quota exceeded */
  }
}

export function createCustomImageTemplate(
  input: CustomImageStudioTemplateInput,
  now = Date.now(),
): CustomImageStudioTemplate {
  const randomSuffix = Math.random().toString(36).slice(2, 8);
  const includeRatio = Boolean(input.includeAspectRatio);
  const stylePrompt = cleanText(input.stylePrompt, IMAGE_STUDIO_MAX_STYLE_PROMPT_CHARS);
  const thumbnailDataUrl = cleanThumbnailDataUrl(input.thumbnailDataUrl);
  const quality = cleanQuality(input.quality);
  const style = cleanText(input.style, 40);
  const aspectRatio = includeRatio ? cleanText(input.aspectRatio, 24) : '';
  const size = includeRatio ? cleanText(input.size, 32) : '';

  return {
    id: `custom-${now}-${randomSuffix}`,
    kind: 'custom',
    name: cleanText(input.name, 80),
    description: cleanText(input.description, 240),
    category: cleanText(input.category, 60),
    prompt: cleanText(input.prompt, 4000),
    negativePrompt: cleanText(input.negativePrompt, 2000),
    ...(stylePrompt ? { stylePrompt } : {}),
    ...(thumbnailDataUrl ? { thumbnailDataUrl } : {}),
    ...(quality ? { quality } : {}),
    ...(style ? { style } : {}),
    ...(aspectRatio ? { aspectRatio } : {}),
    ...(size ? { size } : {}),
    createdAt: now,
    updatedAt: now,
  };
}

export function updateCustomImageTemplate(
  existing: CustomImageStudioTemplate,
  input: CustomImageStudioTemplateInput,
  now = Date.now(),
): CustomImageStudioTemplate {
  const includeRatio = Boolean(input.includeAspectRatio);
  const stylePrompt = cleanText(input.stylePrompt, IMAGE_STUDIO_MAX_STYLE_PROMPT_CHARS);
  const thumbnailDataUrl = cleanThumbnailDataUrl(input.thumbnailDataUrl);
  const quality = cleanQuality(input.quality);
  const style = cleanText(input.style, 40);
  const aspectRatio = includeRatio ? cleanText(input.aspectRatio, 24) : '';
  const size = includeRatio ? cleanText(input.size, 32) : '';

  return {
    id: existing.id,
    kind: 'custom',
    name: cleanText(input.name, 80),
    description: cleanText(input.description, 240),
    category: cleanText(input.category, 60),
    prompt: cleanText(input.prompt, 4000),
    negativePrompt: cleanText(input.negativePrompt, 2000),
    ...(stylePrompt ? { stylePrompt } : {}),
    ...(thumbnailDataUrl ? { thumbnailDataUrl } : {}),
    ...(quality ? { quality } : {}),
    ...(style ? { style } : {}),
    ...(aspectRatio ? { aspectRatio } : {}),
    ...(size ? { size } : {}),
    createdAt: existing.createdAt,
    updatedAt: now,
  };
}

export function applyCustomTemplateToDraft(
  draft: ImageStudioComposerDraft,
  template: CustomImageStudioTemplate,
): ImageStudioComposerDraft {
  const isPureStyleTemplate = Boolean(template.stylePrompt?.trim()) && !template.prompt.trim();
  if (isPureStyleTemplate) {
    return {
      ...draft,
      stylePrompt: template.stylePrompt,
      styleThumbnailDataUrl: cleanThumbnailDataUrl(template.thumbnailDataUrl),
      negativePrompt: template.negativePrompt || draft.negativePrompt,
      category: template.category || draft.category,
      quality: template.quality ?? draft.quality,
      style: template.style !== undefined ? template.style : draft.style,
      aspectRatio: template.aspectRatio ?? draft.aspectRatio,
      size: template.size ?? draft.size,
    };
  }
  return {
    ...draft,
    prompt: template.prompt,
    negativePrompt: template.negativePrompt,
    category: template.category,
    stylePrompt: template.stylePrompt ?? '',
    styleThumbnailDataUrl: cleanThumbnailDataUrl(template.thumbnailDataUrl),
    quality: template.quality ?? draft.quality,
    style: template.style !== undefined ? template.style : draft.style,
    aspectRatio: template.aspectRatio ?? draft.aspectRatio,
    size: template.size ?? draft.size,
  };
}

export function customTemplateInputFromDraft(
  draft: ImageStudioComposerDraft,
): CustomImageStudioTemplateInput {
  return {
    name: '',
    description: '',
    category: draft.category,
    prompt: draft.prompt,
    negativePrompt: draft.negativePrompt,
    stylePrompt: draft.stylePrompt ?? '',
    thumbnailDataUrl: cleanThumbnailDataUrl(draft.styleThumbnailDataUrl),
    quality: draft.quality,
    style: draft.style,
    includeAspectRatio: false,
    aspectRatio: draft.aspectRatio,
    size: draft.size,
  };
}

export function customTemplateInputFromTemplate(
  template: CustomImageStudioTemplate,
  fallbackAspectRatio = '1:1',
  fallbackSize = '1024x1024',
): CustomImageStudioTemplateInput {
  return {
    name: template.name,
    description: template.description,
    category: template.category,
    prompt: template.prompt,
    negativePrompt: template.negativePrompt,
    stylePrompt: template.stylePrompt ?? '',
    thumbnailDataUrl: cleanThumbnailDataUrl(template.thumbnailDataUrl),
    quality: template.quality ?? '',
    style: template.style ?? '',
    includeAspectRatio: Boolean(template.aspectRatio || template.size),
    aspectRatio: template.aspectRatio ?? fallbackAspectRatio,
    size: template.size ?? fallbackSize,
  };
}
