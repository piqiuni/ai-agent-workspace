import * as React from 'react';
import { useMemo, useState } from 'react';
import { BookText, Search, X } from 'lucide-react';
import {
  filterPromptTemplates,
  promptTemplateCategories,
  type ContributedPromptTemplate,
} from '../../lib/pluginContributions';
import { useT } from '../../i18n/store';
import { IconButton } from '../ui';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../../styles/components/35-plugins-collab.css');
}

export interface PromptTemplatesTriggerProps {
  templates: readonly ContributedPromptTemplate[];
  provider?: 'codex' | 'agy' | 'claude-code' | null;
  disabled?: boolean;
  open: boolean;
  onToggle: () => void;
}

export function PromptTemplatesTrigger({
  templates,
  provider,
  disabled = false,
  open,
  onToggle,
}: PromptTemplatesTriggerProps) {
  const { t } = useT();
  const matching = useMemo(
    () => filterPromptTemplates(templates, { provider }),
    [provider, templates],
  );
  if (matching.length === 0) return null;

  return (
    <button
      type="button"
      className={`composer-chip composer-chip--templates${open ? ' is-active' : ''}`}
      aria-label={t('composer.templates.ariaOpen')}
      title={t('composer.templates.ariaOpen')}
      aria-expanded={open}
      aria-controls="composer-templates-popover"
      disabled={disabled}
      data-testid="composer-templates-trigger"
      onClick={onToggle}
    >
      <BookText size={12} aria-hidden="true" />
      <span className="composer-chip-label">
        {t('composer.templates.button')}
      </span>
    </button>
  );
}

export interface PromptTemplatesPopoverProps {
  templates: readonly ContributedPromptTemplate[];
  provider?: 'codex' | 'agy' | 'claude-code' | null;
  open: boolean;
  onClose: () => void;
  /** Inserts the template text into the composer draft. Must never auto-send. */
  onInsertDraft: (prompt: string) => void;
}

/**
 * ADR 0027 §2.1: Declarative prompt template picker for Composer and Quick
 * Compose. Selecting a template strictly fills/appends the local draft and
 * never invokes any send endpoint.
 */
export function PromptTemplatesPopover({
  templates,
  provider,
  open,
  onClose,
  onInsertDraft,
}: PromptTemplatesPopoverProps) {
  const { t } = useT();
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('all');

  const providerMatches = useMemo(
    () => filterPromptTemplates(templates, { provider }),
    [provider, templates],
  );
  const categories = useMemo(
    () => promptTemplateCategories(providerMatches),
    [providerMatches],
  );
  const visible = useMemo(
    () => filterPromptTemplates(providerMatches, { category, query }),
    [category, providerMatches, query],
  );

  if (!open || providerMatches.length === 0) return null;

  return (
    <div
      className="composer-picker plugin-templates-popover"
      id="composer-templates-popover"
      role="dialog"
      aria-label={t('composer.templates.title')}
      data-testid="composer-templates-popover"
    >
      <div className="composer-picker-head">
        <BookText size={12} aria-hidden="true" />
        <span>{t('composer.templates.title')}</span>
        <span className="composer-picker-head-actions">
          <IconButton
            icon={X}
            label={t('composer.templates.close')}
            onClick={onClose}
          />
        </span>
      </div>

      <label className="composer-picker-search">
        <Search size={12} aria-hidden="true" />
        <input
          type="search"
          value={query}
          aria-label={t('composer.templates.searchLabel')}
          placeholder={t('composer.templates.searchPlaceholder')}
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>

      {categories.length > 0 ? (
        <div className="plugin-templates-categories" role="group">
          <button
            type="button"
            className={`collab-filter-pill${category === 'all' ? ' is-active' : ''}`}
            aria-pressed={category === 'all'}
            onClick={() => setCategory('all')}
          >
            {t('composer.templates.allCategories')}
          </button>
          {categories.map((cat) => (
            <button
              type="button"
              key={cat}
              className={`collab-filter-pill${category === cat ? ' is-active' : ''}`}
              aria-pressed={category === cat}
              onClick={() => setCategory(cat)}
            >
              {cat}
            </button>
          ))}
        </div>
      ) : null}

      <div className="plugin-templates-list">
        {visible.length === 0 ? (
          <div className="composer-picker-empty">
            {t('composer.templates.empty')}
          </div>
        ) : (
          visible.map((tpl) => (
            <button
              type="button"
              key={`${tpl.pluginId}:${tpl.id}`}
              className="composer-picker-item plugin-templates-item"
              data-template-id={tpl.id}
              onClick={() => {
                onInsertDraft(tpl.prompt);
                onClose();
              }}
            >
              <span className="plugin-templates-item__head">
                <strong>{tpl.title}</strong>
                {tpl.category ? (
                  <span className="canvas-chip">{tpl.category}</span>
                ) : null}
                <span className="plugin-templates-item__source">
                  {tpl.pluginName}
                </span>
              </span>
              <span className="plugin-templates-item__preview">
                {tpl.description || tpl.prompt.slice(0, 140)}
              </span>
            </button>
          ))
        )}
      </div>

      <div className="plugin-templates-foot">
        {t('composer.templates.draftOnlyHint')}
      </div>
    </div>
  );
}
