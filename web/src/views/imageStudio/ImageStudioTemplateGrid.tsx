import * as React from 'react';
import { useT, type Translator } from '../../i18n/store';
import { Images, Sparkles } from 'lucide-react';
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

export interface ImageStudioTemplatesProps {
  categories: readonly ImageStudioCategorySummary[];
  items: readonly ImageStudioItemPublic[];
  searchTotal: number;
  activeCategory: string;
  selectedTemplateId: string | null;
  onSelectTemplate: (template: ImageStudioTemplate) => void;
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
  onSelectTemplate,
  onCategoryChange,
}: ImageStudioTemplatesProps) {
  const { t } = useT();
  const categoryNames = new Map<string, string>();
  for (const template of IMAGE_STUDIO_TEMPLATES) {
    categoryNames.set(template.category, t(template.titleKey));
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
                <span className="image-studio-template-tag">
                  {t('imageStudio.templates.builtIn')}
                </span>
              </span>
              <span className="image-studio-template-name">{t(template.titleKey)}</span>
              <span className="image-studio-template-description">
                {t(template.descriptionKey)}
              </span>
              <span className="image-studio-template-meta">
                <span>
                  {count > 0
                    ? t('imageStudio.templates.resultCount', { count: String(count) })
                    : t('imageStudio.templates.noResults')}
                </span>
                {resolution ? <span>{resolution}</span> : null}
              </span>
            </button>
          );
        })}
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
            <span>{searchTotal}</span>
          </button>
          {Array.from(categoryNames).map(([category, label]) => (
            <button
              key={category}
              type="button"
              className="image-studio-chip"
              aria-pressed={activeCategory === category}
              data-image-studio-category={category}
              onClick={() => onCategoryChange(category)}
            >
              {label}
              <span>{countFor(categories, category)}</span>
            </button>
          ))}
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
