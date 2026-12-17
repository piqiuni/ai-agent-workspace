import * as React from 'react';
import { useEffect, useMemo, useState } from 'react';
import {
  AppWindow,
  Keyboard,
  RefreshCw,
  RotateCcw,
  Sliders,
} from 'lucide-react';
import {
  api,
  ApiError,
  type Host,
  type LogicalProject,
  type ProviderId,
  type QuickWindowHistoryItem,
  type QuickWindowMode,
  type QuickWindowReopenBehavior,
  type QuickWindowSettings,
} from '../../../lib/api';
import { comboFromKeyboardEvent } from '../../../lib/customShortcuts';
import { desktopBridge, type QuickComposeShortcutStatus } from '../../../lib/desktop';
import { quickWindowDesktop } from '../../../lib/quickWindowDesktop';
import { Spinner } from '../../../components/ui';
import { useT } from '../../../i18n/store';
import '../../../i18n/quickWindowCatalogs';
import { QuickWindowHistorySection } from './QuickWindowHistorySection';

export const DEFAULT_QUICK_WINDOW_SETTINGS: QuickWindowSettings = {
  enabled: true,
  shortcut: 'Ctrl+Shift+Space',
  defaultMode: 'temporary',
  defaultProject: null,
  defaultProvider: 'auto',
  alwaysOnTop: false,
  hideOnBlurWhenUnpinned: true,
  startCompact: true,
  rememberBounds: true,
  reopenBehavior: 'resume-recent',
  autoNewMinutes: 30,
  retentionDays: 14,
};

const HOTKEY_PRESETS = [
  'Ctrl+Shift+Space',
  'Alt+Space',
  'Ctrl+Alt+Space',
  'Ctrl+Shift+K',
] as const;

export interface QuickWindowSettingsPanelProps {
  hosts?: Host[];
  logicalProjects?: LogicalProject[];
  shortcutStatus?: QuickComposeShortcutStatus | null;
  onRefreshGatewayStatus?: () => Promise<void> | void;
  initialSettings?: QuickWindowSettings;
  initialHistory?: QuickWindowHistoryItem[];
  autoLoad?: boolean;
}

function errMsg(error: unknown, fallback: string): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

export function isValidGlobalHotkey(combo: string): boolean {
  const parts = combo
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length < 2) return false;
  const modifiers = new Set(['ctrl', 'control', 'meta', 'super', 'cmd', 'command', 'win', 'alt', 'option', 'shift']);
  let modifierCount = 0;
  let triggerCount = 0;
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (modifiers.has(lower)) {
      modifierCount += 1;
    } else {
      triggerCount += 1;
    }
  }
  return modifierCount > 0 && triggerCount === 1;
}

export type ShortcutStatusKind =
  | 'registered'
  | 'conflict'
  | 'unavailable'
  | 'disabled'
  | 'unknown';

export function shortcutStatusKind(
  status: QuickComposeShortcutStatus | null,
): ShortcutStatusKind {
  if (!status) return 'unknown';
  const state = status.status;
  if (state === 'registered' || state === 'conflict' || state === 'unavailable' || state === 'disabled') {
    return state;
  }
  if (status.registered) return 'registered';
  if (status.error) return 'conflict';
  return 'unknown';
}

export function selectHotkeyDraft(
  settings: QuickWindowSettings,
  combo: string,
): QuickWindowSettings | null {
  if (!isValidGlobalHotkey(combo)) return null;
  return { ...settings, shortcut: combo, enabled: true };
}

export function QuickWindowSettingsPanel({
  hosts = [],
  logicalProjects = [],
  shortcutStatus: initialShortcutStatus = null,
  onRefreshGatewayStatus,
  initialSettings,
  initialHistory,
  autoLoad = true,
}: QuickWindowSettingsPanelProps) {
  const { t } = useT();
  const [draft, setDraft] = useState<QuickWindowSettings>(
    initialSettings ?? DEFAULT_QUICK_WINDOW_SETTINGS,
  );
  const [shortcutStatus, setShortcutStatus] = useState<QuickComposeShortcutStatus | null>(
    initialShortcutStatus,
  );
  const [recording, setRecording] = useState(false);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const persisted = React.useRef(draft);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [checkingStatus, setCheckingStatus] = useState(false);
  const [pendingShortcut, setPendingShortcut] = useState(false);
  const [lastHotkeyError, setLastHotkeyError] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    setShortcutStatus(initialShortcutStatus);
  }, [initialShortcutStatus]);

  useEffect(() => {
    if (!autoLoad || initialSettings) return;
    let active = true;
    setLoading(true);
    setLoadFailed(false);
    setError('');
    void Promise.all([api.quickWindowSettings(), quickWindowDesktop.getState()])
      .then(([res, nativeState]) => {
        if (!active) return;
        persisted.current = res.settings;
        setDraft(res.settings);
        if (desktopBridge.hasNativeShell && !nativeState) setError(t('settings.quickWindow.error.nativeTimeout'));
        if (nativeState?.shortcutStatus) {
          setShortcutStatus(nativeState.shortcutStatus);
        }
        if (nativeState?.lastHotkeyError) {
          setLastHotkeyError(nativeState.lastHotkeyError);
        }
      })
      .catch((cause) => {
        if (!active) return;
        setLoadFailed(true);
        setError(errMsg(cause, t('settings.quickWindow.error.load')));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [autoLoad, initialSettings, t, reload]);

  const workspaceOptions = useMemo(() => {
    const hostNames = new Map(hosts.map((host) => [host.id, host.name]));
    const rows: Array<{
      key: string;
      label: string;
      hostId: string;
      logicalProjectId: string;
      workspaceId: string | null;
      cwd: string | null;
    }> = [];
    for (const project of logicalProjects) {
      for (const ws of project.workspaces) {
        const hostName = hostNames.get(ws.hostId) ?? ws.hostId;
        rows.push({
          key: `${project.id}::${ws.id}`,
          label: `${project.name} · ${ws.cwd} (${hostName})`,
          hostId: ws.hostId,
          logicalProjectId: project.id,
          workspaceId: ws.id,
          cwd: ws.cwd,
        });
      }
      if (project.workspaces.length === 0) {
        rows.push({
          key: `${project.id}::`,
          label: project.name,
          hostId: hosts.find((h) => h.enabled !== false)?.id ?? 'local',
          logicalProjectId: project.id,
          workspaceId: null,
          cwd: null,
        });
      }
    }
    return rows;
  }, [hosts, logicalProjects]);

  const selectedProjectKey = draft.defaultProject
    ? `${draft.defaultProject.logicalProjectId ?? ''}::${draft.defaultProject.workspaceId ?? ''}`
    : '';

  const persistSettings = async (next: QuickWindowSettings, customNotice?: string) => {
    if (next.enabled && !isValidGlobalHotkey(next.shortcut)) {
      setError(t('settings.quickWindow.hotkeyInvalid'));
      return;
    }
    setSaving(true);
    setError('');
    setNotice('');
    const previous = persisted.current;
    try {
      const res = await api.updateQuickWindowSettings(next);
      setDraft(res.settings);
      if (desktopBridge.hasNativeShell) {
        setCheckingStatus(true);
        const status = await quickWindowDesktop.updateShortcut(
          res.settings.shortcut,
          res.settings.enabled,
        );
        setCheckingStatus(false);
        if (!status) {
          setShortcutStatus({
            shortcut: res.settings.shortcut,
            registered: false,
            status: 'unavailable',
            error: t('settings.quickWindow.error.nativeTimeout'),
          });
          setPendingShortcut(true);
          persisted.current = (await api.updateQuickWindowSettings({
            shortcut: previous.shortcut,
            enabled: previous.enabled,
          })).settings;
          setError(t('settings.quickWindow.error.nativeTimeout'));
          return;
        }
        setShortcutStatus(status);
        if (status.registered) setLastHotkeyError('');
        if (res.settings.enabled && !status.registered) {
          setPendingShortcut(true);
          persisted.current = (await api.updateQuickWindowSettings({
            shortcut: previous.shortcut,
            enabled: previous.enabled,
          })).settings;
          setError(
            shortcutStatusKind(status) === 'conflict'
              ? t('settings.quickWindow.error.hotkeyConflict')
              : t('settings.quickWindow.error.hotkeyUnavailable'),
          );
          void onRefreshGatewayStatus?.();
          return;
        }
        const pinned = await quickWindowDesktop.setPinned(res.settings.alwaysOnTop);
        const behavior = await quickWindowDesktop.setBehavior({
          hideOnBlurWhenUnpinned: res.settings.hideOnBlurWhenUnpinned,
          rememberBounds: res.settings.rememberBounds,
          startCompact: res.settings.startCompact,
        });
        if (pinned === null || !behavior) {
          setError(t('settings.quickWindow.error.nativeBehavior'));
          persisted.current = res.settings;
          setPendingShortcut(false);
          void onRefreshGatewayStatus?.();
          return;
        }
        void onRefreshGatewayStatus?.();
      }
      persisted.current = res.settings;
      setPendingShortcut(false);
      setNotice(customNotice ?? t('settings.quickWindow.savedNotice'));
    } catch (cause) {
      setError(errMsg(cause, t('settings.quickWindow.error.save')));
    } finally {
      setSaving(false);
      setCheckingStatus(false);
    }
  };

  const selectHotkey = (combo: string) => {
    const next = selectHotkeyDraft(draft, combo);
    if (!next) {
      setError(t('settings.quickWindow.hotkeyInvalid'));
      return;
    }
    setDraft(next);
    setPendingShortcut(true);
    setError('');
    setNotice(t('settings.quickWindow.hotkeyPendingNotice', { shortcut: combo }));
    setRecording(false);
  };

  const applySelectedHotkey = () => {
    if (!draft.enabled) {
      setError(t('settings.quickWindow.statusDisabled'));
      return;
    }
    void persistSettings(draft);
  };

  const checkNativeStatus = async () => {
    if (!desktopBridge.hasNativeShell) return;
    setCheckingStatus(true);
    setError('');
    try {
      const state = await quickWindowDesktop.getState();
      if (!state) {
        setError(t('settings.quickWindow.error.nativeTimeout'));
        return;
      }
      setShortcutStatus(state.shortcutStatus);
      setLastHotkeyError(state.lastHotkeyError ?? '');
      if (state.lastHotkeyError) {
        setError(
          t('settings.quickWindow.error.summonFailed', {
            error: state.lastHotkeyError,
          }),
        );
      }
    } finally {
      setCheckingStatus(false);
    }
  };

  const handleHotkeyKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (!recording) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') {
      setRecording(false);
      return;
    }
    const combo = comboFromKeyboardEvent(event);
    if (!combo) return;
    selectHotkey(combo);
  };

  const handleResetBounds = async () => {
    setError('');
    setNotice('');
    const ok = await quickWindowDesktop.resetBounds();
    if (ok) {
      setNotice(t('settings.quickWindow.boundsResetNotice'));
    } else {
      setError(t('settings.quickWindow.error.nativeTimeout'));
    }
  };

  const enabledHosts = hosts.filter((host) => host.enabled !== false);
  const statusKind = shortcutStatusKind(shortcutStatus);
  const statusMatchesDraft =
    shortcutStatus?.shortcut.trim().toLowerCase() === draft.shortcut.trim().toLowerCase();
  const statusLabel = !draft.enabled
    ? t('settings.quickWindow.statusDisabled')
    : !desktopBridge.hasNativeShell
      ? t('settings.quickWindow.statusBrowserOnly')
      : pendingShortcut
        ? t('settings.quickWindow.statusPending', { shortcut: draft.shortcut })
        : statusKind === 'registered' && statusMatchesDraft
          ? t('settings.quickWindow.statusRegistered', {
              shortcut: shortcutStatus?.shortcut ?? draft.shortcut,
            })
          : statusKind === 'conflict'
            ? t('settings.quickWindow.statusConflict', {
                error: shortcutStatus?.error ?? '',
              })
            : statusKind === 'unavailable'
              ? t('settings.quickWindow.statusUnavailable', {
                  error: shortcutStatus?.error ?? '',
                })
              : statusKind === 'registered' && !statusMatchesDraft
                ? t('settings.quickWindow.statusMismatch', {
                    shortcut: shortcutStatus?.shortcut ?? '',
                  })
                : statusKind === 'disabled'
                  ? t('settings.quickWindow.statusDisabled')
                  : t('settings.quickWindow.statusUnknown');
  const statusTone = !draft.enabled
    ? 'muted'
    : statusKind === 'registered' && statusMatchesDraft && !pendingShortcut
      ? 'ok'
      : statusKind === 'conflict' ||
          statusKind === 'unavailable' ||
          (desktopBridge.hasNativeShell && !shortcutStatus)
        ? 'warn'
        : 'muted';

  return (
    <div className="qw-settings-stack">
      {loadFailed && (
        <button type="button" className="button button--small" onClick={() => setReload((value) => value + 1)}>
          <RefreshCw size={14} />{t('common.contextMenu.refreshView')}
        </button>
      )}
      <fieldset disabled={loading || saving || checkingStatus || loadFailed} className="qw-settings-controls">
      <section
        className="settings-section qw-settings-card"
        data-settings-section="quick-window-hotkey"
      >
        <div className="settings-section-head">
          <Keyboard size={14} aria-hidden="true" />
          <h3 className="settings-section-title">{t('settings.quickWindow.section.hotkey')}</h3>
          {loading ? <Spinner size={12} /> : null}
        </div>

        <label className="qw-toggle-row">
          <input
            type="checkbox"
            checked={draft.enabled}
            onChange={(event) => {
              const next = { ...draft, enabled: event.target.checked };
              setDraft(next);
              void persistSettings(next);
            }}
          />
          <div>
            <div className="qw-toggle-row__title">{t('settings.quickWindow.enabled')}</div>
            <div className="qw-toggle-row__hint">{t('settings.quickWindow.enabledHint')}</div>
          </div>
        </label>

        <div className="qw-hotkey-row">
          <label className="qw-field qw-hotkey-row__input">
            <span>{t('settings.quickWindow.hotkeyLabel')}</span>
            <input
              type="text"
              ref={inputRef}
              readOnly
              value={recording ? t('settings.quickWindow.hotkeyPress') : draft.shortcut}
              aria-label={t('settings.quickWindow.hotkeyLabel')}
              data-qw-hotkey-input="true"
              onKeyDown={handleHotkeyKeyDown}
              onBlur={() => setRecording(false)}
            />
          </label>
          <button
            type="button"
            className={`button button--small ${recording ? 'button--accent' : 'button--ghost'}`}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              setError('');
              if (!recording) inputRef.current?.focus();
              setRecording((prev) => !prev);
            }}
          >
            <AppWindow size={12} aria-hidden="true" />
            {recording
              ? t('settings.quickWindow.hotkeyRecording')
              : t('settings.quickWindow.hotkeyRecord')}
          </button>
        </div>

        <div className="qw-presets-row">
          <span className="qw-presets-label">{t('settings.quickWindow.presets')}</span>
          {HOTKEY_PRESETS.map((preset) => (
            <button
              key={preset}
              type="button"
              className={`button button--small ${
                draft.shortcut === preset && !pendingShortcut
                  ? 'button--accent'
                  : draft.shortcut === preset
                    ? 'button--accent qw-hotkey-preset--pending'
                    : 'button--ghost'
              }`}
              aria-pressed={draft.shortcut === preset}
              onClick={() => selectHotkey(preset)}
            >
              {preset}
            </button>
          ))}
        </div>

        <div className="qw-hotkey-actions">
          <button
            type="button"
            className="button button--small button--accent"
            data-qw-hotkey-apply="true"
            disabled={
              saving ||
              checkingStatus ||
              !desktopBridge.hasNativeShell ||
              !draft.enabled
            }
            onClick={applySelectedHotkey}
          >
            {saving || checkingStatus ? (
              <Spinner size={12} />
            ) : (
              <Keyboard size={12} aria-hidden="true" />
            )}
            <span>{t('settings.quickWindow.applyHotkey')}</span>
          </button>
          <button
            type="button"
            className="button button--small button--ghost"
            disabled={!desktopBridge.hasNativeShell || checkingStatus}
            onClick={() => void checkNativeStatus()}
          >
            {checkingStatus ? (
              <Spinner size={12} />
            ) : (
              <RefreshCw size={12} aria-hidden="true" />
            )}
            <span>{t('settings.quickWindow.checkStatus')}</span>
          </button>
          {(statusKind === 'conflict' || statusKind === 'unavailable') && (
            <button
              type="button"
              className="button button--small button--ghost"
              onClick={() => selectHotkey('Ctrl+Shift+Space')}
            >
              <RotateCcw size={12} aria-hidden="true" />
              <span>{t('settings.quickWindow.restoreDefaultHotkey')}</span>
            </button>
          )}
        </div>

        <div
          className={`qw-hotkey-status ${
            statusTone === 'ok'
              ? 'qw-hotkey-status--ok'
              : statusTone === 'warn'
                ? 'qw-hotkey-status--warn'
                : 'qw-hotkey-status--muted'
          }`}
          role="status"
          data-qw-hotkey-status={statusKind}
        >
          {statusLabel}
        </div>
        {(statusKind === 'conflict' || statusKind === 'unavailable') && (
          <p className="qw-hotkey-hint">
            {t('settings.quickWindow.hotkeyConflictHint')}
          </p>
        )}
        {lastHotkeyError ? (
          <p className="qw-hotkey-hint qw-hotkey-hint--warn" role="alert">
            {t('settings.quickWindow.error.summonFailed', { error: lastHotkeyError })}
          </p>
        ) : null}
        {error ? <div className="git-wt-error qw-full-span" role="alert">{error}</div> : null}
        {notice ? <div className="git-wt-notice qw-full-span" role="status">{notice}</div> : null}
      </section>

      <section
        className="settings-section qw-settings-card"
        data-settings-section="quick-window-behavior"
      >
        <div className="settings-section-head">
          <Sliders size={14} aria-hidden="true" />
          <h3 className="settings-section-title">{t('settings.quickWindow.section.behavior')}</h3>
        </div>

        <form
          className="qw-form-grid"
          onSubmit={(event) => {
            event.preventDefault();
            void persistSettings(draft);
          }}
        >
          <label className="qw-field">
            <span>{t('settings.quickWindow.defaultMode')}</span>
            <select
              value={draft.defaultMode}
              onChange={(event) =>
                setDraft((prev) => ({
                  ...prev,
                  defaultMode: event.target.value as QuickWindowMode,
                }))
              }
            >
              <option value="temporary">{t('settings.quickWindow.modeTemporary')}</option>
              <option value="project">{t('settings.quickWindow.modeProject')}</option>
            </select>
          </label>

          <label className="qw-field">
            <span>{t('settings.quickWindow.defaultProvider')}</span>
            <select
              value={draft.defaultProvider}
              onChange={(event) =>
                setDraft((prev) => ({
                  ...prev,
                  defaultProvider: event.target.value as 'auto' | ProviderId,
                }))
              }
            >
              <option value="auto">{t('settings.quickWindow.providerAuto')}</option>
              <option value="codex">Codex</option>
              <option value="agy">AGY</option>
              <option value="claude-code">Claude Code</option>
            </select>
          </label>

          <label className="qw-field">
            <span>{t('settings.quickWindow.defaultHost')}</span>
            <select
              value={draft.defaultProject?.hostId ?? ''}
              onChange={(event) => {
                const hostId = event.target.value;
                setDraft((prev) => ({
                  ...prev,
                  defaultProject: hostId
                    ? {
                        hostId,
                        logicalProjectId: prev.defaultProject?.logicalProjectId ?? null,
                        workspaceId: prev.defaultProject?.workspaceId ?? null,
                        cwd: prev.defaultProject?.cwd ?? null,
                      }
                    : null,
                }));
              }}
            >
              <option value="">{t('settings.quickWindow.defaultHostLocal')}</option>
              {enabledHosts.map((host) => (
                <option key={host.id} value={host.id}>
                  {host.name}
                </option>
              ))}
            </select>
          </label>

          <label className="qw-field">
            <span>{t('settings.quickWindow.defaultProject')}</span>
            <select
              value={selectedProjectKey}
              onChange={(event) => {
                const chosen = workspaceOptions.find((opt) => opt.key === event.target.value);
                setDraft((prev) => ({
                  ...prev,
                  defaultProject: chosen
                    ? {
                        hostId: chosen.hostId,
                        logicalProjectId: chosen.logicalProjectId,
                        workspaceId: chosen.workspaceId,
                        cwd: chosen.cwd,
                      }
                    : null,
                }));
              }}
            >
              <option value="">{t('settings.quickWindow.defaultProjectNone')}</option>
              {workspaceOptions.map((opt) => (
                <option key={opt.key} value={opt.key}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>

          <label className="qw-field">
            <span>{t('settings.quickWindow.reopenBehavior')}</span>
            <select
              value={draft.reopenBehavior}
              onChange={(event) =>
                setDraft((prev) => ({
                  ...prev,
                  reopenBehavior: event.target.value as QuickWindowReopenBehavior,
                }))
              }
            >
              <option value="resume-recent">{t('settings.quickWindow.reopenResume')}</option>
              <option value="new-session">{t('settings.quickWindow.reopenNew')}</option>
            </select>
          </label>

          <label className="qw-field">
            <span>{t('settings.quickWindow.autoNewMinutes')}</span>
            <input
              type="number"
              min={0}
              max={10080}
              value={draft.autoNewMinutes}
              onChange={(event) =>
                setDraft((prev) => ({
                  ...prev,
                  autoNewMinutes: Math.max(0, Number(event.target.value) || 0),
                }))
              }
            />
          </label>

          <label className="qw-field">
            <span>{t('settings.quickWindow.retentionDays')}</span>
            <input
              type="number"
              min={0}
              max={365}
              value={draft.retentionDays}
              onChange={(event) =>
                setDraft((prev) => ({
                  ...prev,
                  retentionDays: Math.max(0, Number(event.target.value) || 0),
                }))
              }
            />
          </label>

          <div className="qw-checkbox-col">
            <label className="qw-check-item">
              <input
                type="checkbox"
                checked={draft.alwaysOnTop}
                onChange={(event) =>
                  setDraft((prev) => ({ ...prev, alwaysOnTop: event.target.checked }))
                }
              />
              <span>{t('settings.quickWindow.alwaysOnTop')}</span>
            </label>
            <label className="qw-check-item">
              <input
                type="checkbox"
                checked={draft.hideOnBlurWhenUnpinned}
                onChange={(event) =>
                  setDraft((prev) => ({
                    ...prev,
                    hideOnBlurWhenUnpinned: event.target.checked,
                  }))
                }
              />
              <span>{t('settings.quickWindow.hideOnBlur')}</span>
            </label>
            <label className="qw-check-item">
              <input
                type="checkbox"
                checked={draft.startCompact}
                onChange={(event) =>
                  setDraft((prev) => ({ ...prev, startCompact: event.target.checked }))
                }
              />
              <span>{t('settings.quickWindow.startCompact')}</span>
            </label>
            <label className="qw-check-item">
              <input
                type="checkbox"
                checked={draft.rememberBounds}
                onChange={(event) =>
                  setDraft((prev) => ({ ...prev, rememberBounds: event.target.checked }))
                }
              />
              <span>{t('settings.quickWindow.rememberBounds')}</span>
            </label>
          </div>

          <div className="qw-actions-row qw-full-span">
            <button
              type="button"
              className="button button--small button--ghost"
              disabled={!desktopBridge.hasNativeShell}
              onClick={() => void handleResetBounds()}
            >
              <RotateCcw size={12} aria-hidden="true" />
              {t('settings.quickWindow.resetBounds')}
            </button>
            <button
              type="submit"
              className="button button--small button--accent"
              disabled={saving}
              data-qw-save-btn="true"
            >
              {saving ? <Spinner size={12} /> : null}
              <span>{t('common.action.save')}</span>
            </button>
          </div>
        </form>
      </section>
      </fieldset>

      <QuickWindowHistorySection
        hosts={hosts}
        logicalProjects={logicalProjects}
        initialHistory={initialHistory}
        autoLoad={autoLoad}
      />
    </div>
  );
}
