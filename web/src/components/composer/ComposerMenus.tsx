import * as React from 'react';
import { useEffect, useRef, useState } from 'react';
import { Shield } from 'lucide-react';
import { api, type AgyMode, type ModelInfo, type ProviderId } from '../../lib/api';
import { useT } from '../../i18n/store';
import type { MessageKey } from '../../i18n/types';
import {
  ComposerModelEffortPopover,
  ComposerModelEffortTrigger,
} from '../ComposerModelEffortPopover';

export type Permission = 'default' | 'readonly' | 'workspace' | 'full';
export type ComposerMenuKind = 'none' | 'permission' | 'agyMode' | 'model' | 'effort' | 'modelEffort';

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

const AGY_COMPOSER_MODELS: ModelInfo[] = [
  {
    id: 'claude-opus-4-6',
    displayName: 'claude-opus-4-6',
    description: null,
    isDefault: false,
    defaultReasoningEffort: 'high',
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  {
    id: 'claude-sonnet-4-6',
    displayName: 'claude-sonnet-4-6',
    description: null,
    isDefault: false,
    defaultReasoningEffort: 'medium',
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  {
    id: 'gemini-2.5-pro',
    displayName: 'gemini-2.5-pro',
    description: null,
    isDefault: false,
    defaultReasoningEffort: 'medium',
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  {
    id: 'gpt-5',
    displayName: 'gpt-5',
    description: null,
    isDefault: false,
    defaultReasoningEffort: 'medium',
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
];

const CLAUDE_COMPOSER_MODELS: ModelInfo[] = [
  {
    id: 'claude-sonnet-4-6',
    displayName: 'claude-sonnet-4-6',
    description: null,
    isDefault: true,
    defaultReasoningEffort: 'medium',
    supportedReasoningEfforts: ['low', 'medium', 'high', 'max'],
  },
  {
    id: 'claude-opus-4-6',
    displayName: 'claude-opus-4-6',
    description: null,
    isDefault: false,
    defaultReasoningEffort: 'high',
    supportedReasoningEfforts: ['low', 'medium', 'high', 'max'],
  },
  {
    id: 'claude-haiku-4-5',
    displayName: 'claude-haiku-4-5',
    description: null,
    isDefault: false,
    defaultReasoningEffort: 'medium',
    supportedReasoningEfforts: ['low', 'medium', 'high', 'max'],
  },
];

export interface ComposerMenusHandle {
  isAgy: boolean;
  permission: Permission;
  agyMode: AgyMode | '';
  models: ModelInfo[];
  modelOverride: string;
  effortOverride: string;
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
  t,
}: {
  hostId: string | null;
  isAgy: boolean;
  provider?: ProviderId;
  sessionModel?: string | null;
  sessionEffort?: string | null;
  t: (key: MessageKey, vars?: Record<string, string | number>) => string;
}): ComposerMenusHandle {
  const activeProvider: ProviderId = provider ?? (isAgy ? 'agy' : 'codex');
  const activeIsAgy = activeProvider === 'agy';
  const [permission, setPermission] = useState<Permission>('default');
  const [agyMode, setAgyMode] = useState<AgyMode | ''>('');
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [modelOverride, setModelOverride] = useState('');
  const [effortOverride, setEffortOverride] = useState('');
  const [menu, setMenu] = useState<ComposerMenuKind>('none');
  const prevProviderRef = useRef<ProviderId>(activeProvider);

  useEffect(() => {
    if (prevProviderRef.current !== activeProvider) {
      prevProviderRef.current = activeProvider;
      setModelOverride('');
      setEffortOverride('');
      setMenu('none');
    }
  }, [activeProvider]);

  useEffect(() => {
    if (activeProvider === 'agy') {
      setModels(AGY_COMPOSER_MODELS);
      return;
    }
    if (activeProvider === 'claude-code') {
      setModels(CLAUDE_COMPOSER_MODELS);
      return;
    }
    if (!hostId) return;
    let mounted = true;
    void api
      .models(hostId)
      .then((result) => {
        if (mounted) setModels(result.models);
      })
      .catch(() => {
        if (mounted) setModels([]);
      });
    return () => {
      mounted = false;
    };
  }, [hostId, activeProvider]);

  const matchedModel =
    models.find((entry) => entry.id === modelOverride) ??
    models.find((entry) => entry.id === sessionModel || entry.displayName === sessionModel);
  const displayModel = modelOverride
    ? matchedModel?.displayName ?? modelOverride
    : sessionModel ?? matchedModel?.displayName ?? t('composer.display.model');
  const displayEffort = effortOverride || sessionEffort || '';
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
  const baseEfforts = matchedModel?.supportedReasoningEfforts?.length
    ? matchedModel.supportedReasoningEfforts
    : sessionModel || activeProvider !== 'codex'
      ? ['low', 'medium', 'high', 'xhigh', 'max']
      : [];
  const effortOptions =
    sessionEffort && !baseEfforts.includes(sessionEffort)
      ? [sessionEffort, ...baseEfforts]
      : baseEfforts;

  return {
    isAgy: activeIsAgy,
    permission,
    agyMode,
    models,
    modelOverride,
    effortOverride,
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
}: {
  disabled: boolean;
  menus: ComposerMenusHandle;
}) {
  const { t } = useT();
  const {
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
        displayModel={displayModel}
        displayEffort={displayEffort}
        open={menu === 'modelEffort'}
        disabled={disabled}
        onToggle={() => toggleMenu('modelEffort')}
      />
      {isAgy ? (
        <button
          type="button"
          className="composer-chip composer-chip--permission"
          data-composer-agy-mode={agyMode || 'default'}
          title={t('composer.aria.agyMode', { value: agyModeLabel })}
          aria-label={t('composer.aria.agyMode', { value: agyModeLabel })}
          aria-haspopup="menu"
          aria-expanded={menu === 'agyMode'}
          aria-controls="composer-menu-agy-mode"
          disabled={disabled}
          onClick={() => toggleMenu('agyMode')}
        >
          <Shield size={12} aria-hidden="true" />
          <span className="composer-chip-label">{agyModeLabel}</span>
        </button>
      ) : (
        <button
          type="button"
          className={`composer-chip composer-chip--permission${
            permission === 'full' ? ' composer-chip--danger' : ''
          }`}
          title={t('composer.aria.permissions', { value: permissionLabel })}
          aria-label={t('composer.aria.permissions', { value: permissionLabel })}
          aria-haspopup="menu"
          aria-expanded={menu === 'permission'}
          aria-controls="composer-menu-permission"
          disabled={disabled}
          onClick={() => toggleMenu('permission')}
        >
          <Shield size={12} aria-hidden="true" />
          <span className="composer-chip-label">{permissionLabel}</span>
        </button>
      )}
    </>
  );
}

export function ComposerMenus({
  menus,
  sessionModel,
  sessionEffort,
}: {
  menus: ComposerMenusHandle;
  sessionModel?: string | null;
  sessionEffort?: string | null;
}) {
  const { t } = useT();
  const {
    menu,
    permission,
    agyMode,
    models,
    modelOverride,
    effortOverride,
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
        event.target.closest('.composer-menu, .composer-chip--permission')) return;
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
              className={`composer-menu-item${agyMode === value ? ' is-active' : ''}`}
              onClick={() => selectAgyMode(value)}
            >
              <span>{t(label)}</span>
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
              className={`composer-menu-item${permission === value ? ' is-active' : ''}`}
              onClick={() => selectPermission(value)}
            >
              <span>{t(label)}</span>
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
        modelOverride={modelOverride}
        effortOverride={effortOverride}
        effortOptions={effortOptions}
        sessionModel={sessionModel}
        sessionEffort={sessionEffort}
        onSelectModel={(entry) => {
          setModelOverride(entry.id);
          setEffortOverride(entry.defaultReasoningEffort ?? '');
        }}
        onResetModel={() => {
          setModelOverride('');
          setEffortOverride('');
        }}
        onChangeEffort={(value) => setEffortOverride(value)}
        onResetEffort={() => setEffortOverride('')}
        onClose={closeMenu}
      />
    </>
  );
}
