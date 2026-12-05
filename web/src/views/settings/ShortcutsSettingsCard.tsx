import { useEffect, useState } from 'react';
import { Keyboard } from 'lucide-react';
import {
  applyShortcutPreset,
  getShortcutCheatSheet,
  loadShortcutPrefs,
  setSendKeyMode,
  subscribeShortcutPrefs,
  type SendKeyMode,
  type ShortcutPrefs,
  type ShortcutPreset,
} from '../../lib/shortcuts';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';

export function ShortcutsSettingsCard() {
  const { t } = useT();
  const [prefs, setPrefs] = useState<ShortcutPrefs>(() => loadShortcutPrefs());

  useEffect(() => subscribeShortcutPrefs(setPrefs), []);

  const handlePreset = (preset: ShortcutPreset) => {
    setPrefs(applyShortcutPreset(preset));
  };

  const handleSendMode = (mode: SendKeyMode) => {
    setPrefs(setSendKeyMode(mode));
  };

  const rows = getShortcutCheatSheet(prefs);

  return (
    <div className="settings-shortcuts-card" data-testid="shortcuts-settings-card">
      <div className="appearance-card-head">
        <Keyboard size={14} aria-hidden="true" />
        <span className="appearance-card-title">{t('settings.shortcuts.heading')}</span>
        <span className="chip">
          {prefs.preset === 'codex'
            ? t('settings.shortcuts.presetCodex')
            : t('settings.shortcuts.presetStandard')}
        </span>
      </div>
      <p className="settings-note">{t('settings.shortcuts.hint')}</p>

      <div className="settings-pref-row">
        <span className="settings-pref-label">{t('settings.shortcuts.presetLabel')}</span>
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

      <div className="settings-pref-row">
        <span className="settings-pref-label">{t('settings.shortcuts.sendKeyLabel')}</span>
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

      <div className="settings-shortcuts-list">
        {rows.map((item) => (
          <div className="settings-shortcut-row" key={item.id} data-shortcut-row={item.id}>
            <span className="settings-shortcut-label">{t(item.labelKey)}</span>
            <kbd className="settings-shortcut-kbd">{item.keys}</kbd>
          </div>
        ))}
      </div>
    </div>
  );
}
