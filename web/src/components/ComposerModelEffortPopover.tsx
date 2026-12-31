import * as React from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Check, ChevronDown, ChevronUp, RefreshCw, RotateCcw, Search, SlidersHorizontal } from 'lucide-react';
import type { ModelInfo, ProviderId } from '../lib/api';
import { CLI_PROVIDER_LABELS, formatEffortPillLabel } from '../lib/cliModelCatalog';
import type { CliModelPickerStatus } from '../lib/useProviderAuthMatrix';
import { useT } from '../i18n/store';
import '../i18n/uxOverhaulCatalogs';
import { AgentProviderBadge } from './AgentProviderBadge';

export const DEFAULT_EFFORT_LEVELS = ['low', 'medium', 'high', 'max'] as const;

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
  provider?: ProviderId;
  isCrossAgent?: boolean;
  displayModel: string;
  displayEffort: string;
  cliStatus?: CliModelPickerStatus | null;
  open: boolean;
  disabled: boolean;
  onToggle: () => void;
}

/**
 * Compact capsule combining CLI provider badge and concrete model name.
 * Reasoning effort is rendered separately via `ComposerEffortChip`.
 */
export function ComposerModelEffortTrigger({
  provider,
  isCrossAgent = false,
  displayModel,
  displayEffort,
  cliStatus = null,
  open,
  disabled,
  onToggle,
}: ComposerModelEffortTriggerProps) {
  const { t } = useT();
  const ariaEffort = displayEffort || t('composer.display.effortDefault');
  const cliWarning = cliStatus?.blocksUsage && cliStatus.badgeKey ? t(cliStatus.badgeKey) : null;
  const classes = [
    'composer-chip',
    'composer-chip--model',
    'composer-chip--model-effort',
    isCrossAgent ? 'is-handoff-armed' : '',
    cliWarning ? `is-cli-${cliStatus?.tone ?? 'warn'}` : '',
    open ? 'is-active' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const effortLabel = displayEffort.trim()
    ? formatEffortPillLabel(displayEffort.trim())
    : t('composer.display.effortDefault');

  return (
    <button
      type="button"
      className={classes}
      title={t('composer.modelEffort.ariaLabel', { model: displayModel, effort: ariaEffort })}
      aria-label={t('composer.modelEffort.ariaLabel', {
        model: displayModel,
        effort: ariaEffort,
      })}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-controls="composer-menu-model-effort"
      data-testid="composer-model-effort-trigger"
      data-active-provider={provider ?? undefined}
      disabled={disabled}
      onClick={onToggle}
    >
      {provider ? <AgentProviderBadge provider={provider} compact /> : null}
      <span className="composer-chip-label">{displayModel}</span>
      <span className="composer-model-effort__sep" aria-hidden="true">·</span>
      <span className="composer-chip-effort" data-testid="composer-model-effort-level">
        {effortLabel}
      </span>
      {cliWarning ? (
        <span
          className={`composer-chip-cli-warn is-${cliStatus?.tone ?? 'warn'}`}
          data-testid="composer-model-cli-warning"
          title={cliWarning}
        >
          <AlertTriangle size={11} aria-hidden="true" />
          <span>{cliWarning}</span>
        </span>
      ) : null}
      {open ? (
        <ChevronUp size={12} aria-hidden="true" />
      ) : (
        <ChevronDown size={12} aria-hidden="true" />
      )}
    </button>
  );
}

export interface ComposerEffortChipProps {
  effort: string;
  open: boolean;
  disabled: boolean;
  controlsId?: string;
  onToggle: () => void;
}

/**
 * Standalone reasoning-effort chip rendered beside the model capsule.
 * Always visible — including when at the default effort level — so users can
 * see and switch effort in one click.
 */
export function ComposerEffortChip({
  effort,
  open,
  disabled,
  controlsId = 'composer-menu-effort',
  onToggle,
}: ComposerEffortChipProps) {
  const { t } = useT();
  const normalized = effort.trim();
  const isDefault = normalized.length === 0;
  const label = isDefault
    ? t('composer.display.effortDefault')
    : formatEffortPillLabel(normalized);

  return (
    <button
      type="button"
      className={`composer-chip composer-chip--effort-trigger${open ? ' is-active' : ''}${
        isDefault ? ' is-default' : ''
      }`}
      title={t('composer.title.effort')}
      aria-label={`${t('composer.menu.effortTitle')}: ${label}`}
      aria-haspopup="menu"
      aria-expanded={open}
      aria-controls={controlsId}
      data-testid="composer-effort-trigger"
      data-effort-value={normalized || 'default'}
      disabled={disabled}
      onClick={onToggle}
    >
      <SlidersHorizontal size={11} aria-hidden="true" />
      <span className="composer-chip-label">{label}</span>
      {open ? (
        <ChevronUp size={11} aria-hidden="true" />
      ) : (
        <ChevronDown size={11} aria-hidden="true" />
      )}
    </button>
  );
}

export interface ComposerModelProviderGroup {
  provider: ProviderId;
  label: string;
  enabled: boolean;
  reason?: string | null;
  authStatus?: CliModelPickerStatus | null;
  models: readonly ModelInfo[];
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
  onRefreshCliStatus?: (provider: ProviderId) => void;
  refreshingCliStatus?: boolean;
  onClose: () => void;
}

function initialPreviewProvider(
  groups: readonly ComposerModelProviderGroup[] | undefined,
  activeProvider?: ProviderId,
): ProviderId | null {
  if (!groups || groups.length === 0) return activeProvider ?? null;
  if (activeProvider && groups.some((group) => group.provider === activeProvider)) {
    return activeProvider;
  }
  return groups.find((group) => group.enabled)?.provider ?? groups[0]!.provider;
}

/**
 * Paseo-style 2-column master-detail model & effort popover:
 * - Left CLI rail switches `previewProvider` locally without mutating active provider.
 * - Right column displays optional search (>5 models), sleek single-line model rows,
 *   and inline segmented effort pills. Clicking a model atomically commits and closes.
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
  onRefreshCliStatus,
  refreshingCliStatus = false,
  onClose,
}: ComposerModelEffortPopoverProps) {
  const { t } = useT();
  const [query, setQuery] = useState('');
  const [previewProvider, setPreviewProvider] = useState<ProviderId | null>(() =>
    initialPreviewProvider(providerGroups, activeProvider),
  );
  const [pendingEfforts, setPendingEfforts] = useState<Partial<Record<ProviderId, string>>>({});
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setPreviewProvider(initialPreviewProvider(providerGroups, activeProvider));
      setQuery('');
      setPendingEfforts({});
    }
    wasOpenRef.current = open;
  }, [open, activeProvider, providerGroups]);

  React.useLayoutEffect(() => {
    const menu = popoverRef.current;
    if (!open || !menu) return;
    if (menu.closest('.quick-window__popover-anchor')) {
      const rawAvail = window.innerHeight - 96;
      const availPx = Math.max(220, Math.min(340, Math.floor(rawAvail)));
      menu.style.maxHeight = `${Math.max(180, Math.min(360, rawAvail))}px`;
      menu.style.setProperty('--composer-popover-avail', `${availPx}px`);
      menu.removeAttribute('data-below');
      return;
    }
    const anchor = menu.offsetParent;
    if (!anchor) return;
    const position = () => {
      const bounds = anchor.getBoundingClientRect();
      const above = bounds.top - 14;
      const below = window.innerHeight - bounds.bottom - 14;
      const flip = above < 220 && below > above;
      const space = flip ? below : above;
      const availPx = Math.max(220, Math.min(340, Math.floor(space)));
      menu.style.maxHeight = `${Math.min(380, Math.max(120, space))}px`;
      menu.style.setProperty('--composer-popover-avail', `${availPx}px`);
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
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target && popoverRef.current?.contains(target)) return;
      if (target?.closest('[data-testid="composer-model-effort-trigger"]')) return;
      onClose();
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [open, onClose]);

  const hasRail = Boolean(providerGroups && providerGroups.length > 0);
  const activeGroup = useMemo(() => {
    if (!providerGroups || providerGroups.length === 0) return null;
    return (
      providerGroups.find((group) => group.provider === previewProvider) ??
      providerGroups.find((group) => group.provider === activeProvider) ??
      providerGroups[0] ??
      null
    );
  }, [providerGroups, previewProvider, activeProvider]);

  const isPreviewingActiveProvider =
    !activeGroup || !activeProvider || activeGroup.provider === activeProvider;

  const displayedModels = useMemo<readonly ModelInfo[]>(
    () => (activeGroup ? activeGroup.models : models),
    [activeGroup, models],
  );
  const showSearch = hasRail || displayedModels.length > 5;
  const filteredModels = useMemo(
    () => (showSearch ? filterComposerModels(displayedModels, query) : [...displayedModels]),
    [displayedModels, query, showSearch],
  );

  const activeModelId = modelOverride || sessionModel || '';
  const previewMatchedModel = useMemo(() => {
    if (isPreviewingActiveProvider) {
      return (
        displayedModels.find((entry) => entry.id === activeModelId) ??
        displayedModels.find((entry) => entry.displayName === activeModelId) ??
        displayedModels.find((entry) => entry.isDefault) ??
        displayedModels[0] ??
        null
      );
    }
    return displayedModels.find((entry) => entry.isDefault) ?? displayedModels[0] ?? null;
  }, [activeModelId, displayedModels, isPreviewingActiveProvider]);

  const currentEffort = isPreviewingActiveProvider
    ? effortOverride || sessionEffort || ''
    : (activeGroup ? pendingEfforts[activeGroup.provider] : undefined) ??
      previewMatchedModel?.defaultReasoningEffort ??
      '';

  const effectiveEffortOptions = useMemo(() => {
    if (isPreviewingActiveProvider && effortOptions.length > 0) return effortOptions;
    if (previewMatchedModel?.supportedReasoningEfforts?.length) {
      return previewMatchedModel.supportedReasoningEfforts;
    }
    return effortOptions;
  }, [effortOptions, isPreviewingActiveProvider, previewMatchedModel]);

  const levels = useMemo(
    () => resolveEffortSliderLevels(effectiveEffortOptions, currentEffort),
    [effectiveEffortOptions, currentEffort],
  );
  const activeEffortIndex = resolveEffortSliderIndex(levels, currentEffort);
  const activeEffortValue = currentEffort || levels[activeEffortIndex] || '';

  if (!open) return null;

  const handleSelectCli = (provider: ProviderId) => {
    setPreviewProvider(provider);
    setQuery('');
  };

  const handleCommitModel = (entry: ModelInfo) => {
    const targetProvider = activeGroup?.provider;
    const pendingEffort =
      targetProvider && !isPreviewingActiveProvider ? pendingEfforts[targetProvider] : undefined;
    const resolvedEntry: ModelInfo = pendingEffort
      ? { ...entry, defaultReasoningEffort: pendingEffort }
      : entry;
    if (targetProvider && onSelectProviderModel) {
      onSelectProviderModel(targetProvider, resolvedEntry);
    } else {
      onSelectModel(resolvedEntry);
    }
    onClose();
  };

  const handleSelectEffort = (level: string) => {
    if (!isPreviewingActiveProvider && activeGroup) {
      setPendingEfforts((prev) => ({ ...prev, [activeGroup.provider]: level }));
      return;
    }
    onChangeEffort(level);
  };

  const railTitle = activeGroup
    ? activeGroup.label
    : activeProvider
      ? CLI_PROVIDER_LABELS[activeProvider]
      : t('composer.modelEffort.modelsTitle');

  return (
    <div
      ref={popoverRef}
      id="composer-menu-model-effort"
      className={`composer-menu composer-model-effort-popover${hasRail ? ' has-cli-rail' : ''}`}
      role="dialog"
      aria-label={t('composer.modelEffort.triggerTitle')}
      data-testid="composer-model-effort-popover"
      data-preview-provider={activeGroup?.provider ?? activeProvider ?? undefined}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget
            .closest('.composer, .quick-compose__editor')
            ?.querySelector<HTMLButtonElement>('.composer-chip--model-effort')
            ?.focus();
          onClose();
          return;
        }
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        const target = event.target as HTMLElement;
        if (target.matches('[data-cli-preview]') && providerGroups) {
          const tabs = Array.from(
            event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-cli-preview]:not(:disabled)'),
          );
          if (!tabs.length) return;
          event.preventDefault();
          const idx = tabs.findIndex((el) => el === target);
          const nextIdx =
            event.key === 'ArrowDown' ? (idx + 1) % tabs.length : idx <= 0 ? tabs.length - 1 : idx - 1;
          const nextTab = tabs[nextIdx];
          if (nextTab) {
            const nextProvider = nextTab.getAttribute('data-cli-preview') as ProviderId | null;
            if (nextProvider) handleSelectCli(nextProvider);
            nextTab.focus();
          }
          return;
        }
        if (target.matches('[role="option"], input[type="search"]')) {
          const rows = Array.from(
            event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]:not(:disabled)'),
          );
          if (!rows.length) return;
          event.preventDefault();
          const idx = rows.findIndex((row) => row === target);
          const nextIdx =
            event.key === 'ArrowDown' ? (idx + 1) % rows.length : idx <= 0 ? rows.length - 1 : idx - 1;
          rows[nextIdx]?.focus();
        }
      }}
    >
      <div className="composer-model-effort__layout">
        {hasRail && providerGroups ? (
          <nav
            className="composer-model-effort__cli-rail"
            role="tablist"
            aria-orientation="vertical"
            aria-label={t('composer.modelEffort.cliListAria')}
            data-testid="composer-model-cli-rail"
          >
            {providerGroups.map((group) => {
              const isPreviewed = activeGroup?.provider === group.provider;
              const isCurrent = activeProvider === group.provider;
              const statusBadge =
                group.authStatus?.blocksUsage && group.authStatus.badgeKey
                  ? t(group.authStatus.badgeKey)
                  : null;
              return (
                <button
                  key={group.provider}
                  type="button"
                  role="tab"
                  aria-selected={isPreviewed}
                  data-cli-preview={group.provider}
                  data-model-provider-group={group.provider}
                  title={
                    statusBadge
                      ? `${group.label} · ${statusBadge}`
                      : group.reason
                        ? `${group.label} · ${group.reason}`
                        : group.label
                  }
                  className={`composer-model-effort__cli-item${isPreviewed ? ' is-selected' : ''}${
                    isCurrent ? ' is-current' : ''
                  }${statusBadge ? ` has-cli-status is-${group.authStatus?.tone ?? 'warn'}` : ''}`}
                  onClick={() => handleSelectCli(group.provider)}
                >
                  <span className="composer-model-effort__cli-name">{group.label}</span>
                  {statusBadge ? (
                    <span
                      className={`composer-model-effort__cli-status is-${group.authStatus?.tone ?? 'warn'}`}
                      data-cli-auth-status={group.authStatus?.kind}
                    >
                      {statusBadge}
                    </span>
                  ) : isCurrent ? (
                    <span className="composer-model-effort__cli-dot" aria-hidden="true" />
                  ) : null}
                </button>
              );
            })}
          </nav>
        ) : null}

        <div className="composer-model-effort__detail">
          <div className="composer-model-effort__head">
            <span className="composer-model-effort__title">{railTitle}</span>
            {modelOverride && isPreviewingActiveProvider ? (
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

          {activeGroup?.authStatus?.blocksUsage && activeGroup.authStatus.badgeKey ? (
            <div
              className={`composer-cli-status-banner is-${activeGroup.authStatus.tone}`}
              data-testid="composer-cli-status-banner"
              data-cli-status-kind={activeGroup.authStatus.kind}
            >
              <div className="composer-cli-status-banner__main">
                <AlertTriangle size={13} aria-hidden="true" />
                <div className="composer-cli-status-banner__copy">
                  <strong>{`${activeGroup.label} · ${t(activeGroup.authStatus.badgeKey)}`}</strong>
                  {activeGroup.authStatus.detailKey ? (
                    <span>{t(activeGroup.authStatus.detailKey)}</span>
                  ) : null}
                  {activeGroup.authStatus.loginCommand ? (
                    <code className="composer-cli-status-banner__cmd">
                      {activeGroup.authStatus.loginCommand}
                    </code>
                  ) : null}
                </div>
              </div>
              {onRefreshCliStatus ? (
                <button
                  type="button"
                  className="composer-cli-status-banner__refresh"
                  data-testid="composer-cli-status-refresh"
                  disabled={refreshingCliStatus}
                  onClick={() => onRefreshCliStatus(activeGroup.provider)}
                >
                  <RefreshCw size={11} aria-hidden="true" />
                  <span>{t('composer.cliStatus.recheck')}</span>
                </button>
              ) : null}
            </div>
          ) : null}

          {showSearch ? (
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

          <div
            className="composer-model-effort__list"
            data-testid="composer-model-list"
            role="listbox"
          >
            {activeGroup && !activeGroup.enabled ? (
              <div className="composer-menu-empty" data-testid="composer-model-cli-disabled">
                {activeGroup.reason || t('composer.draftOptions.unknown')}
              </div>
            ) : displayedModels.length === 0 ? (
              <div className="composer-menu-empty">{t('composer.menu.noModels')}</div>
            ) : filteredModels.length === 0 ? (
              <div className="composer-menu-empty">{t('composer.modelEffort.noMatch')}</div>
            ) : (
              filteredModels.map((entry) => {
                const isSelected =
                  isPreviewingActiveProvider &&
                  (activeModelId === entry.id || activeModelId === entry.displayName);
                return (
                  <button
                    key={`${activeGroup?.provider ?? activeProvider ?? 'model'}:${entry.id}`}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    data-model-option={entry.id}
                    data-model-provider={activeGroup?.provider ?? activeProvider ?? undefined}
                    title={entry.description ? `${entry.displayName} — ${entry.description}` : entry.displayName}
                    className={`composer-model-effort__item${isSelected ? ' is-active' : ''}`}
                    onClick={() => handleCommitModel(entry)}
                  >
                    <span className="composer-model-effort__item-name">{entry.displayName}</span>
                    {entry.isDefault ? (
                      <span className="composer-model-effort__default-pill">
                        {t('composer.modelEffort.defaultBadge')}
                      </span>
                    ) : null}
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

          <div
            className="composer-model-effort__section--effort"
            data-testid="composer-effort-section"
          >
            <div className="composer-model-effort__effort-head">
              <span className="composer-model-effort__title">
                <SlidersHorizontal size={11} aria-hidden="true" />
                <span>{t('composer.menu.effortTitle')}</span>
              </span>
              {effortOverride && isPreviewingActiveProvider ? (
                <button
                  type="button"
                  className="composer-model-effort__reset"
                  title={t('composer.menu.useEffort', {
                    value: sessionEffort ?? t('composer.menu.appEffort'),
                  })}
                  onClick={onResetEffort}
                >
                  <RotateCcw size={10} aria-hidden="true" />
                  <span>{t('composer.menu.followSession')}</span>
                </button>
              ) : null}
            </div>
            <div
              className="composer-effort-segments"
              role="group"
              aria-label={t('composer.modelEffort.effortGroupAria')}
              data-testid="composer-effort-pills"
            >
              {levels.map((level) => {
                const isSelected = activeEffortValue === level;
                return (
                  <button
                    key={level}
                    type="button"
                    className={`composer-effort-pill${isSelected ? ' is-active' : ''}`}
                    data-effort-level={level}
                    aria-pressed={isSelected}
                    disabled={Boolean(activeGroup && !activeGroup.enabled)}
                    onClick={() => handleSelectEffort(level)}
                  >
                    {formatEffortPillLabel(level)}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
