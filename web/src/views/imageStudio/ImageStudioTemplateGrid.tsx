import * as React from 'react';
import { useT, type Translator } from '../../i18n/store';
import { Bookmark, Images, Pencil, Plus, Sparkles, Trash2 } from 'lucide-react';
import type {
  ImageStudioCategorySummary,
  ImageStudioItemPublic,
} from '../../lib/api';
import {
  IMAGE_STUDIO_TEMPLATES,
  imageResolutionLabel,
  templateForCategory,
  type ImageStudioTemplate,
} from './imageStudioTemplates';
import {
  isValidTemplateThumbnailDataUrl,
  type CustomImageStudioTemplate,
} from './imageStudioCustomTemplates';

export interface ImageStudioTemplatesProps {
  categories: readonly ImageStudioCategorySummary[];
  items: readonly ImageStudioItemPublic[];
  searchTotal: number;
  activeCategory: string;
  selectedTemplateId: string | null;
  customTemplates?: readonly CustomImageStudioTemplate[];
  onSelectTemplate: (template: ImageStudioTemplate) => void;
  onSelectCustomTemplate?: (template: CustomImageStudioTemplate) => void;
  onCreateTemplate?: () => void;
  onEditCustomTemplate?: (template: CustomImageStudioTemplate) => void;
  onDeleteCustomTemplate?: (template: CustomImageStudioTemplate) => void;
  onCategoryChange: (category: string) => void;
}

function countFor(categories: readonly ImageStudioCategorySummary[], category: string): number {
  return categories.find((entry) => entry.category === category)?.count ?? 0;
}

export function ImageStudioTemplates({
  categories,
  items,
  searchTotal,
  activeCategory,
  selectedTemplateId,
  customTemplates = [],
  onSelectTemplate,
  onSelectCustomTemplate,
  onCreateTemplate,
  onEditCustomTemplate,
  onDeleteCustomTemplate,
  onCategoryChange,
}: ImageStudioTemplatesProps) {
  const { t } = useT();
  const categoryNames = new Map<string, string>();
  for (const template of IMAGE_STUDIO_TEMPLATES) {
    categoryNames.set(template.category, t(template.titleKey));
  }
  for (const custom of customTemplates) {
    if (custom.category && !categoryNames.has(custom.category)) {
      categoryNames.set(custom.category, custom.category);
    }
  }
  for (const entry of categories) {
    if (!categoryNames.has(entry.category)) {
      categoryNames.set(entry.category, entry.category);
    }
  }
  if (activeCategory && !categoryNames.has(activeCategory)) {
    categoryNames.set(activeCategory, activeCategory);
  }

  return (
    <section className="image-studio-templates" aria-labelledby="image-studio-templates-heading">
      <div
        className="image-studio-template-group"
        data-image-studio-custom-templates="true"
      >
        <div className="image-studio-section-head">
          <div>
            <h4>
              {t('imageStudio.templates.myHeading')}
              <span className="image-studio-template-group-count">
                {customTemplates.length}
              </span>
            </h4>
            <p>{t('imageStudio.templates.myHint')}</p>
          </div>
          {onCreateTemplate ? (
            <button
              type="button"
              className="button button--ghost button--small"
              data-image-studio-new-template="true"
              onClick={onCreateTemplate}
            >
              <Plus size={13} aria-hidden="true" />
              <span>{t('imageStudio.templates.newTemplate')}</span>
            </button>
          ) : null}
        </div>

        {customTemplates.length === 0 ? (
          <p className="image-studio-custom-empty" data-image-studio-custom-empty="true">
            {t('imageStudio.templates.myEmptyHint')}
          </p>
        ) : (
          <div className="image-studio-template-grid">
            {customTemplates.map((template) => {
              const selected = selectedTemplateId === template.id;
              const ratioLabel = template.aspectRatio
                ? template.size
                  ? `${template.aspectRatio} · ${template.size}`
                  : template.aspectRatio
                : template.size ?? '';
              const isPureStyle =
                Boolean(template.stylePrompt?.trim()) && !template.prompt.trim();
              const safeThumb = isValidTemplateThumbnailDataUrl(template.thumbnailDataUrl)
                ? template.thumbnailDataUrl
                : undefined;
              return (
                <div
                  key={template.id}
                  className="image-studio-template-card-wrap"
                  data-image-studio-custom-card={template.id}
                >
                  <button
                    type="button"
                    className="image-studio-template-card image-studio-template-card--custom"
                    data-image-studio-custom-template={template.id}
                    aria-pressed={selected}
                    onClick={() => onSelectCustomTemplate?.(template)}
                  >
                    {safeThumb ? (
                      <span
                        className="image-studio-template-thumb"
                        data-image-studio-template-thumb={template.id}
                      >
                        <img src={safeThumb} alt="" />
                      </span>
                    ) : null}
                    <span className="image-studio-template-card-top">
                      <span
                        className="image-studio-template-icon image-studio-template-icon--custom"
                        aria-hidden="true"
                      >
                        <Bookmark size={14} />
                      </span>
                      <span className="image-studio-template-tag image-studio-template-tag--custom">
                        {isPureStyle
                          ? t('imageStudio.templates.styleTag')
                          : t('imageStudio.templates.customTag')}
                      </span>
                    </span>
                    <span className="image-studio-template-name">{template.name}</span>
                    <span className="image-studio-template-description">
                      {template.description || template.prompt || template.stylePrompt || ''}
                    </span>
                    <span className="image-studio-template-meta">
                      <span>
                        {template.category || t('imageStudio.templates.uncategorized')}
                      </span>
                      {ratioLabel ? <span>{ratioLabel}</span> : null}
                    </span>
                  </button>
                  {onEditCustomTemplate || onDeleteCustomTemplate ? (
                    <div className="image-studio-template-card-actions">
                      {onEditCustomTemplate ? (
                        <button
                          type="button"
                          className="icon-button"
                          data-image-studio-edit-template={template.id}
                          aria-label={t('imageStudio.templates.editAria', { title: template.name })}
                          title={t('imageStudio.templates.edit')}
                          onClick={() => onEditCustomTemplate(template)}
                        >
                          <Pencil size={12} aria-hidden="true" />
                        </button>
                      ) : null}
                      {onDeleteCustomTemplate ? (
                        <button
                          type="button"
                          className="icon-button image-studio-delete-btn"
                          data-image-studio-delete-template={template.id}
                          aria-label={t('imageStudio.templates.deleteAria', { title: template.name })}
                          title={t('imageStudio.templates.delete')}
                          onClick={() => onDeleteCustomTemplate(template)}
                        >
                          <Trash2 size={12} aria-hidden="true" />
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div
        className="image-studio-template-group"
        data-image-studio-builtin-templates="true"
      >
        <div className="image-studio-section-head">
          <div>
            <h4 id="image-studio-templates-heading">{t('imageStudio.templates.heading')}</h4>
            <p>{t('imageStudio.templates.hint')}</p>
          </div>
        </div>

        <div className="image-studio-template-grid">
          {IMAGE_STUDIO_TEMPLATES.map((template) => {
            const count = countFor(categories, template.category);
            const latest = items.find((item) => item.params.category === template.category);
            const resolution = latest ? imageResolutionLabel(latest) : '';
            const selected = selectedTemplateId === template.id;
            return (
              <button
                key={template.id}
                type="button"
                className="image-studio-template-card"
                data-image-studio-template={template.id}
                aria-pressed={selected}
                onClick={() => onSelectTemplate(template)}
              >
                <span className="image-studio-template-card-top">
                  <span className="image-studio-template-icon" aria-hidden="true">
                    <Sparkles size={14} />
                  </span>
                </span>
                <span className="image-studio-template-name">{t(template.titleKey)}</span>
                <span className="image-studio-template-description">
                  {t(template.descriptionKey)}
                </span>
                {count > 0 || resolution ? (
                  <span className="image-studio-template-meta">
                    {count > 0 ? (
                      <span>
                        {t('imageStudio.templates.resultCount', { count: String(count) })}
                      </span>
                    ) : null}
                    {resolution ? <span>{resolution}</span> : null}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      </div>

      <div className="image-studio-category-row" aria-label={t('imageStudio.templates.categories')}>
        <span className="image-studio-category-label">
          <Images size={13} aria-hidden="true" />
          <span>{t('imageStudio.templates.categories')}</span>
        </span>
        <div className="image-studio-category-chips">
          <button
            type="button"
            className="image-studio-chip"
            aria-pressed={activeCategory === ''}
            data-image-studio-category=""
            onClick={() => onCategoryChange('')}
          >
            {t('imageStudio.templates.allCategories')}
            {searchTotal > 0 ? <span>{searchTotal}</span> : null}
          </button>
          {Array.from(categoryNames).map(([category, label]) => {
            const catCount = countFor(categories, category);
            return (
              <button
                key={category}
                type="button"
                className="image-studio-chip"
                aria-pressed={activeCategory === category}
                data-image-studio-category={category}
                onClick={() => onCategoryChange(category)}
              >
                {label}
                {catCount > 0 ? <span>{catCount}</span> : null}
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
}

export function categoryDisplayName(
  category: string,
  translate: Translator['t'],
): string {
  if (!category) return translate('imageStudio.templates.uncategorized');
  const template = templateForCategory(category);
  return template ? translate(template.titleKey) : category;
}
