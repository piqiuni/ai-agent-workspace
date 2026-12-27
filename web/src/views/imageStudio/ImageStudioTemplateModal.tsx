import * as React from 'react';
import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { useT } from '../../i18n/store';
import './registerCatalogs';
import type { ImageStudioQuality } from '../../lib/api';
import {
  IMAGE_ASPECT_RATIO_PRESETS,
  IMAGE_SIZE_PRESETS,
} from './ImageStudioComposer';
import {
  IMAGE_STUDIO_MAX_STYLE_PROMPT_CHARS,
  isValidTemplateThumbnailDataUrl,
  type CustomImageStudioTemplateInput,
} from './imageStudioCustomTemplates';

export interface ImageStudioTemplateModalProps {
  open: boolean;
  mode: 'create' | 'edit';
  initialValue: CustomImageStudioTemplateInput;
  onClose: () => void;
  onSave: (input: CustomImageStudioTemplateInput) => void;
}

export function ImageStudioTemplateModal({
  open,
  mode,
  initialValue,
  onClose,
  onSave,
}: ImageStudioTemplateModalProps) {
  const { t } = useT();
  const [form, setForm] = useState<CustomImageStudioTemplateInput>(initialValue);
  const [error, setError] = useState('');
  const nameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setForm(initialValue);
    setError('');
    const timer = window.setTimeout(() => {
      nameInputRef.current?.focus();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [open, initialValue]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const title =
    mode === 'edit'
      ? t('imageStudio.templates.modalEditTitle')
      : t('imageStudio.templates.modalCreateTitle');

  const effectiveAspectRatio = form.aspectRatio?.trim() || '1:1';
  const effectiveSize = form.size?.trim() || '1024x1024';
  const aspectRatioOptions = (IMAGE_ASPECT_RATIO_PRESETS as readonly string[]).includes(
    effectiveAspectRatio,
  )
    ? [...IMAGE_ASPECT_RATIO_PRESETS]
    : [effectiveAspectRatio, ...IMAGE_ASPECT_RATIO_PRESETS];
  const sizeOptions = (IMAGE_SIZE_PRESETS as readonly string[]).includes(effectiveSize)
    ? [...IMAGE_SIZE_PRESETS]
    : [effectiveSize, ...IMAGE_SIZE_PRESETS];

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!form.name.trim()) {
      setError(t('imageStudio.templates.validation.nameRequired'));
      return;
    }
    if (!form.prompt.trim() && !form.stylePrompt?.trim()) {
      setError(t('imageStudio.templates.validation.promptOrStyleRequired'));
      return;
    }
    setError('');
    onSave(
      form.includeAspectRatio
        ? {
            ...form,
            aspectRatio: effectiveAspectRatio,
            size: effectiveSize,
          }
        : form,
    );
  };

  return (
    <div className="image-studio-modal-layer" data-image-studio-template-modal="true">
      <button
        type="button"
        className="image-studio-drawer-backdrop"
        aria-label={t('imageStudio.templates.modalClose')}
        onClick={onClose}
      />
      <div
        className="image-studio-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="image-studio-template-modal-title"
      >
        <div className="image-studio-drawer-head">
          <h3 id="image-studio-template-modal-title">{title}</h3>
          <button
            type="button"
            className="icon-button"
            aria-label={t('imageStudio.templates.modalClose')}
            onClick={onClose}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>

        <form className="image-studio-modal-body" onSubmit={handleSubmit}>
          <div className="image-studio-row">
            <label className="image-studio-field">
              <span>{t('imageStudio.templates.fieldName')}</span>
              <input
                ref={nameInputRef}
                type="text"
                maxLength={80}
                data-image-studio-template-name-input="true"
                value={form.name}
                placeholder={t('imageStudio.templates.fieldNamePlaceholder')}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
              />
            </label>

            <label className="image-studio-field">
              <span>{t('imageStudio.templates.fieldCategory')}</span>
              <input
                type="text"
                maxLength={60}
                data-image-studio-template-category-input="true"
                value={form.category ?? ''}
                placeholder={t('imageStudio.templates.fieldCategoryPlaceholder')}
                onChange={(e) => setForm({ ...form, category: e.target.value })}
              />
            </label>
          </div>

          <label className="image-studio-field">
            <span>{t('imageStudio.templates.fieldDescription')}</span>
            <input
              type="text"
              maxLength={240}
              data-image-studio-template-desc-input="true"
              value={form.description ?? ''}
              placeholder={t('imageStudio.templates.fieldDescriptionPlaceholder')}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
            />
          </label>

          {isValidTemplateThumbnailDataUrl(form.thumbnailDataUrl) ? (
            <div className="image-studio-template-modal-thumb">
              <img src={form.thumbnailDataUrl} alt={t('imageStudio.templates.thumbnailLabel')} />
              <div>
                <span>{t('imageStudio.templates.thumbnailLabel')}</span>
                <button
                  type="button"
                  className="button button--ghost button--small"
                  onClick={() => setForm({ ...form, thumbnailDataUrl: undefined })}
                >
                  {t('imageStudio.templates.thumbnailRemove')}
                </button>
              </div>
            </div>
          ) : null}

          <label className="image-studio-field">
            <span>{t('imageStudio.composer.prompt')}</span>
            <textarea
              rows={4}
              data-image-studio-template-prompt-input="true"
              value={form.prompt}
              placeholder={t('imageStudio.composer.promptPlaceholder')}
              onChange={(e) => setForm({ ...form, prompt: e.target.value })}
            />
          </label>

          <label className="image-studio-field">
            <span>{t('imageStudio.templates.fieldStylePrompt')}</span>
            <textarea
              rows={3}
              maxLength={IMAGE_STUDIO_MAX_STYLE_PROMPT_CHARS}
              data-image-studio-template-style-prompt-input="true"
              value={form.stylePrompt ?? ''}
              placeholder={t('imageStudio.templates.fieldStylePromptPlaceholder')}
              onChange={(e) => setForm({ ...form, stylePrompt: e.target.value })}
            />
            <span className="image-studio-field-hint">
              {t('imageStudio.templates.fieldStylePromptHint')}
            </span>
          </label>

          <label className="image-studio-field">
            <span>{t('imageStudio.composer.negativePrompt')}</span>
            <textarea
              rows={2}
              data-image-studio-template-negative-input="true"
              value={form.negativePrompt ?? ''}
              placeholder={t('imageStudio.composer.negativePlaceholder')}
              onChange={(e) => setForm({ ...form, negativePrompt: e.target.value })}
            />
          </label>

          <div className="image-studio-row">
            <label className="image-studio-field">
              <span>{t('imageStudio.composer.quality')}</span>
              <select
                data-image-studio-template-quality-select="true"
                value={form.quality ?? ''}
                onChange={(e) =>
                  setForm({
                    ...form,
                    quality: e.target.value as ImageStudioQuality | '',
                  })
                }
              >
                <option value="">{t('imageStudio.templates.keepCurrent')}</option>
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
                data-image-studio-template-style-select="true"
                value={form.style ?? ''}
                onChange={(e) => setForm({ ...form, style: e.target.value })}
              >
                <option value="">{t('imageStudio.templates.keepCurrent')}</option>
                <option value="vivid">{t('imageStudio.composer.styleVivid')}</option>
                <option value="natural">{t('imageStudio.composer.styleNatural')}</option>
              </select>
            </label>
          </div>

          <div className="image-studio-template-ratio-box">
            <label className="image-studio-template-check">
              <input
                type="checkbox"
                data-image-studio-template-include-ratio="true"
                checked={Boolean(form.includeAspectRatio)}
                onChange={(e) => {
                  const checked = e.target.checked;
                  setForm((prev) => ({
                    ...prev,
                    includeAspectRatio: checked,
                    aspectRatio: checked ? prev.aspectRatio?.trim() || '1:1' : prev.aspectRatio,
                    size: checked ? prev.size?.trim() || '1024x1024' : prev.size,
                  }));
                }}
              />
              <span>{t('imageStudio.templates.includeAspectRatio')}</span>
            </label>
            <span className="image-studio-field-hint">
              {t('imageStudio.templates.includeAspectRatioHint')}
            </span>

            {form.includeAspectRatio ? (
              <div className="image-studio-row">
                <label className="image-studio-field">
                  <span>{t('imageStudio.composer.aspectRatio')}</span>
                  <select
                    data-image-studio-template-aspect-select="true"
                    value={effectiveAspectRatio}
                    onChange={(e) => setForm({ ...form, aspectRatio: e.target.value })}
                  >
                    {aspectRatioOptions.map((ratio) => (
                      <option key={ratio} value={ratio}>
                        {ratio}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="image-studio-field">
                  <span>{t('imageStudio.composer.size')}</span>
                  <select
                    data-image-studio-template-size-select="true"
                    value={effectiveSize}
                    onChange={(e) => setForm({ ...form, size: e.target.value })}
                  >
                    {sizeOptions.map((preset) => (
                      <option key={preset} value={preset}>
                        {preset}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            ) : null}
          </div>

          {error ? (
            <div className="image-studio-error" role="alert">
              {error}
            </div>
          ) : null}

          <div className="image-studio-drawer-actions">
            <button
              type="button"
              className="button button--ghost button--small"
              onClick={onClose}
            >
              {t('imageStudio.templates.cancel')}
            </button>
            <button
              type="submit"
              className="button button--accent button--small"
              data-image-studio-template-save="true"
            >
              {mode === 'edit'
                ? t('imageStudio.templates.saveChanges')
                : t('imageStudio.templates.saveNew')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
