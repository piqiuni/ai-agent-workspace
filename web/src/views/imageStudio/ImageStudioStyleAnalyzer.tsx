import * as React from 'react';
import { BookmarkPlus, Palette, Upload, X } from 'lucide-react';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import './registerCatalogs';
import {
  api,
  ApiError,
  type ImageStudioProviderId,
  type ImageStudioReferenceImageInput,
  type ImageStudioStyleAnalysisResult,
} from '../../lib/api';
import {
  IMAGE_STUDIO_MAX_STYLE_PROMPT_CHARS,
  IMAGE_STUDIO_MAX_THUMBNAIL_CHARS,
  isValidTemplateThumbnailDataUrl,
} from './imageStudioCustomTemplates';

export const STYLE_ANALYSIS_MAX_DIM = 1280;
export const STYLE_ANALYSIS_MAX_BYTES = 500 * 1024;
export const STYLE_THUMB_WIDTH = 160;
export const STYLE_THUMB_HEIGHT = 120;

export function fitWithinMaxDimension(
  width: number,
  height: number,
  maxDim = STYLE_ANALYSIS_MAX_DIM,
): { width: number; height: number } {
  const safeW = Math.max(1, Math.round(width));
  const safeH = Math.max(1, Math.round(height));
  const longest = Math.max(safeW, safeH);
  if (longest <= maxDim) return { width: safeW, height: safeH };
  const scale = maxDim / longest;
  return {
    width: Math.max(1, Math.round(safeW * scale)),
    height: Math.max(1, Math.round(safeH * scale)),
  };
}

export function estimateDataUrlBytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(',');
  if (comma === -1) return 0;
  const b64 = dataUrl.slice(comma + 1).trim();
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
}

function encodeCanvasUnderLimit(
  canvas: HTMLCanvasElement,
  mimeCandidates: readonly string[],
  qualities: readonly number[],
  check: (dataUrl: string) => boolean,
): string {
  let last = '';
  for (const mime of mimeCandidates) {
    for (const quality of qualities) {
      const encoded = canvas.toDataURL(mime, quality);
      last = encoded;
      if (encoded.startsWith(`data:${mime};base64,`) && check(encoded)) {
        return encoded;
      }
    }
  }
  return last;
}

export interface PreparedStyleImage {
  analysisDataUrl: string;
  thumbnailDataUrl?: string;
  name: string;
}

export async function downscaleImageForStyleAnalysis(
  source: File | string,
  fallbackName = 'style-reference.webp',
): Promise<PreparedStyleImage> {
  const objectUrl = typeof source !== 'string' ? URL.createObjectURL(source) : null;
  const imgSrc = typeof source === 'string' ? source : objectUrl!;
  const name = typeof source !== 'string' ? source.name || fallbackName : fallbackName;

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed to load image for style analysis'));
      el.src = imgSrc;
    });

    const naturalW = img.naturalWidth || img.width || 1;
    const naturalH = img.naturalHeight || img.height || 1;

    // Analysis image: <= 1280px longest side and < 500 KB.
    let target = fitWithinMaxDimension(naturalW, naturalH, STYLE_ANALYSIS_MAX_DIM);
    let analysisDataUrl = '';
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const canvas = document.createElement('canvas');
      canvas.width = target.width;
      canvas.height = target.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas 2D context is unavailable');
      ctx.drawImage(img, 0, 0, target.width, target.height);
      analysisDataUrl = encodeCanvasUnderLimit(
        canvas,
        ['image/webp', 'image/jpeg'],
        [0.84, 0.72, 0.6, 0.46],
        (url) => estimateDataUrlBytes(url) < STYLE_ANALYSIS_MAX_BYTES,
      );
      if (estimateDataUrlBytes(analysisDataUrl) < STYLE_ANALYSIS_MAX_BYTES) break;
      target = fitWithinMaxDimension(target.width * 0.75, target.height * 0.75, target.width);
    }

    // Card thumbnail: 160x120 cover-cropped WEBP (fallback JPEG), <= 24_000 chars.
    const thumbCanvas = document.createElement('canvas');
    thumbCanvas.width = STYLE_THUMB_WIDTH;
    thumbCanvas.height = STYLE_THUMB_HEIGHT;
    const thumbCtx = thumbCanvas.getContext('2d');
    let thumbnailDataUrl: string | undefined;
    if (thumbCtx) {
      const targetRatio = STYLE_THUMB_WIDTH / STYLE_THUMB_HEIGHT;
      const srcRatio = naturalW / naturalH;
      let sx = 0;
      let sy = 0;
      let sw = naturalW;
      let sh = naturalH;
      if (srcRatio > targetRatio) {
        sw = naturalH * targetRatio;
        sx = (naturalW - sw) / 2;
      } else if (srcRatio < targetRatio) {
        sh = naturalW / targetRatio;
        sy = (naturalH - sh) / 2;
      }
      thumbCtx.drawImage(img, sx, sy, sw, sh, 0, 0, STYLE_THUMB_WIDTH, STYLE_THUMB_HEIGHT);
      const rawThumb = encodeCanvasUnderLimit(
        thumbCanvas,
        ['image/webp', 'image/jpeg'],
        [0.76, 0.62, 0.48, 0.34],
        (url) => url.length <= IMAGE_STUDIO_MAX_THUMBNAIL_CHARS,
      );
      if (isValidTemplateThumbnailDataUrl(rawThumb)) {
        thumbnailDataUrl = rawThumb;
      }
    }

    return { analysisDataUrl, thumbnailDataUrl, name };
  } finally {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
}

export interface StyleAttributePill {
  key: 'medium' | 'palette' | 'lighting' | 'composition' | 'texture';
  labelKey:
    | 'imageStudio.style.attrMedium'
    | 'imageStudio.style.attrPalette'
    | 'imageStudio.style.attrLighting'
    | 'imageStudio.style.attrComposition'
    | 'imageStudio.style.attrTexture';
  value: string;
}

export function extractStyleAttributePills(
  analysis: Pick<
    ImageStudioStyleAnalysisResult,
    'medium' | 'palette' | 'lighting' | 'composition' | 'texture'
  > | null,
): StyleAttributePill[] {
  if (!analysis) return [];
  const entries: StyleAttributePill[] = [
    { key: 'medium', labelKey: 'imageStudio.style.attrMedium', value: analysis.medium },
    { key: 'palette', labelKey: 'imageStudio.style.attrPalette', value: analysis.palette },
    { key: 'lighting', labelKey: 'imageStudio.style.attrLighting', value: analysis.lighting },
    {
      key: 'composition',
      labelKey: 'imageStudio.style.attrComposition',
      value: analysis.composition,
    },
    { key: 'texture', labelKey: 'imageStudio.style.attrTexture', value: analysis.texture },
  ];
  return entries.filter((entry) => entry.value.trim().length > 0);
}

export interface PendingStyleAnalyzeRequest {
  key: number;
  image: ImageStudioReferenceImageInput;
}

export interface ImageStudioStyleAnalyzerProps {
  provider: ImageStudioProviderId;
  stylePrompt: string;
  thumbnailDataUrl?: string;
  referenceImages: readonly ImageStudioReferenceImageInput[];
  initialAnalysis?: ImageStudioStyleAnalysisResult | null;
  pendingRequest?: PendingStyleAnalyzeRequest | null;
  onStylePromptChange: (next: string) => void;
  onThumbnailChange: (next: string | undefined) => void;
  onApplyAnalysis?: (patch: {
    stylePrompt: string;
    thumbnailDataUrl?: string;
    suggestedStylePreset?: string;
  }) => void;
  onSuggestedStyleChange?: (style: string) => void;
  onToggleBindReference?: (image: ImageStudioReferenceImageInput, bound: boolean) => void;
  onSaveAsStyleTemplate?: () => void;
  onOpenSettings?: () => void;
}

export function ImageStudioStyleAnalyzer({
  provider,
  stylePrompt,
  thumbnailDataUrl,
  referenceImages,
  initialAnalysis = null,
  pendingRequest = null,
  onStylePromptChange,
  onThumbnailChange,
  onApplyAnalysis,
  onSuggestedStyleChange,
  onToggleBindReference,
  onSaveAsStyleTemplate,
  onOpenSettings,
}: ImageStudioStyleAnalyzerProps) {
  const { t, locale } = useT();
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);
  const lastRequestKeyRef = React.useRef<number | null>(null);
  const [analyzing, setAnalyzing] = React.useState(false);
  const [error, setError] = React.useState('');
  const [missingVision, setMissingVision] = React.useState(false);
  const [analysis, setAnalysis] = React.useState<ImageStudioStyleAnalysisResult | null>(
    initialAnalysis,
  );
  const [sourceImage, setSourceImage] = React.useState<ImageStudioReferenceImageInput | null>(null);
  const [bindOriginal, setBindOriginal] = React.useState(false);

  const runAnalysis = React.useCallback(
    async (
      source: File | ImageStudioReferenceImageInput,
      alreadyAttached: boolean,
    ) => {
      setAnalyzing(true);
      setError('');
      setMissingVision(false);
      try {
        const prepared =
          source instanceof File
            ? await downscaleImageForStyleAnalysis(source)
            : await downscaleImageForStyleAnalysis(source.dataUrl, source.name);
        const refEntry: ImageStudioReferenceImageInput =
          source instanceof File
            ? { dataUrl: prepared.analysisDataUrl, name: prepared.name }
            : source;
        setSourceImage(refEntry);
        setBindOriginal(alreadyAttached);

        const result = await api.analyzeImageStyle({
          image: { dataUrl: prepared.analysisDataUrl, name: prepared.name },
          provider,
          locale,
        });
        setAnalysis(result);
        if (onApplyAnalysis) {
          onApplyAnalysis({
            stylePrompt: result.stylePrompt,
            thumbnailDataUrl: prepared.thumbnailDataUrl,
            suggestedStylePreset: result.suggestedStylePreset,
          });
        } else {
          onStylePromptChange(result.stylePrompt);
          onThumbnailChange(prepared.thumbnailDataUrl);
          if (result.suggestedStylePreset && onSuggestedStyleChange) {
            onSuggestedStyleChange(result.suggestedStylePreset);
          }
        }
      } catch (cause) {
        if (cause instanceof ApiError) {
          const code = typeof cause.payload?.code === 'string' ? cause.payload.code : '';
          if (code === 'vision_model_not_configured') {
            setMissingVision(true);
            setError(t('imageStudio.style.visionNotConfigured'));
          } else {
            setError(cause.message || t('imageStudio.style.errorAnalyze'));
          }
        } else if (cause instanceof Error && cause.message) {
          setError(cause.message);
        } else {
          setError(t('imageStudio.style.errorAnalyze'));
        }
      } finally {
        setAnalyzing(false);
      }
    },
    [locale, onApplyAnalysis, onStylePromptChange, onSuggestedStyleChange, onThumbnailChange, provider, t],
  );

  React.useEffect(() => {
    if (!pendingRequest || pendingRequest.key === lastRequestKeyRef.current) return;
    lastRequestKeyRef.current = pendingRequest.key;
    void runAnalysis(pendingRequest.image, true);
  }, [pendingRequest, runAnalysis]);

  const pills = extractStyleAttributePills(analysis);
  const safeThumb = isValidTemplateThumbnailDataUrl(thumbnailDataUrl)
    ? thumbnailDataUrl
    : undefined;
  const effectiveBound =
    bindOriginal ||
    Boolean(sourceImage && referenceImages.some((entry) => entry.dataUrl === sourceImage.dataUrl));

  const handleToggleBind = (checked: boolean) => {
    setBindOriginal(checked);
    if (sourceImage && onToggleBindReference) {
      onToggleBindReference(sourceImage, checked);
    }
  };

  const handleClear = () => {
    setAnalysis(null);
    setSourceImage(null);
    setBindOriginal(false);
    setError('');
    setMissingVision(false);
    if (onApplyAnalysis) {
      onApplyAnalysis({ stylePrompt: '', thumbnailDataUrl: undefined });
    } else {
      onStylePromptChange('');
      onThumbnailChange(undefined);
    }
  };

  return (
    <section className="image-studio-style-analyzer" data-image-studio-style-analyzer="true">
      <div className="image-studio-style-head">
        <span className="image-studio-style-title">
          <Palette size={13} aria-hidden="true" />
          <span>{t('imageStudio.style.heading')}</span>
        </span>
        <div className="image-studio-style-head-actions">
          <button
            type="button"
            className="button button--ghost button--small"
            disabled={analyzing}
            data-image-studio-style-upload="true"
            onClick={() => fileInputRef.current?.click()}
          >
            {analyzing ? <Spinner size={12} /> : <Upload size={12} aria-hidden="true" />}
            <span>
              {analyzing ? t('imageStudio.style.analyzing') : t('imageStudio.style.analyzeBtn')}
            </span>
          </button>
          {(stylePrompt.trim() || analysis || safeThumb) ? (
            <button
              type="button"
              className="icon-button"
              aria-label={t('imageStudio.style.clear')}
              title={t('imageStudio.style.clear')}
              data-image-studio-style-clear="true"
              onClick={handleClear}
            >
              <X size={12} aria-hidden="true" />
            </button>
          ) : null}
        </div>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          hidden
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file) void runAnalysis(file, false);
            event.target.value = '';
          }}
        />
      </div>

      {!analysis && !stylePrompt.trim() && !error && !analyzing ? (
        <p className="image-studio-ref-hint">{t('imageStudio.style.hint')}</p>
      ) : null}

      {error ? (
        <div className="image-studio-error image-studio-error--action" role="alert">
          <span>{error}</span>
          {missingVision && onOpenSettings ? (
            <button
              type="button"
              className="button button--ghost button--small"
              onClick={onOpenSettings}
            >
              {t('imageStudio.settings.open')}
            </button>
          ) : null}
        </div>
      ) : null}

      {(analysis || safeThumb || stylePrompt.trim()) ? (
        <div className="image-studio-style-body">
          {(analysis || safeThumb) ? (
            <div className="image-studio-style-summary">
              {safeThumb ? (
                <img
                  src={safeThumb}
                  alt={analysis?.styleName || t('imageStudio.style.heading')}
                  className="image-studio-style-thumb"
                  data-image-studio-style-thumb="true"
                />
              ) : null}
              {analysis ? (
                <div className="image-studio-style-meta">
                  <strong>{analysis.styleName}</strong>
                  {analysis.summary ? <span>{analysis.summary}</span> : null}
                </div>
              ) : null}
            </div>
          ) : null}

          {pills.length > 0 ? (
            <div className="image-studio-style-pills" data-image-studio-style-pills="true">
              {pills.map((pill) => (
                <span key={pill.key} className="image-studio-style-pill">
                  <b>{t(pill.labelKey)}</b>
                  <span>{pill.value}</span>
                </span>
              ))}
            </div>
          ) : null}

          <label className="image-studio-field">
            <span>{t('imageStudio.style.promptLabel')}</span>
            <textarea
              rows={3}
              maxLength={IMAGE_STUDIO_MAX_STYLE_PROMPT_CHARS}
              data-image-studio-style-prompt="true"
              value={stylePrompt}
              placeholder={t('imageStudio.style.promptPlaceholder')}
              onChange={(event) => onStylePromptChange(event.target.value)}
            />
          </label>

          {sourceImage ? (
            <label className="image-studio-template-check image-studio-style-bind">
              <input
                type="checkbox"
                data-image-studio-style-bind-ref="true"
                checked={effectiveBound}
                onChange={(event) => handleToggleBind(event.target.checked)}
              />
              <span>{t('imageStudio.style.bindReference')}</span>
            </label>
          ) : null}

          {sourceImage && effectiveBound && provider === 'gemini-imagen' ? (
            <p
              className="image-studio-hint"
              role="alert"
              data-image-studio-style-imagen-warn="true"
            >
              {t('imageStudio.style.imagenRefWarning')}
            </p>
          ) : null}

          {stylePrompt.trim() && onSaveAsStyleTemplate ? (
            <button
              type="button"
              className="button button--ghost button--small image-studio-save-style-btn"
              data-image-studio-save-style-template="true"
              onClick={onSaveAsStyleTemplate}
            >
              <BookmarkPlus size={13} aria-hidden="true" />
              <span>{t('imageStudio.style.saveAsTemplate')}</span>
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
