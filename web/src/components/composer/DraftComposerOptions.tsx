import * as React from 'react';
import { useEffect, useMemo, useState } from 'react';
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
  CLI_PROVIDER_LABELS,
  CLI_PROVIDER_ORDER,
  modelsForProvider,
  resolveConcreteModel,
} from '../../lib/cliModelCatalog';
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
import { AGY_MODE_ITEMS, AgyModeIcon, PERMISSION_ITEMS, PermissionIcon } from './ComposerMenus';
import {
  buildHostProviderAuthMap,
  resolveCliModelPickerStatus,
  useProviderAuthMatrix,
} from '../../lib/useProviderAuthMatrix';
import { useT, type Translator } from '../../i18n/store';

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

export function DraftComposerOptions({
  draft,
  host,
  capabilities,
  hostModels,
  modelsByProvider,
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
  modelsByProvider?: Partial<Record<ProviderId, readonly ModelInfo[]>>;
  claudeResumeMode: ClaudeResumeMode;
  onOpen?: () => void;
  onChangeDraft: (next: DraftSessionState) => void;
}) {
  const { t } = useT();
  const root = React.useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState<'permission' | 'agyMode' | 'effort' | 'modelEffort' | null>(null);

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
      CLI_PROVIDER_ORDER.map((provider) => ({
        provider,
        selection: providerSelection(host, provider, capabilities, claudeResumeMode),
      })),
    [capabilities, claudeResumeMode, host],
  );
  const { matrix: authMatrix, refreshingKey: authRefreshingKey, refreshProvider } =
    useProviderAuthMatrix(Boolean(host?.id));
  const hostAuthMap = useMemo(
    () => buildHostProviderAuthMap(authMatrix, host?.id),
    [authMatrix, host?.id],
  );
  const groups: ComposerModelProviderGroup[] = selections.map(({ provider, selection }) => {
    const cap = capabilities.find((c) => c.provider === provider) ?? null;
    return {
      provider,
      label: CLI_PROVIDER_LABELS[provider],
      enabled: selection.selectable,
      reason: selection.selectable ? null : reasonLabel(selection.reason, t),
      authStatus: resolveCliModelPickerStatus(provider, hostAuthMap?.[provider], cap),
      models: selection.selectable ? modelsForProvider(provider, hostModels, modelsByProvider) : [],
    };
  });
  const activeCliStatus = groups.find((g) => g.provider === draft.provider)?.authStatus ?? null;
  const providerModels = useMemo(
    () => modelsForProvider(draft.provider, hostModels, modelsByProvider),
    [draft.provider, hostModels, modelsByProvider],
  );
  const resolvedModel = useMemo(
    () =>
      resolveConcreteModel({
        provider: draft.provider,
        modelOverride: draft.model,
        hostModels,
        modelsByProvider,
      }),
    [draft.provider, draft.model, hostModels, modelsByProvider],
  );
  const displayModel = resolvedModel.displayName;
  const effortOptions =
    resolvedModel.entry && resolvedModel.entry.supportedReasoningEfforts.length > 0
      ? resolvedModel.entry.supportedReasoningEfforts
      : [...DEFAULT_EFFORT_LEVELS];
  const permissionLabel = t(
    PERMISSION_ITEMS.find(([value]) => value === draft.permission)?.[1] ??
      'composer.permission.default',
  );
  const agyModeLabel = t(
    AGY_MODE_ITEMS.find(([value]) => value === (draft.agyMode ?? ''))?.[1] ??
      'composer.agyMode.default',
  );

  return (
    <div
      className="draft-composer-options"
      ref={root}
      onClickCapture={onOpen}
      data-testid="draft-composer-options"
      data-draft-provider={draft.provider}
    >
      <ComposerModelEffortTrigger
        provider={draft.provider}
        displayModel={displayModel}
        displayEffort={draft.effort}
        cliStatus={activeCliStatus}
        open={open === 'modelEffort'}
        disabled={!host || disabled}
        onToggle={() => setOpen(open === 'modelEffort' ? null : 'modelEffort')}
      />
      {draft.provider === 'agy' ? (
        <button
          type="button"
          className={`composer-chip composer-chip--permission${
            (draft.agyMode ?? '') === 'auto' ? ' composer-chip--danger' : ''
          }${open === 'agyMode' ? ' is-active' : ''}`}
          data-composer-agy-mode={draft.agyMode || 'default'}
          data-permission-danger={(draft.agyMode ?? '') === 'auto' ? 'true' : undefined}
          aria-haspopup="menu"
          aria-expanded={open === 'agyMode'}
          aria-controls="draft-agy-mode-menu"
          disabled={disabled}
          title={t('composer.aria.agyMode', { value: agyModeLabel })}
          aria-label={t('composer.aria.agyMode', { value: agyModeLabel })}
          onClick={() => setOpen(open === 'agyMode' ? null : 'agyMode')}
        >
          <AgyModeIcon value={draft.agyMode ?? ''} size={12} />
          <span className="composer-chip-label">{agyModeLabel}</span>
          {(draft.agyMode ?? '') === 'auto' ? <span className="composer-chip__danger-dot" aria-hidden="true" /> : null}
        </button>
      ) : (
        <button
          type="button"
          className={`composer-chip composer-chip--permission${
            draft.permission === 'full' ? ' composer-chip--danger' : ''
          }${open === 'permission' ? ' is-active' : ''}`}
          data-permission-level={draft.permission}
          data-permission-danger={draft.permission === 'full' ? 'true' : undefined}
          aria-haspopup="menu"
          aria-expanded={open === 'permission'}
          aria-controls="draft-permission-menu"
          disabled={disabled}
          title={t('composer.aria.permissions', { value: permissionLabel })}
          aria-label={t('composer.aria.permissions', { value: permissionLabel })}
          onClick={() => setOpen(open === 'permission' ? null : 'permission')}
        >
          <PermissionIcon value={draft.permission} size={12} />
          <span className="composer-chip-label">{permissionLabel}</span>
          {draft.permission === 'full' ? <span className="composer-chip__danger-dot" aria-hidden="true" /> : null}
        </button>
      )}

      {open === 'permission' ? (
        <div className="composer-menu composer-menu--permission" id="draft-permission-menu">
          {PERMISSION_ITEMS.map(([value, label, hint]) => (
            <button
              type="button"
              key={value}
              className={`composer-menu-item${draft.permission === value ? ' is-active' : ''}${
                value === 'full' ? ' composer-menu-item--danger' : ''
              }`}
              onClick={() => {
                onChangeDraft({ ...draft, permission: value as NewSessionPermission });
                setOpen(null);
              }}
            >
              <span className="composer-menu-item__head">
                <PermissionIcon value={value} size={12} />
                <span>{t(label)}</span>
              </span>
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
              key={value || 'default'}
              className={`composer-menu-item${
                (draft.agyMode ?? '') === value ? ' is-active' : ''
              }${value === 'auto' ? ' composer-menu-item--danger' : ''}`}
              onClick={() => {
                onChangeDraft({ ...draft, agyMode: value as AgyMode | '' });
                setOpen(null);
              }}
            >
              <span className="composer-menu-item__head">
                <AgyModeIcon value={value} size={12} />
                <span>{t(label)}</span>
              </span>
              <span className="composer-menu-hint">{t(hint)}</span>
            </button>
          ))}
        </div>
      ) : null}

      {open === 'effort' ? (
        <div className="composer-menu composer-menu--effort" id="draft-effort-menu">
          <div className="composer-menu-title">{t('composer.menu.effortTitle')}</div>
          {effortOptions.map((value) => (
            <button
              type="button"
              key={value}
              className={`composer-menu-item${draft.effort === value ? ' is-active' : ''}`}
              onClick={() => {
                onChangeDraft({ ...draft, effort: value });
                setOpen(null);
              }}
            >
              <span>{value}</span>
            </button>
          ))}
          {draft.effort ? (
            <button
              type="button"
              className="composer-menu-item"
              onClick={() => {
                onChangeDraft({ ...draft, effort: '' });
                setOpen(null);
              }}
            >
              <span>{t('composer.display.effortDefault')}</span>
            </button>
          ) : null}
        </div>
      ) : null}

      <ComposerModelEffortPopover
        open={open === 'modelEffort'}
        models={providerModels}
        providerGroups={groups}
        activeProvider={draft.provider}
        modelOverride={draft.model}
        sessionModel={resolvedModel.id}
        effortOverride={draft.effort}
        effortOptions={effortOptions}
        onSelectModel={(entry) =>
          onChangeDraft({ ...draft, model: entry.id, effort: entry.defaultReasoningEffort ?? '' })
        }
        onSelectProviderModel={(provider: ProviderId, entry: ModelInfo) =>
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
        onRefreshCliStatus={host?.id ? (p) => { void refreshProvider(host.id, p); } : undefined}
        refreshingCliStatus={Boolean(host?.id && authRefreshingKey?.startsWith(`${host.id}:`))}
        onClose={() => setOpen(null)}
      />
    </div>
  );
}
