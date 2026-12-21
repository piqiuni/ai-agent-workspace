import type {
  ImageStudioItemPublic,
  ImageStudioQuality,
} from '../../lib/api';
import type { MessageKey } from '../../i18n/types';
import type { Translator } from '../../i18n/store';
import type { ImageStudioComposerDraft } from './ImageStudioComposer';

export interface ImageStudioTemplate {
  id: string;
  category: string;
  titleKey: MessageKey;
  descriptionKey: MessageKey;
  promptKey: MessageKey;
  negativeKey: MessageKey;
  size: string;
  aspectRatio: string;
  quality: ImageStudioQuality;
  style: string;
}

export const IMAGE_STUDIO_TEMPLATES: readonly ImageStudioTemplate[] = Object.freeze([
  {
    id: 'architecture',
    category: 'architecture',
    titleKey: 'imageStudio.templates.architecture.title',
    descriptionKey: 'imageStudio.templates.architecture.description',
    promptKey: 'imageStudio.templates.architecture.prompt',
    negativeKey: 'imageStudio.templates.architecture.negative',
    size: '1536x1024',
    aspectRatio: '3:2',
    quality: 'high',
    style: 'natural',
  },
  {
    id: 'interior',
    category: 'interior',
    titleKey: 'imageStudio.templates.interior.title',
    descriptionKey: 'imageStudio.templates.interior.description',
    promptKey: 'imageStudio.templates.interior.prompt',
    negativeKey: 'imageStudio.templates.interior.negative',
    size: '1536x1024',
    aspectRatio: '3:2',
    quality: 'high',
    style: 'natural',
  },
  {
    id: 'product',
    category: 'product',
    titleKey: 'imageStudio.templates.product.title',
    descriptionKey: 'imageStudio.templates.product.description',
    promptKey: 'imageStudio.templates.product.prompt',
    negativeKey: 'imageStudio.templates.product.negative',
    size: '1024x1024',
    aspectRatio: '1:1',
    quality: 'high',
    style: 'vivid',
  },
  {
    id: 'landscape',
    category: 'landscape',
    titleKey: 'imageStudio.templates.landscape.title',
    descriptionKey: 'imageStudio.templates.landscape.description',
    promptKey: 'imageStudio.templates.landscape.prompt',
    negativeKey: 'imageStudio.templates.landscape.negative',
    size: '1536x1024',
    aspectRatio: '3:2',
    quality: 'high',
    style: 'natural',
  },
  {
    id: 'portrait',
    category: 'portrait',
    titleKey: 'imageStudio.templates.portrait.title',
    descriptionKey: 'imageStudio.templates.portrait.description',
    promptKey: 'imageStudio.templates.portrait.prompt',
    negativeKey: 'imageStudio.templates.portrait.negative',
    size: '1024x1536',
    aspectRatio: '2:3',
    quality: 'high',
    style: 'vivid',
  },
]);

export function templateForCategory(category: string): ImageStudioTemplate | null {
  return IMAGE_STUDIO_TEMPLATES.find((template) => template.category === category) ?? null;
}

export function templateForId(id: string): ImageStudioTemplate | null {
  return IMAGE_STUDIO_TEMPLATES.find((template) => template.id === id) ?? null;
}

export function applyTemplateToDraft(
  draft: ImageStudioComposerDraft,
  template: ImageStudioTemplate,
  translate: Translator['t'],
): ImageStudioComposerDraft {
  return {
    ...draft,
    prompt: translate(template.promptKey),
    negativePrompt: translate(template.negativeKey),
    category: template.category,
    size: template.size,
    aspectRatio: template.aspectRatio,
    quality: template.quality,
    style: template.style,
  };
}

export function imageResolutionLabel(item: ImageStudioItemPublic): string {
  if (item.width && item.height) return `${item.width} × ${item.height}`;
  const raw = item.params.size?.trim() ?? '';
  if (!raw || raw === 'auto') return '';
  const match = raw.match(/^(\d{2,4})x(\d{2,4})$/i);
  return match ? `${match[1]} × ${match[2]}` : raw;
}

export interface ImageStudioBatchGroup {
  batchId: string;
  items: ImageStudioItemPublic[];
  multi: boolean;
}

export function groupStudioItemsByBatch(
  items: readonly ImageStudioItemPublic[],
): ImageStudioBatchGroup[] {
  const groups = new Map<string, ImageStudioItemPublic[]>();
  for (const item of items) {
    const list = groups.get(item.batchId);
    if (list) list.push(item);
    else groups.set(item.batchId, [item]);
  }
  return Array.from(groups, ([batchId, grouped]) => ({
    batchId,
    items: grouped,
    multi: grouped.length > 1,
  }));
}
