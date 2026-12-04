import * as React from 'react';
import { useEffect, useState } from 'react';
import { ChevronUp, Shield } from 'lucide-react';
import { api, type ModelInfo } from '../../lib/api';
import { useT } from '../../i18n/store';
import type { MessageKey } from '../../i18n/types';

export type Permission = 'default' | 'readonly' | 'workspace' | 'full';
export type ComposerMenuKind = 'none' | 'permission' | 'model' | 'effort';

export const PERMISSION_ITEMS: Array<[Permission, MessageKey, MessageKey]> = [
  ['default', 'composer.permission.default', 'composer.permission.defaultHint'],
  ['readonly', 'composer.permission.readonly', 'composer.permission.readonlyHint'],
  ['workspace', 'composer.permission.workspace', 'composer.permission.workspaceHint'],
  ['full', 'composer.permission.full', 'composer.permission.fullHint'],
];

export interface ComposerMenusHandle {
  permission: Permission;
  models: ModelInfo[];
  modelOverride: string;
  effortOverride: string;
  menu: ComposerMenuKind;
  displayModel: string;
  displayEffort: string;
  permissionLabel: string;
  effortOptions: string[];
  setPermission: (value: Permission) => void;
  setModelOverride: (value: string) => void;
  setEffortOverride: (value: string) => void;
  setMenu: (value: ComposerMenuKind) => void;
  toggleMenu: (next: Exclude<ComposerMenuKind, 'none'>) => void;
  selectPermission: (value: Permission) => void;
  selectModel: (entry: ModelInfo) => void;
  resetModel: () => void;
  selectEffort: (value: string) => void;
  resetEffort: () => void;
  closeMenu: () => void;
}

export function useComposerMenus({
  hostId,
  isAgy,
  sessionModel,
  sessionEffort,
  t,
}: {
  hostId: string | null;
  isAgy: boolean;
  sessionModel?: string | null;
  sessionEffort?: string | null;
  t: (key: MessageKey, vars?: Record<string, string | number>) => string;
}): ComposerMenusHandle {
  const [permission, setPermission] = useState<Permission>('default');
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [modelOverride, setModelOverride] = useState('');
  const [effortOverride, setEffortOverride] = useState('');
  const [menu, setMenu] = useState<ComposerMenuKind>('none');

  useEffect(() => {
    if (!hostId || isAgy) return;
    void api
      .models(hostId)
      .then((result) => {
        setModels(result.models);
      })
      .catch(() => setModels([]));
  }, [hostId]);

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
  const baseEfforts = matchedModel?.supportedReasoningEfforts?.length
    ? matchedModel.supportedReasoningEfforts
    : sessionModel
      ? ['low', 'medium', 'high', 'xhigh', 'max']
      : [];
  const effortOptions =
    sessionEffort && !baseEfforts.includes(sessionEffort)
      ? [sessionEffort, ...baseEfforts]
      : baseEfforts;

  return {
    permission,
    models,
    modelOverride,
    effortOverride,
    menu,
    displayModel,
    displayEffort,
    permissionLabel,
    effortOptions,
    setPermission,
    setModelOverride,
    setEffortOverride,
    setMenu,
    toggleMenu: (next) => setMenu((current) => (current === next ? 'none' : next)),
    selectPermission: (value) => {
      setPermission(value);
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
  const { permission, permissionLabel, displayModel, displayEffort, menu, toggleMenu } = menus;
  return (
    <>
      <button
        type="button"
        className={`composer-chip composer-chip--permission${
          permission === 'full' ? ' composer-chip--danger' : ''
        }`}
        title={t('composer.title.permissions')}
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
      <button
        type="button"
        className="composer-chip composer-chip--model"
        title={t('composer.title.model')}
        aria-haspopup="menu"
        aria-expanded={menu === 'model'}
        aria-controls="composer-menu-model"
        disabled={disabled}
        onClick={() => toggleMenu('model')}
      >
        <span className="composer-chip-label">{displayModel.slice(0, 26)}</span>
        <ChevronUp size={12} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="composer-chip composer-chip--effort"
        title={t('composer.title.effort')}
        aria-haspopup="menu"
        aria-expanded={menu === 'effort'}
        aria-controls="composer-menu-effort"
        disabled={disabled}
        onClick={() => toggleMenu('effort')}
      >
        <span className="composer-chip-effort-key">{t('composer.display.effortKey')}</span>
        <span className="composer-chip-effort">
          {displayEffort || t('composer.display.effortDefault')}
        </span>
        <ChevronUp size={12} aria-hidden="true" />
      </button>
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
    models,
    modelOverride,
    effortOverride,
    effortOptions,
    selectPermission,
    selectModel,
    resetModel,
    selectEffort,
    resetEffort,
  } = menus;

  return (
    <>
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
    </>
  );
}
