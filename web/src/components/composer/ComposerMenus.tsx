import * as React from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Compass, FileCheck2, FilePenLine, Lock, Shield, ShieldAlert } from 'lucide-react';
import { api, type AgyMode, type ModelInfo, type ProviderId } from '../../lib/api';
import {
  CLI_PROVIDER_LABELS,
  CLI_PROVIDER_ORDER,
  modelsForProvider,
  resolveConcreteEffort,
  resolveConcreteModel,
} from '../../lib/cliModelCatalog';
import type { HostProviderAuthProvider, HostProviderCapability } from '../../lib/api';
import {
  resolveCliModelPickerStatus,
  type CliModelPickerStatus,
} from '../../lib/useProviderAuthMatrix';

export function useHostModelCatalog(hostId: string | null) {
  const [modelsByHost, setModelsByHost] = useState<Record<string, ModelInfo[]>>({});
  const [modelsByProviderByHost, setModelsByProviderByHost] = useState<Record<string, Partial<Record<ProviderId, ModelInfo[]>>>>({});
  useEffect(() => {
    if (!hostId || modelsByHost[hostId]) return;
    let active = true;
    void api.models(hostId)
      .then(({ models, modelsByProvider }) => {
        if (!active) return;
        setModelsByHost((prev) => ({ ...prev, [hostId]: models }));
        if (modelsByProvider) setModelsByProviderByHost((prev) => ({ ...prev, [hostId]: modelsByProvider }));
      })
      .catch(() => {
        if (active) setModelsByHost((prev) => ({ ...prev, [hostId]: [] }));
      });
    return () => { active = false; };
  }, [hostId, modelsByHost]);
  return {
    codexHostModels: hostId ? modelsByHost[hostId] ?? [] : [],
    modelsByProvider: hostId ? modelsByProviderByHost[hostId] : undefined,
  };
}

export function buildComposerProviderGroups({
  hostId,
  currentProvider,
  capabilitiesByProvider,
  providerAuthByProvider,
  codexHostModels,
  modelsByProvider,
  disabledReason,
}: {
  hostId: string | null;
  currentProvider: ProviderId;
  capabilitiesByProvider: Record<string, HostProviderCapability>;
  providerAuthByProvider?: Partial<Record<ProviderId, HostProviderAuthProvider>>;
  codexHostModels: readonly ModelInfo[];
  modelsByProvider?: Partial<Record<ProviderId, readonly ModelInfo[]>>;
  disabledReason: string;
}): ComposerModelProviderGroup[] {
  return CLI_PROVIDER_ORDER.map((id) => {
    const cap = hostId ? capabilitiesByProvider[`${hostId}:${id}`] ?? null : null;
    const isCurrent = id === currentProvider;
    const unavailable = !isCurrent && (cap?.availability === 'missing' || cap?.availability === 'unsupported');
    return {
      provider: id,
      label: CLI_PROVIDER_LABELS[id],
      enabled: !unavailable,
      reason: unavailable ? disabledReason : null,
      authStatus: resolveCliModelPickerStatus(id, providerAuthByProvider?.[id], cap),
      models: modelsForProvider(id, codexHostModels, modelsByProvider),
    };
  });
}
import { useT } from '../../i18n/store';
import type { MessageKey } from '../../i18n/types';
import {
  ComposerModelEffortPopover,
  ComposerModelEffortTrigger,
  type ComposerModelProviderGroup,
} from '../ComposerModelEffortPopover';

export type Permission = 'default' | 'readonly' | 'workspace' | 'full';
export type ComposerMenuKind = 'none' | 'permission' | 'agyMode' | 'model' | 'effort' | 'modelEffort';

export function PermissionIcon({ value, size = 12 }: { value: Permission | string; size?: number }) {
  if (value === 'readonly') return <Lock size={size} aria-hidden="true" />;
  if (value === 'workspace') return <FilePenLine size={size} aria-hidden="true" />;
  if (value === 'full') return <ShieldAlert size={size} aria-hidden="true" />;
  return <Shield size={size} aria-hidden="true" />;
}

export function AgyModeIcon({ value, size = 12 }: { value: AgyMode | ''; size?: number }) {
  if (value === 'accept-edits') return <FileCheck2 size={size} aria-hidden="true" />;
  if (value === 'auto') return <ShieldAlert size={size} aria-hidden="true" />;
  if (value === 'plan') return <Compass size={size} aria-hidden="true" />;
  return <Shield size={size} aria-hidden="true" />;
}

export const PERMISSION_ITEMS: Array<[Permission, MessageKey, MessageKey]> = [
  ['default', 'composer.permission.default', 'composer.permission.defaultHint'],
  ['readonly', 'composer.permission.readonly', 'composer.permission.readonlyHint'],
  ['workspace', 'composer.permission.workspace', 'composer.permission.workspaceHint'],
  ['full', 'composer.permission.full', 'composer.permission.fullHint'],
];

export const AGY_MODE_ITEMS: Array<[AgyMode | '', MessageKey, MessageKey]> = [
  ['', 'composer.agyMode.default', 'composer.agyMode.defaultHint'],
  ['accept-edits', 'composer.agyMode.acceptEdits', 'composer.agyMode.acceptEditsHint'],
  ['auto', 'composer.agyMode.auto', 'composer.agyMode.autoHint'],
  ['plan', 'composer.agyMode.plan', 'composer.agyMode.planHint'],
];

export interface ComposerMenusHandle {
  provider: ProviderId;
  isAgy: boolean;
  permission: Permission;
  agyMode: AgyMode | '';
  models: ModelInfo[];
  codexHostModels: ModelInfo[];
  modelsByProvider: Partial<Record<ProviderId, ModelInfo[]>>;
  modelOverride: string;
  effortOverride: string;
  resolvedModelId: string;
  resolvedEffort: string;
  menu: ComposerMenuKind;
  displayModel: string;
  displayEffort: string;
  permissionLabel: string;
  agyModeLabel: string;
  effortOptions: string[];
  setPermission: (value: Permission) => void;
  setAgyMode: (value: AgyMode | '') => void;
  setModelOverride: (value: string) => void;
  setEffortOverride: (value: string) => void;
  applyProviderSelection: (provider: ProviderId, entry: ModelInfo) => void;
  setMenu: (value: ComposerMenuKind) => void;
  toggleMenu: (next: Exclude<ComposerMenuKind, 'none'>) => void;
  selectPermission: (value: Permission) => void;
  selectAgyMode: (value: AgyMode | '') => void;
  selectModel: (entry: ModelInfo) => void;
  resetModel: () => void;
  selectEffort: (value: string) => void;
  resetEffort: () => void;
  closeMenu: () => void;
}

export function useComposerMenus({
  hostId,
  isAgy,
  provider,
  sessionModel,
  sessionEffort,
  configuredModel,
  configuredEffort,
  t,
}: {
  hostId: string | null;
  isAgy: boolean;
  provider?: ProviderId;
  sessionModel?: string | null;
  sessionEffort?: string | null;
  configuredModel?: string | null;
  configuredEffort?: string | null;
  t: (key: MessageKey, vars?: Record<string, string | number>) => string;
}): ComposerMenusHandle {
  const activeProvider: ProviderId = provider ?? (isAgy ? 'agy' : 'codex');
  const activeIsAgy = activeProvider === 'agy';
  const [permission, setPermission] = useState<Permission>('default');
  const [agyMode, setAgyMode] = useState<AgyMode | ''>('');
  const [codexHostModels, setCodexHostModels] = useState<ModelInfo[]>([]);
  const [modelsByProvider, setModelsByProvider] = useState<Partial<Record<ProviderId, ModelInfo[]>>>({});
  const [modelOverride, setModelOverride] = useState('');
  const [effortOverride, setEffortOverride] = useState('');
  const [menu, setMenu] = useState<ComposerMenuKind>('none');
  const prevProviderRef = useRef<ProviderId>(activeProvider);
  const pendingSelectionRef = useRef<{
    provider: ProviderId;
    modelId: string;
    effort: string;
  } | null>(null);

  useEffect(() => {
    if (prevProviderRef.current !== activeProvider) {
      prevProviderRef.current = activeProvider;
      const pending = pendingSelectionRef.current;
      if (pending && pending.provider === activeProvider) {
        pendingSelectionRef.current = null;
        setModelOverride(pending.modelId);
        setEffortOverride(pending.effort);
      } else {
        setModelOverride('');
        setEffortOverride('');
      }
      setMenu('none');
    }
  }, [activeProvider]);

  useEffect(() => {
    if (!hostId) {
      setCodexHostModels([]);
      setModelsByProvider({});
      return;
    }
    let mounted = true;
    void api
      .models(hostId)
      .then((result) => {
        if (!mounted) return;
        setCodexHostModels(result.models);
        setModelsByProvider(result.modelsByProvider ?? {});
      })
      .catch(() => {
        if (!mounted) return;
        setCodexHostModels([]);
        setModelsByProvider({});
      });
    return () => {
      mounted = false;
    };
  }, [hostId]);

  const models = useMemo(
    () => modelsForProvider(activeProvider, codexHostModels, modelsByProvider),
    [activeProvider, codexHostModels, modelsByProvider],
  );
  const resolved = useMemo(
    () =>
      resolveConcreteModel({
        provider: activeProvider,
        modelOverride,
        sessionModel,
        configuredModel,
        hostModels: codexHostModels,
        modelsByProvider,
      }),
    [activeProvider, modelOverride, sessionModel, configuredModel, codexHostModels, modelsByProvider],
  );
  const displayModel = resolved.displayName;
  const resolvedEffort = resolveConcreteEffort({
    matchedModel: resolved.entry,
    effortOverride,
    sessionEffort,
    configuredEffort,
  });
  const displayEffort = effortOverride || sessionEffort || configuredEffort || '';
  const permissionLabel =
    permission === 'full'
      ? t('composer.permission.full')
      : permission === 'workspace'
        ? t('composer.permission.workspace')
        : permission === 'readonly'
          ? t('composer.permission.readonly')
          : t('composer.permission.default');
  const agyModeLabel =
    agyMode === 'accept-edits'
      ? t('composer.agyMode.acceptEdits')
      : agyMode === 'auto'
        ? t('composer.agyMode.auto')
        : agyMode === 'plan'
          ? t('composer.agyMode.plan')
          : t('composer.agyMode.default');
  const baseEfforts = resolved.entry?.supportedReasoningEfforts?.length
    ? resolved.entry.supportedReasoningEfforts
    : ['low', 'medium', 'high', 'max'];
  const effortOptions =
    sessionEffort && !baseEfforts.includes(sessionEffort)
      ? [sessionEffort, ...baseEfforts]
      : baseEfforts;

  return {
    provider: activeProvider,
    isAgy: activeIsAgy,
    permission,
    agyMode,
    models,
    codexHostModels,
    modelsByProvider,
    modelOverride,
    effortOverride,
    resolvedModelId: resolved.id,
    resolvedEffort,
    menu,
    displayModel,
    displayEffort,
    permissionLabel,
    agyModeLabel,
    effortOptions,
    setPermission,
    setAgyMode,
    setModelOverride,
    setEffortOverride,
    applyProviderSelection: (nextProvider, entry) => {
      const nextEffort = entry.defaultReasoningEffort ?? '';
      if (nextProvider !== activeProvider) {
        pendingSelectionRef.current = {
          provider: nextProvider,
          modelId: entry.id,
          effort: nextEffort,
        };
      }
      setModelOverride(entry.id);
      setEffortOverride(nextEffort);
      setMenu('none');
    },
    setMenu,
    toggleMenu: (next) => setMenu((current) => (current === next ? 'none' : next)),
    selectPermission: (value) => {
      setPermission(value);
      setMenu('none');
    },
    selectAgyMode: (value) => {
      setAgyMode(value);
      setMenu('none');
    },
    selectModel: (entry) => {
      setModelOverride(entry.id);
      setEffortOverride(entry.defaultReasoningEffort ?? '');
      setMenu('none');
    },
    resetModel: () => {
      setModelOverride('');
      setEffortOverride('');
      setMenu('none');
    },
    selectEffort: (value) => {
      setEffortOverride(value);
      setMenu('none');
    },
    resetEffort: () => {
      setEffortOverride('');
      setMenu('none');
    },
    closeMenu: () => setMenu('none'),
  };
}

export function ComposerMenuChips({
  disabled,
  menus,
  isCrossAgent = false,
  cliStatus = null,
}: {
  disabled: boolean;
  menus: ComposerMenusHandle;
  isCrossAgent?: boolean;
  cliStatus?: CliModelPickerStatus | null;
}) {
  const { t } = useT();
  const {
    provider,
    isAgy,
    permission,
    permissionLabel,
    agyMode,
    agyModeLabel,
    displayModel,
    displayEffort,
    menu,
    toggleMenu,
  } = menus;
  return (
    <>
      <ComposerModelEffortTrigger
        provider={provider}
        isCrossAgent={isCrossAgent}
        displayModel={displayModel}
        displayEffort={displayEffort}
        cliStatus={cliStatus}
        open={menu === 'modelEffort'}
        disabled={disabled}
        onToggle={() => toggleMenu('modelEffort')}
      />
      {isAgy ? (
        <button
          type="button"
          className={`composer-chip composer-chip--permission${
            agyMode === 'auto' ? ' composer-chip--danger' : ''
          }`}
          data-composer-agy-mode={agyMode || 'default'}
          data-permission-danger={agyMode === 'auto' ? 'true' : undefined}
          title={t('composer.aria.agyMode', { value: agyModeLabel })}
          aria-label={t('composer.aria.agyMode', { value: agyModeLabel })}
          aria-haspopup="menu"
          aria-expanded={menu === 'agyMode'}
          aria-controls="composer-menu-agy-mode"
          disabled={disabled}
          onClick={() => toggleMenu('agyMode')}
        >
          <AgyModeIcon value={agyMode} size={12} />
          <span className="composer-chip-label">{agyModeLabel}</span>
          {agyMode === 'auto' ? <span className="composer-chip__danger-dot" aria-hidden="true" /> : null}
        </button>
      ) : (
        <button
          type="button"
          className={`composer-chip composer-chip--permission${
            permission === 'full' ? ' composer-chip--danger' : ''
          }`}
          data-permission-level={permission}
          data-permission-danger={permission === 'full' ? 'true' : undefined}
          title={t('composer.aria.permissions', { value: permissionLabel })}
          aria-label={t('composer.aria.permissions', { value: permissionLabel })}
          aria-haspopup="menu"
          aria-expanded={menu === 'permission'}
          aria-controls="composer-menu-permission"
          disabled={disabled}
          onClick={() => toggleMenu('permission')}
        >
          <PermissionIcon value={permission} size={12} />
          <span className="composer-chip-label">{permissionLabel}</span>
          {permission === 'full' ? <span className="composer-chip__danger-dot" aria-hidden="true" /> : null}
        </button>
      )}
    </>
  );
}

export function ComposerMenus({
  menus,
  sessionModel,
  sessionEffort,
  providerGroups,
  activeProvider,
  onSelectProviderModel,
  onRefreshCliStatus,
  refreshingCliStatus = false,
}: {
  menus: ComposerMenusHandle;
  sessionModel?: string | null;
  sessionEffort?: string | null;
  providerGroups?: readonly ComposerModelProviderGroup[];
  activeProvider?: ProviderId;
  onSelectProviderModel?: (provider: ProviderId, entry: ModelInfo) => void;
  onRefreshCliStatus?: (provider: ProviderId) => void;
  refreshingCliStatus?: boolean;
}) {
  const { t } = useT();
  const {
    menu,
    permission,
    agyMode,
    models,
    modelOverride,
    effortOverride,
    resolvedModelId,
    effortOptions,
    selectPermission,
    selectAgyMode,
    selectModel,
    resetModel,
    selectEffort,
    resetEffort,
    setModelOverride,
    setEffortOverride,
    closeMenu,
  } = menus;

  useEffect(() => {
    if (menu === 'none' || menu === 'modelEffort') return;
    const dismiss = (event: Event) => {
      if (event.target instanceof Element &&
        event.target.closest('.composer-menu, .composer-chip--permission, .composer-chip--effort-trigger')) return;
      closeMenu();
    };
    window.addEventListener('pointerdown', dismiss);
    window.addEventListener('focusin', dismiss);
    return () => {
      window.removeEventListener('pointerdown', dismiss);
      window.removeEventListener('focusin', dismiss);
    };
  }, [menu, closeMenu]);

  return (
    <>
      {menu === 'agyMode' ? (
        <div
          className="composer-menu composer-menu--permission"
          id="composer-menu-agy-mode"
        >
          {AGY_MODE_ITEMS.map(([value, label, hint]) => (
            <button
              type="button"
              key={value || 'default'}
              className={`composer-menu-item${agyMode === value ? ' is-active' : ''}${
                value === 'auto' ? ' composer-menu-item--danger' : ''
              }`}
              onClick={() => selectAgyMode(value)}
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

      {menu === 'permission' ? (
        <div
          className="composer-menu composer-menu--permission"
          id="composer-menu-permission"
        >
          {PERMISSION_ITEMS.map(([value, label, hint]) => (
            <button
              type="button"
              key={value}
              className={`composer-menu-item${permission === value ? ' is-active' : ''}${
                value === 'full' ? ' composer-menu-item--danger' : ''
              }`}
              onClick={() => selectPermission(value)}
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

      {menu === 'model' ? (
        <div className="composer-menu composer-menu--model" id="composer-menu-model">
          {models.length === 0 ? (
            <div className="composer-menu-empty">{t('composer.menu.noModels')}</div>
          ) : (
            models.map((entry) => (
              <button
                type="button"
                key={entry.id}
                className={`composer-menu-item${modelOverride === entry.id ? ' is-active' : ''}`}
                onClick={() => selectModel(entry)}
              >
                <span>{entry.displayName}</span>
                {entry.description ? (
                  <span className="composer-menu-hint">{entry.description.slice(0, 90)}</span>
                ) : null}
              </button>
            ))
          )}
          {modelOverride ? (
            <button
              type="button"
              className="composer-menu-item"
              onClick={resetModel}
            >
              <span>{t('composer.menu.useSessionModel')}</span>
              <span className="composer-menu-hint">
                {t('composer.menu.backToModel', {
                  name: sessionModel ?? t('composer.menu.appModel'),
                })}
              </span>
            </button>
          ) : null}
        </div>
      ) : null}

      {menu === 'effort' ? (
        <div className="composer-menu composer-menu--effort" id="composer-menu-effort">
          <div className="composer-menu-title">{t('composer.menu.effortTitle')}</div>
          {effortOptions.length === 0 ? (
            <div className="composer-menu-empty">{t('composer.menu.noEfforts')}</div>
          ) : (
            effortOptions.map((value) => (
              <button
                type="button"
                key={value}
                className={`composer-menu-item${
                  (effortOverride || sessionEffort) === value ? ' is-active' : ''
                }`}
                onClick={() => selectEffort(value)}
              >
                <span>{value}</span>
                <span className="composer-menu-hint">
                  {(effortOverride || sessionEffort) === value
                    ? t('composer.menu.currentSetting')
                    : t('composer.menu.useNextTurn')}
                </span>
              </button>
            ))
          )}
          {effortOverride ? (
            <button
              type="button"
              className="composer-menu-item"
              onClick={resetEffort}
            >
              <span>{t('composer.menu.followSession')}</span>
              <span className="composer-menu-hint">
                {t('composer.menu.useEffort', {
                  value: sessionEffort ?? t('composer.menu.appEffort'),
                })}
              </span>
            </button>
          ) : null}
        </div>
      ) : null}

      <ComposerModelEffortPopover
        open={menu === 'modelEffort'}
        models={models}
        providerGroups={providerGroups}
        activeProvider={activeProvider ?? menus.provider}
        modelOverride={modelOverride}
        effortOverride={effortOverride}
        effortOptions={effortOptions}
        sessionModel={sessionModel ?? resolvedModelId}
        sessionEffort={sessionEffort}
        onSelectModel={(entry) => {
          setModelOverride(entry.id);
          setEffortOverride(entry.defaultReasoningEffort ?? '');
        }}
        onSelectProviderModel={onSelectProviderModel}
        onResetModel={() => {
          setModelOverride('');
          setEffortOverride('');
        }}
        onChangeEffort={(value) => setEffortOverride(value)}
        onResetEffort={() => setEffortOverride('')}
        onRefreshCliStatus={onRefreshCliStatus}
        refreshingCliStatus={refreshingCliStatus}
        onClose={closeMenu}
      />
    </>
  );
}
