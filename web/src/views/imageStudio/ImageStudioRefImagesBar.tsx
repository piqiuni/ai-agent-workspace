import * as React from 'react';
import { ImagePlus, Palette, X } from 'lucide-react';
import type { ImageStudioReferenceImageInput } from '../../lib/api';
import { useT } from '../../i18n/store';
import './registerCatalogs';

export const MAX_REF_IMAGES = 4;
export const MAX_REF_TOTAL_BYTES = 4 * 1024 * 1024;

export async function filesToReferenceImages(
  files: readonly File[],
  existing: readonly ImageStudioReferenceImageInput[],
): Promise<{ next: ImageStudioReferenceImageInput[]; rejected: number }> {
  const out = [...existing];
  let totalBytes = out.reduce((acc, item) => acc + Math.floor((item.dataUrl.length * 3) / 4), 0);
  let rejected = 0;

  for (const file of files) {
    if (!file.type.toLowerCase().startsWith('image/')) {
      rejected += 1;
      continue;
    }
    if (out.length >= MAX_REF_IMAGES) {
      rejected += 1;
      continue;
    }
    if (totalBytes + file.size > MAX_REF_TOTAL_BYTES) {
      rejected += 1;
      continue;
    }
    const dataUrl = await new Promise<string | null>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(file);
    });
    if (!dataUrl || !/^data:image\/(?:png|jpeg|jpg|webp|gif);base64,/i.test(dataUrl)) {
      rejected += 1;
      continue;
    }
    totalBytes += file.size;
    out.push({ dataUrl, name: file.name || `ref-${out.length + 1}.png` });
  }
  return { next: out, rejected };
}

export interface ImageStudioRefImagesBarProps {
  items: readonly ImageStudioReferenceImageInput[];
  unsupported?: boolean;
  onAddFiles: (files: readonly File[]) => void;
  onRemove: (index: number) => void;
  onAnalyzeStyle?: (image: ImageStudioReferenceImageInput, index: number) => void;
}

export function ImageStudioRefImagesBar({
  items,
  unsupported = false,
  onAddFiles,
  onRemove,
  onAnalyzeStyle,
}: ImageStudioRefImagesBarProps) {
  const { t } = useT();
  const inputRef = React.useRef<HTMLInputElement | null>(null);

  return (
    <div
      className="image-studio-ref-bar"
      data-image-studio-ref-bar="true"
      onDragOver={(event) => {
        if (event.dataTransfer?.types?.includes('Files')) event.preventDefault();
      }}
      onDrop={(event) => {
        if (!event.dataTransfer?.files?.length) return;
        event.preventDefault();
        onAddFiles(Array.from(event.dataTransfer.files));
      }}
    >
      <div className="image-studio-ref-bar__head">
        <span className="image-studio-ref-bar__label">
          {t('imageStudio.refs.label', { count: items.length, max: MAX_REF_IMAGES })}
        </span>
        <button
          type="button"
          className="button button--ghost button--small"
          disabled={items.length >= MAX_REF_IMAGES}
          data-image-studio-add-ref="true"
          onClick={() => inputRef.current?.click()}
        >
          <ImagePlus size={12} aria-hidden="true" />
          <span>{t('imageStudio.refs.add')}</span>
        </button>
        <input
          ref={inputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          multiple
          hidden
          onChange={(event) => {
            const list = event.target.files ? Array.from(event.target.files) : [];
            if (list.length > 0) onAddFiles(list);
            event.target.value = '';
          }}
        />
      </div>

      {unsupported && items.length > 0 ? (
        <p className="image-studio-error" role="alert">
          {t('imageStudio.refs.imagenUnsupported')}
        </p>
      ) : null}

      {items.length > 0 ? (
        <div className="image-studio-ref-strip">
          {items.map((img, idx) => (
            <div className="image-studio-ref-thumb" key={`${idx}-${img.name ?? 'ref'}`}>
              <img src={img.dataUrl} alt={img.name ?? `ref-${idx + 1}`} />
              <button
                type="button"
                className="icon-button image-studio-ref-remove"
                aria-label={t('imageStudio.refs.remove')}
                onClick={() => onRemove(idx)}
              >
                <X size={11} aria-hidden="true" />
              </button>
              {onAnalyzeStyle ? (
                <button
                  type="button"
                  className="image-studio-ref-analyze"
                  data-image-studio-ref-analyze={String(idx)}
                  aria-label={t('imageStudio.refs.analyzeStyle')}
                  title={t('imageStudio.refs.analyzeStyle')}
                  onClick={() => onAnalyzeStyle(img, idx)}
                >
                  <Palette size={10} aria-hidden="true" />
                  <span>{t('imageStudio.refs.analyzeStyle')}</span>
                </button>
              ) : null}
            </div>
          ))}
        </div>
      ) : (
        <p className="image-studio-ref-hint">{t('imageStudio.refs.hint')}</p>
      )}
    </div>
  );
}
