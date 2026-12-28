import * as React from 'react';
import { BookmarkPlus, ChevronDown, LayoutTemplate, RotateCcw, Sparkles, X } from 'lucide-react';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import './registerCatalogs';
import type {
  ImageStudioGenerateRequest,
  ImageStudioItemPublic,
  ImageStudioProviderId,
  ImageStudioQuality,
  ImageStudioReferenceImageInput,
  ImageStudioResponseFormat,
  ImageStudioSettingsPublic,
} from '../../lib/api';
import { handleComposerPasteEvent } from '../../components/composer/composerAttachments';
import {
  filesToReferenceImages,
  ImageStudioRefImagesBar,
  MAX_REF_IMAGES,
} from './ImageStudioRefImagesBar';
import {
  ImageStudioStyleAnalyzer,
  type PendingStyleAnalyzeRequest,
} from './ImageStudioStyleAnalyzer';
import type { ImageStudioTemplate } from './imageStudioTemplates';
import {
  isCustomImageStudioTemplate,
  type CustomImageStudioTemplate,
} from './imageStudioCustomTemplates';

export interface ImageStudioComposerDraft {
  provider: ImageStudioProviderId;
  model: string;
  prompt: string;
  negativePrompt: string;
  category: string;
  size: string;
  aspectRatio: string;
  quality: ImageStudioQuality;
  style: string;
  n: number;
  seed: string;
  responseFormat: ImageStudioResponseFormat;
  steps: string;
  guidanceScale: string;
  extraParamsJson: string;
  stylePrompt?: string;
  styleThumbnailDataUrl?: string;
  referenceImages?: ImageStudioReferenceImageInput[];
}

export const IMAGE_SIZE_PRESETS = [
  '1024x1024',
  '1536x1024',
  '1024x1536',
  '1792x1024',
  '1024x1792',
  '512x512',
  'auto',
] as const;

export const IMAGE_ASPECT_RATIO_PRESETS = [
  '1:1',
  '16:9',
  '9:16',
  '4:3',
  '3:4',
  '3:2',
  '2:3',
] as const;

export const DEFAULT_COMPOSER_DRAFT: ImageStudioComposerDraft = {
  provider: 'openai-compatible',
  model: 'gpt-image-1',
  prompt: '',
  negativePrompt: '',
  category: '',
  size: '1024x1024',
  aspectRatio: '1:1',
  quality: 'auto',
  style: '',
  n: 1,
  seed: '',
  responseFormat: 'b64_json',
  steps: '',
  guidanceScale: '',
  extraParamsJson: '',
};

export function draftFromSettings(
  settings: ImageStudioSettingsPublic,
): ImageStudioComposerDraft {
  const active = settings.activeProvider;
  const providerCfg = settings.providers[active];
  return {
    provider: active,
    model: providerCfg?.model || settings.defaults.model || 'gpt-image-1',
    prompt: '',
    negativePrompt: '',
    category: '',
    size: settings.defaults.size || '1024x1024',
    aspectRatio: settings.defaults.aspectRatio || '1:1',
    quality: settings.defaults.quality || 'auto',
    style: settings.defaults.style || '',
    n: settings.defaults.n || 1,
    seed: '',
    responseFormat: settings.defaults.responseFormat || 'b64_json',
    steps: settings.defaults.steps !== null ? String(settings.defaults.steps) : '',
    guidanceScale:
      settings.defaults.guidanceScale !== null ? String(settings.defaults.guidanceScale) : '',
    extraParamsJson: '',
  };
}

export function draftFromHistoryItem(item: ImageStudioItemPublic): ImageStudioComposerDraft {
  const extraKeys = Object.keys(item.params.extraParams ?? {});
  return {
    provider: item.provider,
    model: item.model,
    prompt: item.prompt,
    negativePrompt: item.negativePrompt ?? '',
    category: item.params.category ?? '',
    size: item.params.size || '1024x1024',
    aspectRatio: item.params.aspectRatio || '1:1',
    quality: item.params.quality || 'auto',
    style: item.params.style ?? '',
    n: item.params.n || 1,
    seed: item.params.seed !== null ? String(item.params.seed) : '',
    responseFormat: item.params.responseFormat || 'b64_json',
    steps: item.params.steps !== null ? String(item.params.steps) : '',
    guidanceScale:
      item.params.guidanceScale !== null ? String(item.params.guidanceScale) : '',
    extraParamsJson: extraKeys.length > 0 ? JSON.stringify(item.params.extraParams, null, 2) : '',
  };
}

export type ComposerValidationErrorKey =
  | 'imageStudio.composer.validation.promptRequired'
  | 'imageStudio.composer.validation.invalidExtraJson'
  | 'imageStudio.composer.validation.invalidSeed'
  | 'imageStudio.composer.validation.invalidSteps'
  | 'imageStudio.composer.validation.invalidGuidance';

export function buildGeneratePayload(
  draft: ImageStudioComposerDraft,
):
  | { ok: true; payload: ImageStudioGenerateRequest }
  | { ok: false; errorKey: ComposerValidationErrorKey } {
  const basePrompt = draft.prompt.trim();
  if (!basePrompt) {
    return { ok: false, errorKey: 'imageStudio.composer.validation.promptRequired' };
  }
  const stylePrompt = draft.stylePrompt?.trim() ?? '';
  const prompt = [basePrompt, stylePrompt ? `Visual style: ${stylePrompt}` : '']
    .filter(Boolean)
    .join('\n\n');

  let seed: number | null = null;
  if (draft.seed.trim() !== '') {
    const parsed = Number(draft.seed.trim());
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 2_147_483_647) {
      return { ok: false, errorKey: 'imageStudio.composer.validation.invalidSeed' };
    }
    seed = parsed;
  }

  let steps: number | null = null;
  if (draft.steps.trim() !== '') {
    const parsed = Number(draft.steps.trim());
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 150) {
      return { ok: false, errorKey: 'imageStudio.composer.validation.invalidSteps' };
    }
    steps = parsed;
  }

  let guidanceScale: number | null = null;
  if (draft.guidanceScale.trim() !== '') {
    const parsed = Number(draft.guidanceScale.trim());
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 30) {
      return { ok: false, errorKey: 'imageStudio.composer.validation.invalidGuidance' };
    }
    guidanceScale = parsed;
  }

  let extraParams: Record<string, unknown> | undefined;
  const rawExtra = draft.extraParamsJson.trim();
  if (rawExtra) {
    try {
      const parsed: unknown = JSON.parse(rawExtra);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, errorKey: 'imageStudio.composer.validation.invalidExtraJson' };
      }
      extraParams = parsed as Record<string, unknown>;
    } catch {
      return { ok: false, errorKey: 'imageStudio.composer.validation.invalidExtraJson' };
    }
  }

  return {
    ok: true,
    payload: {
      provider: draft.provider,
      model: draft.model.trim() || undefined,
      prompt,
      negativePrompt: draft.negativePrompt.trim() || undefined,
      category: draft.category.trim() || undefined,
      size: draft.size.trim() || undefined,
      aspectRatio: draft.aspectRatio.trim() || undefined,
      quality: draft.quality,
      style: draft.style.trim() || undefined,
      n: Math.min(4, Math.max(1, Math.trunc(draft.n || 1))),
      seed,
      responseFormat: draft.responseFormat,
      steps,
      guidanceScale,
      extraParams,
      ...(draft.referenceImages?.length ? { referenceImages: draft.referenceImages } : {}),
    },
  };
}

export interface ImageStudioComposerProps {
  draft: ImageStudioComposerDraft;
  settings: ImageStudioSettingsPublic | null;
  generating: boolean;
  error: string;
  template?: ImageStudioTemplate | CustomImageStudioTemplate | null;
  onChange: (next: ImageStudioComposerDraft) => void;
  onGenerate: () => void;
  onRetryGenerate?: () => void;
  onClearTemplate?: () => void;
  onSaveAsTemplate?: () => void;
  onOpenSettings?: () => void;
}

function isLoopbackBaseUrl(raw?: string): boolean {
  if (!raw) return false;
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1';
  } catch {
    return false;
  }
}

export function ImageStudioComposer({
  draft,
  settings,
  generating,
  error,
  template = null,
  onChange,
  onGenerate,
  onRetryGenerate,
  onClearTemplate,
  onSaveAsTemplate,
  onOpenSettings,
}: ImageStudioComposerProps) {
  const { t } = useT();
  const styleReqSeqRef = React.useRef(0);
  const [pendingStyleReq, setPendingStyleReq] = React.useState<PendingStyleAnalyzeRequest | null>(
    null,
  );

  const templateTitle = template
    ? isCustomImageStudioTemplate(template)
      ? template.name
      : t(template.titleKey)
    : '';
  const templateDescription = template
    ? isCustomImageStudioTemplate(template)
      ? template.description
      : t(template.descriptionKey)
    : '';
  const templatePrompt = template
    ? isCustomImageStudioTemplate(template)
      ? template.prompt
      : t(template.promptKey)
    : '';

  const activeProviderCfg = settings?.providers[draft.provider];
  const needsKeyWarning =
    Boolean(settings) &&
    !activeProviderCfg?.apiKeyConfigured &&
    !activeProviderCfg?.modelEndpointId &&
    !activeProviderCfg?.providerAccountId &&
    !isLoopbackBaseUrl(activeProviderCfg?.apiBaseUrl);

  const attachReferenceFiles = async (files: readonly File[]) => {
    const result = await filesToReferenceImages(files, draft.referenceImages ?? []);
    if (result.next.length !== (draft.referenceImages?.length ?? 0)) {
      onChange({ ...draft, referenceImages: result.next });
    }
  };

  const handleProviderChange = (nextProvider: ImageStudioProviderId) => {
    const nextModel = settings?.providers[nextProvider]?.model ?? draft.model;
    onChange({ ...draft, provider: nextProvider, model: nextModel });
  };

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!generating) onGenerate();
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !generating) {
      event.preventDefault();
      onGenerate();
    }
  };

  return (
    <form className="image-studio-composer" onSubmit={handleSubmit}>
      <div className="image-studio-composer-head">
        <div>
          <h3 className="image-studio-panel-title">{t('imageStudio.composer.heading')}</h3>
        </div>
      </div>

      {template ? (
        <section
          className="image-studio-template-detail"
          data-image-studio-template-detail={template.id}
          aria-label={templateTitle}
        >
          <div className="image-studio-template-detail-head">
            <LayoutTemplate size={14} aria-hidden="true" />
            <div>
              <strong>{templateTitle}</strong>
              {templateDescription ? <span>{templateDescription}</span> : null}
            </div>
            {onClearTemplate ? (
              <button
                type="button"
                className="icon-button"
                aria-label={t('imageStudio.templates.clear')}
                title={t('imageStudio.templates.clear')}
                onClick={onClearTemplate}
              >
                <X size={13} aria-hidden="true" />
              </button>
            ) : null}
          </div>
          <p>{templatePrompt}</p>
        </section>
      ) : null}

      <div className="image-studio-row">
        <label className="image-studio-field">
          <span>{t('imageStudio.composer.provider')}</span>
          <select
            value={draft.provider}
            onChange={(e) => handleProviderChange(e.target.value as ImageStudioProviderId)}
          >
            <option value="openai-compatible">
              {t('imageStudio.provider.openaiCompatibleShort')}
            </option>
            <option value="gemini-imagen">{t('imageStudio.provider.geminiImagenShort')}</option>
            <option value="gemini-generate">
              {t('imageStudio.provider.geminiGenerateShort')}
            </option>
          </select>
        </label>

        <label className="image-studio-field">
          <span>{t('imageStudio.composer.model')}</span>
          <input
            type="text"
            value={draft.model}
            placeholder={t('imageStudio.settings.modelPlaceholder')}
            onChange={(e) => onChange({ ...draft, model: e.target.value })}
          />
        </label>
      </div>

      {needsKeyWarning ? (
        <div className="image-studio-hint" role="note">
          <span>{t('imageStudio.composer.keyMissingHint')}</span>
        </div>
      ) : null}

      <label className="image-studio-field">
        <span>{t('imageStudio.composer.prompt')}</span>
        <textarea
          data-image-studio-prompt="true"
          rows={5}
          value={draft.prompt}
          placeholder={t('imageStudio.composer.promptPlaceholder')}
          onChange={(e) => onChange({ ...draft, prompt: e.target.value })}
          onKeyDown={handleKeyDown}
          onPaste={(event) => {
            handleComposerPasteEvent(event, (files) => void attachReferenceFiles(files));
          }}
        />
      </label>

      <label className="image-studio-field">
        <span>{t('imageStudio.composer.aspectRatio')}</span>
        <select
          value={draft.aspectRatio}
          onChange={(e) => {
            const nextRatio = e.target.value;
            const ratioToSize: Record<string, string> = {
              '1:1': '1024x1024',
              '16:9': '1792x1024',
              '9:16': '1024x1792',
              '3:2': '1536x1024',
              '2:3': '1024x1536',
            };
            const linkedSize = ratioToSize[nextRatio];
            onChange({
              ...draft,
              aspectRatio: nextRatio,
              ...(linkedSize ? { size: linkedSize } : {}),
            });
          }}
        >
          {IMAGE_ASPECT_RATIO_PRESETS.map((ratio) => {
            const ratioToSize: Record<string, string> = {
              '1:1': '1024x1024',
              '16:9': '1792x1024',
              '9:16': '1024x1792',
              '3:2': '1536x1024',
              '2:3': '1024x1536',
            };
            const paired = ratioToSize[ratio];
            return (
              <option key={ratio} value={ratio}>
                {paired ? `${ratio} (${paired})` : ratio}
              </option>
            );
          })}
        </select>
      </label>

      <details className="image-studio-advanced-details" data-image-studio-advanced="true">
        <summary className="image-studio-advanced-summary">
          <ChevronDown size={13} className="image-studio-advanced-chevron" aria-hidden="true" />
          <span>{t('imageStudio.composer.advancedShow')}</span>
        </summary>

        <div className="image-studio-advanced">
          <p className="image-studio-panel-subtitle">
            {t('imageStudio.composer.headingHint')}
          </p>

          <label className="image-studio-field">
            <span>{t('imageStudio.composer.size')}</span>
            <select
              value={
                (IMAGE_SIZE_PRESETS as readonly string[]).includes(draft.size)
                  ? draft.size
                  : 'custom'
              }
              onChange={(e) => {
                if (e.target.value !== 'custom') {
                  onChange({ ...draft, size: e.target.value });
                }
              }}
            >
              {IMAGE_SIZE_PRESETS.map((preset) => (
                <option key={preset} value={preset}>
                  {preset}
                </option>
              ))}
              <option value="custom">{t('imageStudio.composer.sizeCustom')}</option>
            </select>
          </label>

          {!(IMAGE_SIZE_PRESETS as readonly string[]).includes(draft.size) ? (
            <label className="image-studio-field">
              <span>{t('imageStudio.composer.sizeCustom')}</span>
              <input
                type="text"
                value={draft.size}
                placeholder="1024x1024"
                onChange={(e) => onChange({ ...draft, size: e.target.value })}
              />
            </label>
          ) : null}

          <label className="image-studio-field">
            <span>{t('imageStudio.composer.negativePrompt')}</span>
            <textarea
              rows={2}
              value={draft.negativePrompt}
              placeholder={t('imageStudio.composer.negativePlaceholder')}
              onChange={(e) => onChange({ ...draft, negativePrompt: e.target.value })}
            />
          </label>

          <ImageStudioRefImagesBar
            items={draft.referenceImages ?? []}
            unsupported={draft.provider === 'gemini-imagen'}
            onAddFiles={(files) => void attachReferenceFiles(files)}
            onRemove={(idx) =>
              onChange({
                ...draft,
                referenceImages: (draft.referenceImages ?? []).filter((_, i) => i !== idx),
              })
            }
            onAnalyzeStyle={(image) => {
              styleReqSeqRef.current += 1;
              setPendingStyleReq({ key: styleReqSeqRef.current, image });
            }}
          />

          <ImageStudioStyleAnalyzer
            provider={draft.provider}
            stylePrompt={draft.stylePrompt ?? ''}
            thumbnailDataUrl={draft.styleThumbnailDataUrl}
            referenceImages={draft.referenceImages ?? []}
            pendingRequest={pendingStyleReq}
            onStylePromptChange={(stylePrompt) => onChange({ ...draft, stylePrompt })}
            onThumbnailChange={(styleThumbnailDataUrl) =>
              onChange({ ...draft, styleThumbnailDataUrl })
            }
            onApplyAnalysis={(patch) =>
              onChange({
                ...draft,
                stylePrompt: patch.stylePrompt,
                styleThumbnailDataUrl: patch.thumbnailDataUrl,
                ...(patch.suggestedStylePreset ? { style: patch.suggestedStylePreset } : {}),
              })
            }
            onToggleBindReference={(image, bound) => {
              const current = draft.referenceImages ?? [];
              if (bound) {
                if (current.some((entry) => entry.dataUrl === image.dataUrl)) return;
                if (current.length >= MAX_REF_IMAGES) return;
                onChange({ ...draft, referenceImages: [...current, image] });
              } else {
                onChange({
                  ...draft,
                  referenceImages: current.filter((entry) => entry.dataUrl !== image.dataUrl),
                });
              }
            }}
            onSaveAsStyleTemplate={onSaveAsTemplate}
            onOpenSettings={onOpenSettings}
          />

          <div className="image-studio-row">
            <label className="image-studio-field">
              <span>{t('imageStudio.composer.quality')}</span>
              <select
                value={draft.quality}
                onChange={(e) =>
                  onChange({ ...draft, quality: e.target.value as ImageStudioQuality })
                }
              >
                <option value="auto">{t('imageStudio.quality.auto')}</option>
                <option value="standard">{t('imageStudio.quality.standard')}</option>
                <option value="hd">{t('imageStudio.quality.hd')}</option>
                <option value="low">{t('imageStudio.quality.low')}</option>
                <option value="medium">{t('imageStudio.quality.medium')}</option>
                <option value="high">{t('imageStudio.quality.high')}</option>
              </select>
            </label>

            <label className="image-studio-field">
              <span>{t('imageStudio.composer.style')}</span>
              <select
                value={draft.style}
                onChange={(e) => onChange({ ...draft, style: e.target.value })}
              >
                <option value="">{t('imageStudio.composer.styleDefault')}</option>
                <option value="vivid">{t('imageStudio.composer.styleVivid')}</option>
                <option value="natural">{t('imageStudio.composer.styleNatural')}</option>
              </select>
            </label>
          </div>

          <div className="image-studio-row">
            <label className="image-studio-field">
              <span>{t('imageStudio.composer.count')}</span>
              <select
                value={String(draft.n)}
                onChange={(e) => onChange({ ...draft, n: Number(e.target.value) })}
              >
                {[1, 2, 3, 4].map((count) => (
                  <option key={count} value={String(count)}>
                    {count}
                  </option>
                ))}
              </select>
            </label>

            <label className="image-studio-field">
              <span>{t('imageStudio.composer.seed')}</span>
              <input
                type="number"
                min={0}
                max={2147483647}
                value={draft.seed}
                placeholder={t('imageStudio.composer.seedPlaceholder')}
                onChange={(e) => onChange({ ...draft, seed: e.target.value })}
              />
            </label>
          </div>

          <label className="image-studio-field">
            <span>{t('imageStudio.composer.responseFormat')}</span>
            <select
              value={draft.responseFormat}
              onChange={(e) =>
                onChange({
                  ...draft,
                  responseFormat: e.target.value as ImageStudioResponseFormat,
                })
              }
            >
              <option value="b64_json">{t('imageStudio.composer.formatB64')}</option>
              <option value="url">{t('imageStudio.composer.formatUrl')}</option>
            </select>
          </label>

          <div className="image-studio-row">
            <label className="image-studio-field">
              <span>{t('imageStudio.composer.steps')}</span>
              <input
                type="number"
                min={1}
                max={150}
                value={draft.steps}
                placeholder={t('imageStudio.composer.stepsPlaceholder')}
                onChange={(e) => onChange({ ...draft, steps: e.target.value })}
              />
            </label>

            <label className="image-studio-field">
              <span>{t('imageStudio.composer.guidance')}</span>
              <input
                type="number"
                min={0}
                max={30}
                step="0.5"
                value={draft.guidanceScale}
                placeholder={t('imageStudio.composer.guidancePlaceholder')}
                onChange={(e) => onChange({ ...draft, guidanceScale: e.target.value })}
              />
            </label>
          </div>

          <label className="image-studio-field">
            <span>{t('imageStudio.composer.extraParams')}</span>
            <textarea
              rows={3}
              value={draft.extraParamsJson}
              placeholder={t('imageStudio.composer.extraParamsPlaceholder')}
              onChange={(e) => onChange({ ...draft, extraParamsJson: e.target.value })}
            />
            <span className="image-studio-field-hint">
              {t('imageStudio.composer.extraParamsHint')}
            </span>
          </label>
        </div>
      </details>

      {error ? (
        <div className="image-studio-error image-studio-error--action" role="alert">
          <span>{error}</span>
          {onRetryGenerate && !generating ? (
            <button
              type="button"
              className="button button--ghost button--small"
              onClick={onRetryGenerate}
            >
              <RotateCcw size={12} aria-hidden="true" />
              <span>{t('imageStudio.composer.retry')}</span>
            </button>
          ) : null}
        </div>
      ) : null}

      {generating ? (
        <div className="image-studio-generating" role="status" aria-live="polite">
          <Spinner size={14} />
          <span>{t('imageStudio.composer.generatingHint')}</span>
        </div>
      ) : null}

      <div className="image-studio-composer-actions">
        <button
          type="submit"
          className="button button--accent image-studio-submit"
          disabled={generating}
          aria-busy={generating}
          data-image-studio-generate="true"
        >
          {generating ? <Spinner size={14} /> : <Sparkles size={14} aria-hidden="true" />}
          <span>
            {generating
              ? t('imageStudio.composer.generating')
              : t('imageStudio.composer.generate')}
          </span>
        </button>

        {onSaveAsTemplate ? (
          <button
            type="button"
            className="button button--ghost button--small image-studio-save-template-btn"
            data-image-studio-save-template="true"
            onClick={onSaveAsTemplate}
          >
            <BookmarkPlus size={14} aria-hidden="true" />
            <span>{t('imageStudio.templates.saveCurrent')}</span>
          </button>
        ) : null}
      </div>
    </form>
  );
}
