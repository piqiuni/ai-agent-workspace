import * as React from 'react';
import { useEffect, useMemo, useState } from 'react';
import { AppWindow, Keyboard, RotateCcw, Sliders } from 'lucide-react';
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
  return parts.some((part) => part === 'Ctrl' || part === 'Alt' || part === 'Shift');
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
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    setShortcutStatus(initialShortcutStatus);
  }, [initialShortcutStatus]);

  useEffect(() => {
    if (!autoLoad || initialSettings) return;
    let active = true;
    setLoading(true);
    void Promise.all([api.quickWindowSettings(), quickWindowDesktop.getState()])
      .then(([res, nativeState]) => {
        if (!active) return;
        setDraft(res.settings);
        if (nativeState?.shortcutStatus) {
          setShortcutStatus(nativeState.shortcutStatus);
        }
      })
      .catch((cause) => {
        if (active) setError(errMsg(cause, t('settings.quickWindow.error.load')));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [autoLoad, initialSettings, t]);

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
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const res = await api.updateQuickWindowSettings(next);
      setDraft(res.settings);
      if (desktopBridge.hasNativeShell) {
        const status = await quickWindowDesktop.updateShortcut(
          res.settings.shortcut,
          res.settings.enabled,
        );
        if (status) setShortcutStatus(status);
        await quickWindowDesktop.setPinned(res.settings.alwaysOnTop);
        await quickWindowDesktop.setBehavior({
          hideOnBlurWhenUnpinned: res.settings.hideOnBlurWhenUnpinned,
          rememberBounds: res.settings.rememberBounds,
          startCompact: res.settings.startCompact,
        });
        await onRefreshGatewayStatus?.();
      }
      setNotice(customNotice ?? t('settings.quickWindow.savedNotice'));
    } catch (cause) {
      setError(errMsg(cause, t('settings.quickWindow.error.save')));
    } finally {
      setSaving(false);
    }
  };

  const applyHotkey = (combo: string) => {
    if (!isValidGlobalHotkey(combo)) {
      setError(t('settings.quickWindow.hotkeyInvalid'));
      return;
    }
    const next = { ...draft, shortcut: combo, enabled: true };
    setDraft(next);
    setRecording(false);
    void persistSettings(next);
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
    applyHotkey(combo);
  };

  const handleResetBounds = async () => {
    setError('');
    setNotice('');
    const ok = await quickWindowDesktop.resetBounds();
    if (ok) {
      setNotice(t('settings.quickWindow.boundsResetNotice'));
    }
  };

  const enabledHosts = hosts.filter((host) => host.enabled !== false);

  return (
    <div className="qw-settings-stack">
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
            onClick={() => {
              setError('');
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
                draft.shortcut === preset ? 'button--accent' : 'button--ghost'
              }`}
              onClick={() => applyHotkey(preset)}
            >
              {preset}
            </button>
          ))}
        </div>

        <div
          className={`qw-hotkey-status ${
            !draft.enabled
              ? 'qw-hotkey-status--muted'
              : shortcutStatus?.registered
                ? 'qw-hotkey-status--ok'
                : shortcutStatus?.error
                  ? 'qw-hotkey-status--warn'
                  : 'qw-hotkey-status--muted'
          }`}
          role="status"
        >
          {!draft.enabled
            ? t('settings.quickWindow.statusDisabled')
            : shortcutStatus?.registered
              ? t('settings.quickWindow.statusRegistered', { shortcut: shortcutStatus.shortcut })
              : shortcutStatus?.error
                ? t('settings.quickWindow.statusConflict', { error: shortcutStatus.error })
                : t('settings.quickWindow.statusBrowserOnly')}
        </div>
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

          {error ? (
            <div className="git-wt-error qw-full-span" role="alert">
              {error}
            </div>
          ) : null}
          {notice ? (
            <div className="git-wt-notice qw-full-span" role="status">
              {notice}
            </div>
          ) : null}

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

      <QuickWindowHistorySection
        hosts={hosts}
        logicalProjects={logicalProjects}
        initialHistory={initialHistory}
        autoLoad={autoLoad}
      />
    </div>
  );
}
