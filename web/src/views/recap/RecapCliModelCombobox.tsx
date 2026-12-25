import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ChevronDown, X } from 'lucide-react';
import { useT } from '../../i18n/store';
import '../../i18n/recapCatalogs';
import type { HostProviderCapability, ModelInfo } from '../../lib/api/types';
import type { RecapCliProvider } from '../../lib/api/recap';
import {
  filterCliModelOptions,
  resolveCliModelCatalog,
  type CliModelOption,
} from './recapCliModels';

export interface RecapCliModelComboboxProps {
  provider: RecapCliProvider;
  hostId?: string | null;
  value: string | null;
  onChange: (next: string | null) => void;
  providerCapabilities?: readonly HostProviderCapability[];
  hostModels?: readonly ModelInfo[];
  defaultOpen?: boolean;
}

export interface CliModelMenuEntry {
  kind: 'default' | 'option' | 'custom';
  value: string | null;
  option?: CliModelOption;
}

export function buildCliModelMenuEntries(
  filteredOptions: readonly CliModelOption[],
  trimmedValue: string,
  hasExactMatch: boolean,
): CliModelMenuEntry[] {
  const entries: CliModelMenuEntry[] = [];
  if (!trimmedValue) {
    entries.push({ kind: 'default', value: null });
    for (const option of filteredOptions) {
      entries.push({ kind: 'option', value: option.id, option });
    }
    return entries;
  }

  if (!hasExactMatch) {
    entries.push({ kind: 'custom', value: trimmedValue });
    for (const option of filteredOptions) {
      entries.push({ kind: 'option', value: option.id, option });
    }
    entries.push({ kind: 'default', value: null });
    return entries;
  }

  for (const option of filteredOptions) {
    entries.push({ kind: 'option', value: option.id, option });
  }
  entries.push({ kind: 'default', value: null });
  return entries;
}

export function defaultCliModelActiveIndex(
  entries: readonly CliModelMenuEntry[],
  trimmedValue: string,
): number {
  if (!trimmedValue) return 0;
  const exactIdx = entries.findIndex(
    (entry) => entry.kind === 'option' && entry.value === trimmedValue,
  );
  if (exactIdx >= 0) return exactIdx;
  const customIdx = entries.findIndex((entry) => entry.kind === 'custom');
  if (customIdx >= 0) return customIdx;
  return 0;
}

export function RecapCliModelCombobox({
  provider,
  hostId = null,
  value,
  onChange,
  providerCapabilities = [],
  hostModels = [],
  defaultOpen = false,
}: RecapCliModelComboboxProps) {
  const { t } = useT();
  const listboxId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(defaultOpen);
  const [showAllOptions, setShowAllOptions] = useState(defaultOpen);
  const [activeIndex, setActiveIndex] = useState(0);

  const catalog = useMemo(
    () =>
      resolveCliModelCatalog(provider, {
        hostId,
        providerCapabilities,
        hostModels,
      }),
    [provider, hostId, providerCapabilities, hostModels],
  );

  const rawValue = value ?? '';
  const trimmedValue = rawValue.trim();

  const filteredOptions = useMemo(
    () => (showAllOptions ? [...catalog.options] : filterCliModelOptions(catalog.options, rawValue)),
    [catalog.options, rawValue, showAllOptions],
  );

  const hasExactMatch = useMemo(
    () => catalog.options.some((item) => item.id === trimmedValue),
    [catalog.options, trimmedValue],
  );

  const menuEntries = useMemo<CliModelMenuEntry[]>(
    () => buildCliModelMenuEntries(filteredOptions, trimmedValue, hasExactMatch),
    [filteredOptions, hasExactMatch, trimmedValue],
  );

  const clampedActiveIndex =
    menuEntries.length > 0 ? Math.min(Math.max(0, activeIndex), menuEntries.length - 1) : 0;
  const activeOptionId =
    open && menuEntries[clampedActiveIndex]
      ? `${listboxId}-option-${clampedActiveIndex}`
      : undefined;

  useEffect(() => {
    setActiveIndex(0);
    setShowAllOptions(false);
  }, [provider]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: Event) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) {
        setOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  const selectValue = (next: string | null) => {
    const normalized = next?.trim() ? next.trim() : null;
    onChange(normalized);
    setOpen(false);
    setShowAllOptions(false);
  };

  const placeholder = catalog.defaultModelHint
    ? t('recap.settings.modelPlaceholderDefault', {
        provider: catalog.providerLabel,
        model: catalog.defaultModelHint,
      })
    : t('recap.settings.modelPlaceholder');

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!open) {
        const allEntries = buildCliModelMenuEntries(catalog.options, trimmedValue, hasExactMatch);
        setOpen(true);
        setShowAllOptions(true);
        setActiveIndex(defaultCliModelActiveIndex(allEntries, trimmedValue));
        return;
      }
      setActiveIndex((clampedActiveIndex + 1) % Math.max(1, menuEntries.length));
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) {
        const allEntries = buildCliModelMenuEntries(catalog.options, trimmedValue, hasExactMatch);
        setOpen(true);
        setShowAllOptions(true);
        setActiveIndex(Math.max(0, allEntries.length - 1));
        return;
      }
      setActiveIndex(
        (clampedActiveIndex - 1 + Math.max(1, menuEntries.length)) %
          Math.max(1, menuEntries.length),
      );
      return;
    }
    if (event.key === 'Enter' && open) {
      event.preventDefault();
      const target = menuEntries[clampedActiveIndex];
      if (target) selectValue(target.value);
      else setOpen(false);
      return;
    }
    if (event.key === 'Escape' && open) {
      event.preventDefault();
      setOpen(false);
    }
  };

  return (
    <div
      className="recap-scope-field recap-combobox"
      ref={rootRef}
      data-recap-cli-model-combobox="true"
      data-recap-cli-provider={provider}
    >
      <div className="recap-combobox-label-row">
        <span className="recap-scope-label">{t('recap.settings.modelLabel')}</span>
        {catalog.providerAvailability === 'available' ? (
          <span
            className="recap-scope-badge recap-scope-badge--collected"
            data-recap-cli-provider-status="available"
          >
            {catalog.providerVersion
              ? `${catalog.providerLabel} ${catalog.providerVersion}`
              : t('recap.settings.modelProviderDetected', { provider: catalog.providerLabel })}
          </span>
        ) : catalog.providerAvailability === 'unavailable' ? (
          <span
            className="recap-scope-badge recap-scope-badge--offline"
            data-recap-cli-provider-status="unavailable"
          >
            {t('recap.settings.modelProviderUnavailable', { provider: catalog.providerLabel })}
          </span>
        ) : null}
      </div>

      <div className="recap-combobox-control">
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={listboxId}
          aria-activedescendant={activeOptionId}
          aria-label={t('recap.settings.modelLabel')}
          className="recap-scope-input recap-combobox-input"
          data-recap-cli-model-input="true"
          placeholder={placeholder}
          value={rawValue}
          onFocus={() => {
            const allEntries = buildCliModelMenuEntries(catalog.options, trimmedValue, hasExactMatch);
            setOpen(true);
            setShowAllOptions(true);
            setActiveIndex(defaultCliModelActiveIndex(allEntries, trimmedValue));
          }}
          onChange={(event) => {
            const nextVal = event.target.value;
            const nextTrimmed = nextVal.trim();
            const nextExact = catalog.options.some((item) => item.id === nextTrimmed);
            const nextFiltered = filterCliModelOptions(catalog.options, nextVal);
            const nextEntries = buildCliModelMenuEntries(nextFiltered, nextTrimmed, nextExact);
            onChange(nextVal ? nextVal : null);
            setOpen(true);
            setShowAllOptions(false);
            setActiveIndex(defaultCliModelActiveIndex(nextEntries, nextTrimmed));
          }}
          onKeyDown={handleKeyDown}
        />
        {rawValue ? (
          <button
            type="button"
            className="recap-combobox-icon-btn"
            data-recap-cli-model-clear="true"
            aria-label={t('recap.settings.modelClear')}
            title={t('recap.settings.modelClear')}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              selectValue(null);
              inputRef.current?.focus();
            }}
          >
            <X size={13} aria-hidden="true" />
          </button>
        ) : null}
        <button
          type="button"
          className="recap-combobox-icon-btn"
          data-recap-cli-model-toggle="true"
          aria-label={t('recap.settings.modelToggleList')}
          aria-expanded={open}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            setOpen((prev) => {
              const next = !prev;
              if (next) {
                const allEntries = buildCliModelMenuEntries(
                  catalog.options,
                  trimmedValue,
                  hasExactMatch,
                );
                setShowAllOptions(true);
                setActiveIndex(defaultCliModelActiveIndex(allEntries, trimmedValue));
              }
              return next;
            });
            inputRef.current?.focus();
          }}
        >
          <ChevronDown size={14} aria-hidden="true" />
        </button>
      </div>

      {open ? (
        <ul
          id={listboxId}
          role="listbox"
          className="recap-combobox-menu"
          data-recap-cli-model-menu="true"
          aria-label={t('recap.settings.modelListLabel', { provider: catalog.providerLabel })}
        >
          {menuEntries.map((entry, idx) => {
            const optionId = `${listboxId}-option-${idx}`;
            const highlighted = idx === clampedActiveIndex;
            if (entry.kind === 'default') {
              const selected = !trimmedValue;
              return (
                <li key="__default__" id={optionId} role="option" aria-selected={selected}>
                  <button
                    type="button"
                    className={`recap-combobox-option${highlighted ? ' recap-combobox-option--active' : ''}${selected ? ' recap-combobox-option--selected' : ''}`}
                    data-recap-cli-model-option=""
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => selectValue(null)}
                  >
                    <span className="recap-combobox-option-main">
                      <span>{t('recap.settings.modelUseDefault')}</span>
                      {catalog.defaultModelHint ? (
                        <span className="recap-scope-muted">{catalog.defaultModelHint}</span>
                      ) : null}
                    </span>
                    <span className="recap-combobox-option-badge">
                      {t('recap.settings.modelBadgeDefault')}
                    </span>
                  </button>
                </li>
              );
            }
            if (entry.kind === 'custom') {
              return (
                <li key={`__custom__:${entry.value}`} id={optionId} role="option" aria-selected={true}>
                  <button
                    type="button"
                    className={`recap-combobox-option${highlighted ? ' recap-combobox-option--active' : ''}`}
                    data-recap-cli-model-custom={entry.value ?? ''}
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => selectValue(entry.value)}
                  >
                    <span className="recap-combobox-option-main">
                      <span>{t('recap.settings.modelUseCustom', { model: entry.value ?? '' })}</span>
                    </span>
                    <span className="recap-combobox-option-badge">
                      {t('recap.settings.modelBadgeCustom')}
                    </span>
                  </button>
                </li>
              );
            }
            const opt = entry.option!;
            const selected = trimmedValue === opt.id;
            return (
              <li key={opt.id} id={optionId} role="option" aria-selected={selected}>
                <button
                  type="button"
                  className={`recap-combobox-option${highlighted ? ' recap-combobox-option--active' : ''}${selected ? ' recap-combobox-option--selected' : ''}`}
                  data-recap-cli-model-option={opt.id}
                  data-recap-cli-model-source={opt.source}
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => selectValue(opt.id)}
                >
                  <span className="recap-combobox-option-main">
                    <span>{opt.displayName}</span>
                    {opt.displayName !== opt.id ? (
                      <span className="recap-scope-muted">{opt.id}</span>
                    ) : null}
                  </span>
                  <span className="recap-combobox-option-badge">
                    {opt.isDefault
                      ? t('recap.settings.modelBadgeDefault')
                      : opt.source === 'detected'
                        ? t('recap.settings.modelBadgeDetected')
                        : t('recap.settings.modelBadgeRecommended')}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}

      <span className="recap-scope-muted" data-recap-cli-model-hint="true">
        {!trimmedValue
          ? catalog.defaultModelHint
            ? t('recap.settings.modelEmptyHintWithDefault', {
                provider: catalog.providerLabel,
                model: catalog.defaultModelHint,
              })
            : t('recap.settings.modelEmptyHint', { provider: catalog.providerLabel })
          : hasExactMatch
            ? t('recap.settings.modelSelectedHint', {
                provider: catalog.providerLabel,
                model: trimmedValue,
              })
            : t('recap.settings.modelCustomHint', {
                provider: catalog.providerLabel,
                model: trimmedValue,
              })}
      </span>
    </div>
  );
}
