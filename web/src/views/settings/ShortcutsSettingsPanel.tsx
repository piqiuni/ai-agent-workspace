import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Keyboard, RotateCcw, Search, X } from 'lucide-react';
import {
  applyShortcutPreset,
  isApplePlatform,
  loadShortcutPrefs,
  setSendKeyMode,
  subscribeShortcutPrefs,
  type SendKeyMode,
  type ShortcutPrefs,
  type ShortcutPreset,
} from '../../lib/shortcuts';
import {
  SHORTCUT_CATEGORIES,
  SHORTCUT_DEFINITIONS,
  comboFromKeyboardEvent,
  findShortcutConflict,
  formatComboForDisplay,
  getEffectiveShortcutCombo,
  isShortcutCustomized,
  loadCustomShortcuts,
  resetAllCustomShortcuts,
  resetCustomShortcut,
  setCustomShortcut,
  subscribeCustomShortcuts,
  type CustomShortcutId,
  type CustomShortcutMap,
  type ShortcutDefinition,
} from '../../lib/customShortcuts';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';

interface PendingConflict {
  targetId: CustomShortcutId;
  combo: string;
  conflictWith: ShortcutDefinition;
}

export function ShortcutsSettingsPanel({
  initialQuery = '',
}: {
  initialQuery?: string;
} = {}) {
  const { t } = useT();
  const isMac = isApplePlatform();
  const [prefs, setPrefs] = useState<ShortcutPrefs>(() => loadShortcutPrefs());
  const [overrides, setOverrides] = useState<CustomShortcutMap>(() => loadCustomShortcuts());
  const [query, setQuery] = useState(initialQuery);
  const [recordingId, setRecordingId] = useState<CustomShortcutId | null>(null);
  const [conflict, setConflict] = useState<PendingConflict | null>(null);

  useEffect(() => subscribeShortcutPrefs(setPrefs), []);
  useEffect(() => subscribeCustomShortcuts(setOverrides), []);

  useEffect(() => {
    if (!recordingId || typeof window === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();

      if (
        event.key === 'Escape' &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !event.shiftKey
      ) {
        setRecordingId(null);
        setConflict(null);
        return;
      }

      const combo = comboFromKeyboardEvent(event);
      if (!combo) return;

      const hit = findShortcutConflict(recordingId, combo, overrides, prefs.preset);
      if (hit) {
        setConflict({ targetId: recordingId, combo, conflictWith: hit });
        setRecordingId(null);
        return;
      }

      setOverrides(setCustomShortcut(recordingId, combo, undefined, prefs.preset));
      setRecordingId(null);
      setConflict(null);
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [recordingId, overrides, prefs.preset]);

  const customizedCount = useMemo(
    () =>
      SHORTCUT_DEFINITIONS.filter((def) =>
        isShortcutCustomized(def.id, overrides, prefs.preset),
      ).length,
    [overrides, prefs.preset],
  );

  const grouped = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return SHORTCUT_CATEGORIES.map((category) => {
      const items = SHORTCUT_DEFINITIONS.filter((def) => {
        if (def.category !== category.id) return false;
        if (!needle) return true;
        const label = t(def.labelKey).toLowerCase();
        const desc = t(def.descKey).toLowerCase();
        const combo = getEffectiveShortcutCombo(def.id, overrides, prefs.preset).toLowerCase();
        const display = formatComboForDisplay(combo, isMac).toLowerCase();
        return (
          label.includes(needle) ||
          desc.includes(needle) ||
          combo.includes(needle) ||
          display.includes(needle) ||
          def.id.includes(needle)
        );
      });
      return { ...category, items };
    }).filter((group) => group.items.length > 0);
  }, [query, overrides, prefs.preset, isMac, t]);

  const handlePreset = (preset: ShortcutPreset) => {
    setPrefs(applyShortcutPreset(preset));
    setConflict(null);
  };

  const handleSendMode = (mode: SendKeyMode) => {
    setPrefs(setSendKeyMode(mode));
  };

  const handleResetAll = () => {
    setOverrides(resetAllCustomShortcuts());
    setRecordingId(null);
    setConflict(null);
  };

  const handleConfirmReplace = () => {
    if (!conflict) return;
    setOverrides(setCustomShortcut(conflict.targetId, conflict.combo, undefined, prefs.preset));
    setConflict(null);
  };

  return (
    <div className="shortcuts-panel" data-settings-section="shortcuts" data-testid="shortcuts-settings-panel">
      <section className="settings-section shortcuts-toolbar-card">
        <div className="shortcuts-toolbar">
          <label className="shortcuts-search">
            <Search size={14} className="shortcuts-search__icon" aria-hidden="true" />
            <input
              type="search"
              value={query}
              placeholder={t('settings.shortcuts.searchPlaceholder')}
              aria-label={t('settings.shortcuts.searchPlaceholder')}
              data-testid="shortcuts-search-input"
              onChange={(event) => setQuery(event.target.value)}
            />
            {query ? (
              <button
                type="button"
                className="shortcuts-search__clear"
                aria-label={t('common.action.cancel')}
                onClick={() => setQuery('')}
              >
                <X size={12} aria-hidden="true" />
              </button>
            ) : null}
          </label>

          <button
            type="button"
            className="button button--small button--ghost"
            data-testid="shortcuts-reset-all"
            disabled={customizedCount === 0}
            onClick={handleResetAll}
          >
            <RotateCcw size={13} aria-hidden="true" />
            <span>{t('settings.shortcuts.resetAll')}</span>
          </button>
        </div>

        <div className="settings-pref-row shortcuts-pref-row">
          <div className="settings-row-copy">
            <span className="settings-row-title">{t('settings.shortcuts.presetLabel')}</span>
            <span className="settings-row-desc">{t('settings.shortcuts.hint')}</span>
          </div>
          <div className="segmented" role="group" aria-label={t('settings.shortcuts.presetLabel')}>
            <button
              type="button"
              data-shortcut-preset="codex"
              className={`segment${prefs.preset === 'codex' ? ' segment--active' : ''}`}
              aria-pressed={prefs.preset === 'codex'}
              onClick={() => handlePreset('codex')}
            >
              {t('settings.shortcuts.presetCodex')}
            </button>
            <button
              type="button"
              data-shortcut-preset="standard"
              className={`segment${prefs.preset === 'standard' ? ' segment--active' : ''}`}
              aria-pressed={prefs.preset === 'standard'}
              onClick={() => handlePreset('standard')}
            >
              {t('settings.shortcuts.presetStandard')}
            </button>
          </div>
        </div>

        <div className="settings-pref-row shortcuts-pref-row">
          <div className="settings-row-copy">
            <span className="settings-row-title">{t('settings.shortcuts.sendKeyLabel')}</span>
          </div>
          <div className="segmented" role="group" aria-label={t('settings.shortcuts.sendKeyLabel')}>
            <button
              type="button"
              data-send-key-mode="enter"
              className={`segment${prefs.sendKeyMode === 'enter' ? ' segment--active' : ''}`}
              aria-pressed={prefs.sendKeyMode === 'enter'}
              onClick={() => handleSendMode('enter')}
            >
              {t('settings.shortcuts.sendKeyEnter')}
            </button>
            <button
              type="button"
              data-send-key-mode="ctrl-enter"
              className={`segment${prefs.sendKeyMode === 'ctrl-enter' ? ' segment--active' : ''}`}
              aria-pressed={prefs.sendKeyMode === 'ctrl-enter'}
              onClick={() => handleSendMode('ctrl-enter')}
            >
              {t('settings.shortcuts.sendKeyCtrlEnter')}
            </button>
          </div>
        </div>
      </section>

      {recordingId ? (
        <div className="shortcuts-banner shortcuts-banner--recording" role="status" data-testid="shortcuts-recording-banner">
          <Keyboard size={14} aria-hidden="true" />
          <span>{t('settings.shortcuts.recordingHint')}</span>
          <button
            type="button"
            className="button button--small button--ghost"
            onClick={() => setRecordingId(null)}
          >
            {t('common.action.cancel')}
          </button>
        </div>
      ) : null}

      {conflict ? (
        <div className="shortcuts-banner shortcuts-banner--conflict" role="alert" data-testid="shortcuts-conflict-banner">
          <AlertTriangle size={14} aria-hidden="true" />
          <span className="shortcuts-banner__copy">
            {t('settings.shortcuts.conflictTitle', {
              name: t(conflict.conflictWith.labelKey),
              combo: formatComboForDisplay(conflict.combo, isMac),
            })}
          </span>
          <div className="shortcuts-banner__actions">
            <button
              type="button"
              className="button button--small button--ghost"
              onClick={() => setConflict(null)}
            >
              {t('common.action.cancel')}
            </button>
            <button
              type="button"
              className="button button--small"
              data-testid="shortcuts-conflict-replace"
              onClick={handleConfirmReplace}
            >
              {t('settings.shortcuts.conflictReplace')}
            </button>
          </div>
        </div>
      ) : null}

      {grouped.length === 0 ? (
        <section className="settings-section shortcuts-empty" data-testid="shortcuts-empty">
          {t('settings.shortcuts.emptySearch')}
        </section>
      ) : (
        grouped.map((group) => (
          <section
            className="settings-section shortcuts-group-card"
            key={group.id}
            data-shortcut-group={group.id}
          >
            <div className="settings-section-head">
              <Keyboard size={14} aria-hidden="true" />
              <h3 className="settings-section-title">{t(group.labelKey)}</h3>
              <span className="settings-section-count">{group.items.length}</span>
            </div>

            <div className="shortcuts-rows">
              {group.items.map((item) => {
                const effective = getEffectiveShortcutCombo(item.id, overrides, prefs.preset);
                const displayCombo = formatComboForDisplay(effective, isMac);
                const customized = isShortcutCustomized(item.id, overrides, prefs.preset);
                const isRecording = recordingId === item.id;

                return (
                  <div
                    className="shortcut-item-row"
                    key={item.id}
                    data-shortcut-item={item.id}
                    data-shortcut-customized={customized ? 'true' : 'false'}
                  >
                    <div className="settings-row-copy">
                      <span className="settings-row-title">
                        <span>{t(item.labelKey)}</span>
                        {customized ? (
                          <span className="chip chip--accent shortcut-custom-chip">
                            {t('settings.shortcuts.customizedBadge')}
                          </span>
                        ) : null}
                      </span>
                      <span className="settings-row-desc">{t(item.descKey)}</span>
                    </div>

                    <div className="shortcut-item-controls">
                      {customized ? (
                        <button
                          type="button"
                          className="button button--small button--ghost shortcut-reset-btn"
                          data-shortcut-reset={item.id}
                          aria-label={`${t('settings.shortcuts.resetOne')} ${t(item.labelKey)}`}
                          title={t('settings.shortcuts.resetOne')}
                          onClick={() => {
                            setOverrides(resetCustomShortcut(item.id));
                            setConflict(null);
                          }}
                        >
                          <RotateCcw size={12} aria-hidden="true" />
                          <span>{t('settings.shortcuts.resetOne')}</span>
                        </button>
                      ) : null}

                      {item.customizable ? (
                        <button
                          type="button"
                          className={`shortcut-keycap${isRecording ? ' shortcut-keycap--recording' : ''}`}
                          data-shortcut-record={item.id}
                          data-recording={isRecording ? 'true' : 'false'}
                          title={t('settings.shortcuts.clickToRecord')}
                          onClick={() => {
                            setConflict(null);
                            setRecordingId((prev) => (prev === item.id ? null : item.id));
                          }}
                        >
                          <kbd>
                            {isRecording
                              ? t('settings.shortcuts.recordingPrompt')
                              : displayCombo}
                          </kbd>
                        </button>
                      ) : (
                        <span
                          className="shortcut-keycap shortcut-keycap--fixed"
                          title={t('settings.shortcuts.fixedRangeHint')}
                        >
                          <kbd>{displayCombo}</kbd>
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        ))
      )}
    </div>
  );
}
