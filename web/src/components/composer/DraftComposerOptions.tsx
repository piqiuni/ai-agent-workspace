import * as React from 'react';
import { useEffect, useMemo, useState } from 'react';
import { Check, ChevronDown, ChevronUp, Shield, SlidersHorizontal } from 'lucide-react';
import type {
  AgyMode,
  ClaudeResumeMode,
  Host,
  HostProviderCapability,
  ModelInfo,
  NewSessionPermission,
  ProviderId,
} from '../../lib/api';
import {
  HOST_PROVIDER_LABELS,
  HOST_PROVIDER_ORDER,
} from '../../lib/hostProviders';
import {
  providerSelection,
  type ProviderSelectionReason,
} from '../../lib/providerSelection';
import type { DraftSessionState } from '../../lib/draftSession';
import {
  ComposerModelEffortPopover,
  ComposerModelEffortTrigger,
  DEFAULT_EFFORT_LEVELS,
  type ComposerModelProviderGroup,
} from '../ComposerModelEffortPopover';
import { AGY_MODE_ITEMS, PERMISSION_ITEMS } from './ComposerMenus';
import { useT, type Translator } from '../../i18n/store';

const AGY_MODEL_PRESETS = [
  'claude-opus-4-6',
  'claude-sonnet-4-6',
  'gemini-2.5-pro',
  'gpt-5',
] as const;
const CLAUDE_MODEL_PRESETS = ['claude-opus-4-6', 'claude-sonnet-4-6'] as const;
const AGY_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

function presetModels(ids: readonly string[], label: string): ModelInfo[] {
  return ids.map((id) => ({
    id,
    displayName: id,
    description: label,
    isDefault: false,
    defaultReasoningEffort: 'medium',
    supportedReasoningEfforts: [...AGY_EFFORTS],
  }));
}

function reasonLabel(
  reason: ProviderSelectionReason | null,
  t: Translator['t'],
): string {
  switch (reason) {
    case 'disabled-on-host':
      return t('composer.draftOptions.disabledOnHost');
    case 'host-disabled':
      return t('composer.draftOptions.hostDisabled');
    case 'unsupported-host':
      return t('composer.draftOptions.unsupportedHost');
    case 'claude-pty-only':
      return t('composer.draftOptions.claudePtyOnly');
    case 'missing-cli':
      return t('composer.draftOptions.missingCli');
    case 'send-unsupported':
      return t('composer.draftOptions.sendUnsupported');
    case 'unknown':
      return t('composer.draftOptions.unknown');
    default:
      return '';
  }
}

function modelsFor(
  provider: ProviderId,
  hostModels: readonly ModelInfo[],
): ModelInfo[] {
  if (provider === 'codex') return [...hostModels];
  if (provider === 'agy') return presetModels(AGY_MODEL_PRESETS, 'AGY route');
  return presetModels(CLAUDE_MODEL_PRESETS, 'Claude model');
}

export function DraftComposerOptions({
  draft,
  host,
  capabilities,
  hostModels,
  claudeResumeMode,
  onOpen,
  onChangeDraft,
  disabled = false,
}: {
  disabled?: boolean;
  draft: DraftSessionState;
  host: Host | null;
  capabilities: readonly HostProviderCapability[];
  hostModels: readonly ModelInfo[];
  claudeResumeMode: ClaudeResumeMode;
  onOpen?: () => void;
  onChangeDraft: (next: DraftSessionState) => void;
}) {
  const { t } = useT();
  const root = React.useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState<'provider' | 'permission' | 'agyMode' | 'modelEffort' | null>(
    null,
  );

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setOpen(null);
    };
    const onOutside = (event: Event) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(null);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('pointerdown', onOutside);
    window.addEventListener('focusin', onOutside);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('pointerdown', onOutside);
      window.removeEventListener('focusin', onOutside);
    };
  }, [open]);

  const selections = useMemo(
    () =>
      HOST_PROVIDER_ORDER.map((provider) => ({
        provider,
        selection: providerSelection(host, provider, capabilities, claudeResumeMode),
      })),
    [capabilities, claudeResumeMode, host],
  );
  const groups: ComposerModelProviderGroup[] = selections.map(({ provider, selection }) => ({
    provider,
    label: HOST_PROVIDER_LABELS[provider],
    enabled: selection.selectable,
    reason: selection.selectable ? null : reasonLabel(selection.reason, t),
    models: selection.selectable ? modelsFor(provider, hostModels) : [],
  }));
  const providerModels = modelsFor(draft.provider, hostModels);
  const matchedModel =
    providerModels.find((entry) => entry.id === draft.model) ??
    providerModels.find((entry) => entry.displayName === draft.model);
  const displayModel = draft.model
    ? matchedModel?.displayName ?? draft.model
    : t('composer.draftOptions.providerDefault');
  const effortOptions =
    matchedModel && matchedModel.supportedReasoningEfforts.length > 0
      ? matchedModel.supportedReasoningEfforts
      : draft.provider === 'agy'
        ? [...AGY_EFFORTS]
        : [...DEFAULT_EFFORT_LEVELS];
  const permissionLabel = t(
    PERMISSION_ITEMS.find(([value]) => value === draft.permission)?.[1] ??
      'composer.permission.default',
  );
  const agyModeLabel = t(
    AGY_MODE_ITEMS.find(([value]) => value === (draft.agyMode ?? ''))?.[1] ??
      'composer.agyMode.default',
  );

  const selectProvider = (provider: ProviderId, selectable: boolean) => {
    if (!selectable || disabled) return;
    if (provider === draft.provider) { setOpen(null); return; }
    onChangeDraft({
      ...draft,
      provider,
      model: '',
      effort: '',
      agyMode: provider === 'agy' ? draft.agyMode ?? '' : '',
    });
    setOpen(null);
  };

  return (
    <div
      className="draft-composer-options"
      ref={root}
      onClickCapture={onOpen}
      data-testid="draft-composer-options"
      data-draft-provider={draft.provider}
    >
      <button
        type="button"
        className={`composer-chip composer-chip--provider${
          open === 'provider' ? ' is-active' : ''
        }`}
        aria-haspopup="menu"
        aria-expanded={open === 'provider'}
        aria-controls="draft-provider-menu"
        disabled={disabled}
        onClick={() => setOpen(open === 'provider' ? null : 'provider')}
      >
        <span className="composer-chip-label">{HOST_PROVIDER_LABELS[draft.provider]}</span>
        {open === 'provider' ? (
          <ChevronUp size={12} aria-hidden="true" />
        ) : (
          <ChevronDown size={12} aria-hidden="true" />
        )}
      </button>
      <ComposerModelEffortTrigger
        displayModel={displayModel}
        displayEffort={draft.effort}
        open={open === 'modelEffort'}
        disabled={!host || disabled}
        onToggle={() => setOpen(open === 'modelEffort' ? null : 'modelEffort')}
      />
      {draft.provider === 'agy' ? (
        <button
          type="button"
          className={`composer-chip composer-chip--permission${
            open === 'agyMode' ? ' is-active' : ''
          }`}
          aria-haspopup="menu"
          aria-expanded={open === 'agyMode'}
          aria-controls="draft-agy-mode-menu"
          disabled={disabled}
          title={t('composer.aria.agyMode', { value: agyModeLabel })}
          aria-label={t('composer.aria.agyMode', { value: agyModeLabel })}
          onClick={() => setOpen(open === 'agyMode' ? null : 'agyMode')}
        >
          <SlidersHorizontal size={12} aria-hidden="true" />
          <span className="composer-chip-label">{agyModeLabel}</span>
        </button>
      ) : (
        <button
          type="button"
          className={`composer-chip composer-chip--permission${
            draft.permission === 'full' ? ' composer-chip--danger' : ''
          }${open === 'permission' ? ' is-active' : ''}`}
          aria-haspopup="menu"
          aria-expanded={open === 'permission'}
          aria-controls="draft-permission-menu"
          disabled={disabled}
          title={t('composer.aria.permissions', { value: permissionLabel })}
          aria-label={t('composer.aria.permissions', { value: permissionLabel })}
          onClick={() => setOpen(open === 'permission' ? null : 'permission')}
        >
          <Shield size={12} aria-hidden="true" />
          <span className="composer-chip-label">{permissionLabel}</span>
        </button>
      )}

      {open === 'provider' ? (
        <div className="composer-menu composer-menu--permission" id="draft-provider-menu">
          {selections.map(({ provider, selection }) => (
            <button
              type="button"
              key={provider}
              className={`composer-menu-item${
                draft.provider === provider ? ' is-active' : ''
              }`}
              disabled={!selection.selectable}
              data-draft-provider-option={provider}
              onClick={() => selectProvider(provider, selection.selectable)}
            >
              <span className="draft-option-row">
                <strong>{HOST_PROVIDER_LABELS[provider]}</strong>
                {draft.provider === provider ? (
                  <Check size={12} aria-hidden="true" />
                ) : null}
              </span>
              {!selection.selectable ? (
                <span className="composer-menu-hint">
                  {reasonLabel(selection.reason, t)}
                </span>
              ) : null}
            </button>
          ))}
        </div>
      ) : null}

      {open === 'permission' ? (
        <div className="composer-menu composer-menu--permission" id="draft-permission-menu">
          {PERMISSION_ITEMS.map(([value, label, hint]) => (
            <button
              type="button"
              key={value}
              className={`composer-menu-item${draft.permission === value ? ' is-active' : ''}`}
              onClick={() => {
                onChangeDraft({ ...draft, permission: value as NewSessionPermission });
                setOpen(null);
              }}
            >
              <span>{t(label)}</span>
              <span className="composer-menu-hint">{t(hint)}</span>
            </button>
          ))}
        </div>
      ) : null}

      {open === 'agyMode' ? (
        <div className="composer-menu composer-menu--permission" id="draft-agy-mode-menu">
          {AGY_MODE_ITEMS.map(([value, label, hint]) => (
            <button
              type="button"
              key={value}
              className={`composer-menu-item${
                (draft.agyMode ?? '') === value ? ' is-active' : ''
              }`}
              onClick={() => {
                onChangeDraft({ ...draft, agyMode: value as AgyMode | '' });
                setOpen(null);
              }}
            >
              <span>{t(label)}</span>
              <span className="composer-menu-hint">{t(hint)}</span>
            </button>
          ))}
        </div>
      ) : null}

      <ComposerModelEffortPopover
        open={open === 'modelEffort'}
        models={providerModels}
        providerGroups={groups}
        activeProvider={draft.provider}
        modelOverride={draft.model}
        effortOverride={draft.effort}
        effortOptions={effortOptions}
        onSelectModel={(entry) =>
          onChangeDraft({ ...draft, model: entry.id, effort: entry.defaultReasoningEffort ?? '' })
        }
        onSelectProviderModel={(provider, entry) =>
          onChangeDraft({
            ...draft,
            provider,
            model: entry.id,
            effort: entry.defaultReasoningEffort ?? '',
            agyMode: provider === 'agy' ? draft.agyMode ?? '' : '',
          })
        }
        onResetModel={() => onChangeDraft({ ...draft, model: '', effort: '' })}
        onChangeEffort={(value) => onChangeDraft({ ...draft, effort: value })}
        onResetEffort={() => onChangeDraft({ ...draft, effort: '' })}
        onClose={() => setOpen(null)}
      />
    </div>
  );
}
