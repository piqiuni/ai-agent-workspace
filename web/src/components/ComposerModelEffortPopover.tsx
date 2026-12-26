import * as React from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronUp, RotateCcw, Search, SlidersHorizontal } from 'lucide-react';
import type { ModelInfo, ProviderId } from '../lib/api';
import { useT } from '../i18n/store';

export const DEFAULT_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

export function filterComposerModels(
  models: readonly ModelInfo[],
  query: string,
): ModelInfo[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...models];
  return models.filter((entry) => {
    const haystack = `${entry.displayName} ${entry.id} ${entry.description ?? ''}`.toLowerCase();
    return haystack.includes(needle);
  });
}

export function resolveEffortSliderLevels(
  effortOptions: readonly string[],
  currentEffort?: string | null,
): string[] {
  const base =
    effortOptions.length > 0 ? [...effortOptions] : [...DEFAULT_EFFORT_LEVELS];
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const level of base) {
    if (!level || seen.has(level)) continue;
    seen.add(level);
    unique.push(level);
  }
  if (currentEffort && !seen.has(currentEffort)) {
    unique.unshift(currentEffort);
  }
  return unique.length > 0 ? unique : [...DEFAULT_EFFORT_LEVELS];
}

export function resolveEffortSliderIndex(
  levels: readonly string[],
  currentEffort?: string | null,
): number {
  if (levels.length === 0) return 0;
  if (currentEffort) {
    const hit = levels.indexOf(currentEffort);
    if (hit >= 0) return hit;
  }
  const medium = levels.indexOf('medium');
  if (medium >= 0) return medium;
  return Math.floor((levels.length - 1) / 2);
}

export interface ComposerModelEffortTriggerProps {
  displayModel: string;
  displayEffort: string;
  open: boolean;
  disabled: boolean;
  onToggle: () => void;
}

/**
 * Codex-style compact single capsule combining Model and Reasoning Effort
 * (e.g. `[gemini-4-neon-high · high ▾]`).
 */
export function ComposerModelEffortTrigger({
  displayModel,
  displayEffort,
  open,
  disabled,
  onToggle,
}: ComposerModelEffortTriggerProps) {
  const { t } = useT();
  const effortLabel = displayEffort || '';
  const ariaEffort = effortLabel || t('composer.display.effortDefault');

  return (
    <button
      type="button"
      className={`composer-chip composer-chip--model composer-chip--model-effort${
        open ? ' is-active' : ''
      }`}
      title={t('composer.modelEffort.ariaLabel', { model: displayModel, effort: ariaEffort })}
      aria-label={t('composer.modelEffort.ariaLabel', {
        model: displayModel,
        effort: ariaEffort,
      })}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-controls="composer-menu-model-effort"
      data-testid="composer-model-effort-trigger"
      disabled={disabled}
      onClick={onToggle}
    >
      <span className="composer-chip-label">{displayModel}</span>
      {effortLabel ? (
        <>
          <span className="composer-model-effort__sep" aria-hidden="true">·</span>
          <span className="composer-chip-effort composer-chip--effort">{effortLabel}</span>
        </>
      ) : null}
      {open ? (
        <ChevronUp size={12} aria-hidden="true" />
      ) : (
        <ChevronDown size={12} aria-hidden="true" />
      )}
    </button>
  );
}

export interface ComposerModelEffortPopoverProps {
  open: boolean;
  models: readonly ModelInfo[];
  providerGroups?: readonly ComposerModelProviderGroup[];
  activeProvider?: ProviderId;
  modelOverride: string;
  effortOverride: string;
  effortOptions: readonly string[];
  sessionModel?: string | null;
  sessionEffort?: string | null;
  onSelectModel: (entry: ModelInfo) => void;
  onSelectProviderModel?: (provider: ProviderId, entry: ModelInfo) => void;
  onResetModel: () => void;
  onChangeEffort: (value: string) => void;
  onResetEffort: () => void;
  onClose: () => void;
}

export interface ComposerModelProviderGroup {
  provider: ProviderId;
  label: string;
  enabled: boolean;
  reason?: string | null;
  models: readonly ModelInfo[];
}

/**
 * Unified Codex-style popover: top searchable model picker + bottom interactive
 * reasoning effort slider (`low` — `medium` — `high` — `xhigh` — `max`).
 */
export function ComposerModelEffortPopover({
  open,
  models,
  providerGroups,
  activeProvider,
  modelOverride,
  effortOverride,
  effortOptions,
  sessionModel,
  sessionEffort,
  onSelectModel,
  onSelectProviderModel,
  onResetModel,
  onChangeEffort,
  onResetEffort,
  onClose,
}: ComposerModelEffortPopoverProps) {
  const { t } = useT();
  const [query, setQuery] = useState('');
  const popoverRef = useRef<HTMLDivElement | null>(null);

  React.useLayoutEffect(() => {
    const menu = popoverRef.current;
    const anchor = menu?.offsetParent;
    if (!open || !menu || !anchor) return;
    const position = () => {
      const bounds = anchor.getBoundingClientRect();
      const above = bounds.top - 14;
      const below = window.innerHeight - bounds.bottom - 14;
      const flip = above < 240 && below > above;
      menu.style.maxHeight = `${Math.min(420, Math.max(0, flip ? below : above))}px`;
      menu.toggleAttribute('data-below', flip);
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(anchor);
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) {
      setQuery('');
      return;
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target && popoverRef.current?.contains(target)) return;
      if (target?.closest('[data-testid="composer-model-effort-trigger"]')) return;
      onClose();
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [open, onClose]);

  const filteredModels = useMemo(
    () => filterComposerModels(models, query),
    [models, query],
  );
  const filteredGroups = useMemo(() => {
    if (!providerGroups) return [];
    const needle = query.trim().toLowerCase();
    return providerGroups.map((group) => ({
      ...group,
      models: filterComposerModels(
        group.models,
        needle &&
          `${group.label} ${group.provider}`.toLowerCase().includes(needle)
          ? ''
          : query,
      ),
    })).filter((group) => !needle || group.models.length ||
      `${group.label} ${group.provider}`.toLowerCase().includes(needle));
  }, [providerGroups, query]);

  const currentEffort = effortOverride || sessionEffort || '';
  const levels = useMemo(
    () => resolveEffortSliderLevels(effortOptions, currentEffort),
    [effortOptions, currentEffort],
  );
  const sliderIndex = resolveEffortSliderIndex(levels, currentEffort);
  const activeEffortLabel = currentEffort || levels[sliderIndex] || t('composer.display.effortDefault');
  const activeModelId = modelOverride || sessionModel || '';

  if (!open) return null;

  return (
    <div
      ref={popoverRef}
      id="composer-menu-model-effort"
      className="composer-menu composer-model-effort-popover"
      role="dialog"
      aria-label={t('composer.modelEffort.triggerTitle')}
      data-testid="composer-model-effort-popover"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.closest('.composer')?.querySelector<HTMLButtonElement>('.composer-chip--model-effort')?.focus();
          onClose();
        } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          const target = event.target as HTMLElement;
          if (!target.matches('[role="option"], input[type="search"]')) return;
          const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]'));
          if (!rows.length) return;
          event.preventDefault();
          const index = rows.findIndex((row) => row === target);
          const next = event.key === 'ArrowDown' ? (index + 1) % rows.length :
            index <= 0 ? rows.length - 1 : index - 1;
          rows[next]?.focus();
        }
      }}
    >
      <div className="composer-model-effort__section composer-model-effort__section--models">
        <div className="composer-model-effort__head">
          <span className="composer-model-effort__title">
            {t('composer.modelEffort.modelsTitle')}
          </span>
          {modelOverride ? (
            <button
              type="button"
              className="composer-model-effort__reset"
              title={t('composer.menu.backToModel', {
                name: sessionModel ?? t('composer.menu.appModel'),
              })}
              onClick={onResetModel}
            >
              <RotateCcw size={11} aria-hidden="true" />
              <span>{t('composer.menu.useSessionModel')}</span>
            </button>
          ) : null}
        </div>

        {(providerGroups ? providerGroups.length > 0 : models.length > 0) ? (
          <div className="composer-model-effort__search">
            <Search size={12} aria-hidden="true" />
            <input
              type="search"
              className="composer-model-effort__search-input"
              data-testid="composer-model-filter"
              value={query}
              placeholder={t('composer.modelEffort.searchPlaceholder')}
              aria-label={t('composer.modelEffort.searchAria')}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
        ) : null}

        <div className="composer-model-effort__list" data-testid="composer-model-list" role="listbox">
          {providerGroups && !filteredGroups.length ? (
            <div className="composer-menu-empty">{t('composer.modelEffort.noMatch')}</div>
          ) : providerGroups ? (
            filteredGroups.map((group) => (
              <div
                key={group.provider}
                className="composer-model-effort__group"
                data-model-provider-group={group.provider}
              >
                <div className="composer-model-effort__group-head">
                  <span>{group.label}</span>
                  {!group.enabled && group.reason ? (
                    <span className="composer-model-effort__group-reason">{group.reason}</span>
                  ) : null}
                </div>
                {group.enabled && !group.models.length ? (
                  <div className="composer-menu-empty">{t('composer.menu.noModels')}</div>
                ) : group.enabled
                  ? group.models.map((entry) => {
                      const isSelected =
                        (!activeProvider || activeProvider === group.provider) &&
                        (activeModelId === entry.id || activeModelId === entry.displayName);
                      return (
                        <button
                          key={`${group.provider}:${entry.id}`}
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          data-model-option={entry.id}
                          data-model-provider={group.provider}
                          title={entry.displayName}
                          className={`composer-model-effort__item${isSelected ? ' is-active' : ''}`}
                          onClick={() =>
                            onSelectProviderModel
                              ? onSelectProviderModel(group.provider, entry)
                              : onSelectModel(entry)
                          }
                        >
                          <span className="composer-model-effort__item-main">
                            <span className="composer-model-effort__item-name">
                              {entry.displayName}
                            </span>
                            {entry.id !== entry.displayName || entry.description ? (
                              <span className="composer-model-effort__item-desc">
                                {entry.id !== entry.displayName ? entry.id : entry.description}
                              </span>
                            ) : null}
                          </span>
                          {isSelected ? (
                            <Check
                              size={13}
                              className="composer-model-effort__check"
                              aria-hidden="true"
                            />
                          ) : null}
                        </button>
                      );
                    })
                  : null}
              </div>
            ))
          ) : models.length === 0 ? (
            <div className="composer-menu-empty">{t('composer.menu.noModels')}</div>
          ) : filteredModels.length === 0 ? (
            <div className="composer-menu-empty">{t('composer.modelEffort.noMatch')}</div>
          ) : (
            filteredModels.map((entry) => {
              const isSelected =
                activeModelId === entry.id || activeModelId === entry.displayName;
              return (
                <button
                  key={entry.id}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  data-model-option={entry.id}
                  title={entry.displayName}
                  className={`composer-model-effort__item${isSelected ? ' is-active' : ''}`}
                  onClick={() => onSelectModel(entry)}
                >
                  <span className="composer-model-effort__item-main">
                    <span className="composer-model-effort__item-name">
                      {entry.displayName}
                    </span>
                    {entry.description ? (
                      <span className="composer-model-effort__item-desc">
                        {entry.description.slice(0, 84)}
                      </span>
                    ) : null}
                  </span>
                  {isSelected ? (
                    <Check
                      size={13}
                      className="composer-model-effort__check"
                      aria-hidden="true"
                    />
                  ) : null}
                </button>
              );
            })
          )}
        </div>
      </div>

      <div
        className="composer-model-effort__section composer-model-effort__section--effort"
        data-testid="composer-effort-section"
      >
        <div className="composer-model-effort__head">
          <span className="composer-model-effort__title">
            <SlidersHorizontal size={12} aria-hidden="true" />
            <span>{t('composer.menu.effortTitle')}</span>
          </span>
          <span className="composer-model-effort__head-right">
            <span
              className="composer-model-effort__effort-pill"
              data-testid="composer-effort-value"
            >
              {activeEffortLabel}
            </span>
            {effortOverride ? (
              <button
                type="button"
                className="composer-model-effort__reset"
                title={t('composer.menu.useEffort', {
                  value: sessionEffort ?? t('composer.menu.appEffort'),
                })}
                onClick={onResetEffort}
              >
                <RotateCcw size={11} aria-hidden="true" />
                <span>{t('composer.menu.followSession')}</span>
              </button>
            ) : null}
          </span>
        </div>

        <div className="composer-effort-slider-wrap">
          <input
            type="range"
            className="composer-effort-slider"
            data-testid="composer-effort-slider"
            min={0}
            max={Math.max(0, levels.length - 1)}
            step={1}
            value={sliderIndex}
            aria-label={t('composer.modelEffort.effortSliderAria')}
            aria-valuetext={levels[sliderIndex] ?? activeEffortLabel}
            onChange={(event) => {
              const nextIndex = Number(event.target.value);
              const nextLevel = levels[nextIndex];
              if (nextLevel) onChangeEffort(nextLevel);
            }}
          />
          <div className="composer-effort-ticks" data-testid="composer-effort-ticks">
            {levels.map((level, index) => {
              const active = index === sliderIndex && Boolean(currentEffort || index === sliderIndex);
              const isSelected = (effortOverride || sessionEffort) === level;
              return (
                <button
                  key={level}
                  type="button"
                  className={`composer-effort-tick${isSelected ? ' is-selected' : active ? ' is-active' : ''}`}
                  data-effort-level={level}
                  aria-pressed={isSelected}
                  onClick={() => onChangeEffort(level)}
                >
                  {level}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
